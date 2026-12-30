import {
  BUSINESS_SCHEMA_VERSION,
  BotContextUsageSchema,
  OwnedBotRuntimeEntrySchema,
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  encodeCommunityBrowserEvent,
  isValidCommunityUserTarget,
  type BotCloneSummary,
  type BotContextUsage,
  type CommunityBotRuntimeUpdate,
  type OwnedBotRuntimeEntry,
  type OwnedBotRuntimeState,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { INTERNAL_USER_TARGET_HEADER, getInternalCommunityUserTarget } from "../internal-user-broadcast"
import { setBoundedMapEntry } from "./bounded-map"
import {
  MAX_OWNED_BOT_RUNTIME_ENTRIES,
  enqueueMachineRuntimeTask,
  isWebSocketOpen,
  safeSendWebSocket,
  type ConnectionState,
  type WsDurableContext,
} from "./internal"
import { computeLiveBotSignature, scheduleLiveStatusPush } from "./live-status-push"
import { createPrimaryDb } from "./typing-fanout"

export const OWNED_BOT_RUNTIME_KEY = "owned-bot-runtime"
const OWNED_BOT_CONTEXT_USAGE_KEY = "owned-bot-context-usage"
const WORKING_CONTEXT_PERSIST_INTERVAL_MS = 30_000
export const BOT_RUNTIME_RESYNC_COOLDOWN_MS = 1_500
const LEGACY_KEYS = ["owned-bot-clones", "owned-bot-activity"] as const
const VALID_RUNTIME_STATES = new Set<OwnedBotRuntimeState>(["offline", "idle", "working"])

type SocketSnapshotState = { seq: number; lastResyncAt: number; inFlight: boolean }
const socketSnapshotStates = new WeakMap<WebSocket, SocketSnapshotState>()

export type OwnedBotRuntimeStoreState = {
  hydrated: boolean
  hydratePromise: Promise<void> | null
  byBotId: Map<string, OwnedBotRuntimeEntry>
  contextUsageByBotId: Map<string, BotContextUsage>
  contextUsagePersistedAt: number
  contextUsageDirty: boolean
}

export type OwnedBotRuntimeMutation =
  | {
      op: "replace_machine"
      machineId: string
      bots: ReadonlyArray<{
        botId: string
        online: boolean
        state: OwnedBotRuntimeState
        clones?: readonly BotCloneSummary[]
        preserveExistingClones?: boolean | "idle_only"
        preserveExistingContextUsage?: boolean
        preserveOnlineState?: boolean
      }>
    }
  | { op: "offline_machine"; machineId: string; removeEntries?: boolean }
  | {
      op: "upsert_bot"
      botId: string
      machineId: string
      online: boolean
      state: OwnedBotRuntimeState
      clones?: readonly BotCloneSummary[]
      contextUsage?: BotContextUsage | null
    }
  | { op: "remove_bot"; botId: string }

export function createOwnedBotRuntimeState(): OwnedBotRuntimeStoreState {
  return {
    hydrated: false,
    hydratePromise: null,
    byBotId: new Map(),
    contextUsageByBotId: new Map(),
    contextUsagePersistedAt: 0,
    contextUsageDirty: false,
  }
}

function areEntriesEqual(left: OwnedBotRuntimeEntry | undefined, right: OwnedBotRuntimeEntry): boolean {
  if (!left || left.botId !== right.botId || left.machineId !== right.machineId
    || left.online !== right.online || left.state !== right.state
    || left.clones.length !== right.clones.length) return false
  for (let i = 0; i < left.clones.length; i += 1) {
    const a = left.clones[i]!, b = right.clones[i]!
    if (a.id !== b.id || a.purpose !== b.purpose || a.status !== b.status
      || a.createdAt !== b.createdAt || (a.workingSince ?? null) !== (b.workingSince ?? null)
      || (a.backend ?? null) !== (b.backend ?? null)
      || (a.model ?? null) !== (b.model ?? null)) return false
  }
  return true
}

function projectSdkBotRuntimeEntry(entry: OwnedBotRuntimeEntry): OwnedBotRuntimeEntry {
  const online = entry.online && entry.state !== "offline"
  const working = online
    && (entry.state === "working" || entry.clones.some((clone) => clone.status === "working"))
  return {
    botId: entry.botId,
    machineId: entry.machineId,
    online,
    state: !online ? "offline" : working ? "working" : "idle",
    clones: [],
  }
}

export function projectSdkBotRuntimeUpdate(
  event: CommunityBotRuntimeUpdate,
): CommunityBotRuntimeUpdate {
  return {
    type: WS_EVENTS.BOT_RUNTIME_UPDATE,
    bots: event.bots.map(projectSdkBotRuntimeEntry),
    ...(event.removedBotIds && event.removedBotIds.length > 0
      ? { removedBotIds: [...event.removedBotIds] }
      : {}),
  }
}

function areSdkEntriesEqual(
  left: OwnedBotRuntimeEntry | undefined,
  right: OwnedBotRuntimeEntry,
): boolean {
  if (!left) return false
  const prev = projectSdkBotRuntimeEntry(left)
  const next = projectSdkBotRuntimeEntry(right)
  return prev.botId === next.botId
    && prev.machineId === next.machineId
    && prev.online === next.online
    && prev.state === next.state
}

function normalizeEntry(input: {
  botId: string; machineId: string; online: boolean; state: OwnedBotRuntimeState; clones: readonly BotCloneSummary[]
}): OwnedBotRuntimeEntry {
  const online = input.online && input.state !== "offline"
  return {
    botId: input.botId,
    machineId: input.machineId,
    online,
    state: online ? input.state : "offline",
    clones: online ? [...input.clones] : [],
  }
}

async function ensureHydrated(context: WsDurableContext): Promise<OwnedBotRuntimeStoreState | null> {
  const state = context.ownedBotRuntime
  if (!state) return null
  if (state.hydrated) return state
  if (!state.hydratePromise) {
    state.hydratePromise = (async () => {
      const storage = context.ctx.storage
      if (storage?.get) {
        const [stored, storedContext] = await Promise.all([
          storage.get<Record<string, unknown>>(OWNED_BOT_RUNTIME_KEY),
          storage.get<Record<string, unknown>>(OWNED_BOT_CONTEXT_USAGE_KEY),
        ])
        if (stored && typeof stored === "object" && !Array.isArray(stored)) {
          for (const [botId, rawEntry] of Object.entries(stored)) {
            if (!botId || state.byBotId.has(botId)) continue
            const parsed = OwnedBotRuntimeEntrySchema.safeParse(rawEntry)
            if (parsed.success && parsed.data.botId === botId) {
              setBoundedMapEntry(state.byBotId, botId, parsed.data, MAX_OWNED_BOT_RUNTIME_ENTRIES)
            }
          }
        } else if (stored === undefined && storage.delete) {
          await Promise.allSettled(LEGACY_KEYS.map((key) => storage.delete!(key)))
        }
        if (storedContext && typeof storedContext === "object" && !Array.isArray(storedContext)) {
          for (const [botId, rawUsage] of Object.entries(storedContext)) {
            if (!botId || state.contextUsageByBotId.has(botId)) continue
            if (!state.byBotId.get(botId)?.online) continue
            const parsed = BotContextUsageSchema.safeParse(rawUsage)
            if (parsed.success) {
              const normalized: BotContextUsage = parsed.data.limit != null
                ? { used: parsed.data.used, limit: parsed.data.limit }
                : { used: parsed.data.used }
              setBoundedMapEntry(state.contextUsageByBotId, botId, normalized, MAX_OWNED_BOT_RUNTIME_ENTRIES)
            }
          }
        }
      }
      state.hydrated = true
    })().finally(() => { state.hydratePromise = null })
  }
  await state.hydratePromise
  return state
}

async function persist(context: WsDurableContext, state: OwnedBotRuntimeStoreState): Promise<void> {
  const storage = context.ctx.storage
  if (!storage?.put) return
  try {
    if (state.byBotId.size === 0 && storage.delete) {
      await storage.delete(OWNED_BOT_RUNTIME_KEY)
      return
    }
    await storage.put(OWNED_BOT_RUNTIME_KEY, Object.fromEntries(state.byBotId))
  } catch (err) {
    context.log.warn("owned_bot_runtime_persist_failed", { err: String(err) })
  }
}

async function persistContextUsage(context: WsDurableContext, state: OwnedBotRuntimeStoreState): Promise<void> {
  const storage = context.ctx.storage
  if (!storage?.put) return
  try {
    if (state.contextUsageByBotId.size === 0 && storage.delete) {
      await storage.delete(OWNED_BOT_CONTEXT_USAGE_KEY)
    } else {
      await storage.put(OWNED_BOT_CONTEXT_USAGE_KEY, Object.fromEntries(state.contextUsageByBotId))
    }
    state.contextUsagePersistedAt = Date.now()
    state.contextUsageDirty = false
  } catch (err) {
    context.log.warn("owned_bot_context_usage_persist_failed", { err: String(err) })
  }
}

function summarizeOwnedBotRuntime(
  state: OwnedBotRuntimeStoreState,
): Record<string, { online: boolean; activityState: "idle" | "running"; workingClones: number; totalClones: number }> {
  const out: Record<string, { online: boolean; activityState: "idle" | "running"; workingClones: number; totalClones: number }> = {}
  for (const [botId, entry] of state.byBotId) {
    const workingClones = entry.online ? entry.clones.reduce((n, c) => n + (c.status === "working" ? 1 : 0), 0) : 0
    out[botId] = {
      online: entry.online,
      activityState: entry.online && entry.state === "working" ? "running" : "idle",
      workingClones,
      totalClones: entry.clones.length,
    }
  }
  return out
}

function sendBodiesToUserSockets(
  context: WsDurableContext,
  targetUserId: string,
  bodies: readonly string[],
  unverifiedSockets?: ReadonlySet<WebSocket>,
  audience: "browser" | "sdk" = "browser",
): number {
  if (bodies.length === 0) return 0
  let sent = 0
  for (const ws of context.ctx.getWebSockets()) {
    if (unverifiedSockets?.has(ws)) continue
    const attachment = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (
      attachment?.type !== "user"
      || !attachment.authenticated
      || attachment.userId !== targetUserId
      || attachment.communityContract !== BUSINESS_SCHEMA_VERSION
    ) continue
    const isSdk = Boolean(attachment.sessionId?.startsWith(SDK_WS_SESSION_PREFIX))
    if (audience === "browser" ? isSdk : !isSdk) continue
    let deliveredAny = false
    for (const body of bodies) {
      if (!safeSendWebSocket(ws, body)) break
      deliveredAny = true
    }
    if (deliveredAny) sent += 1
  }
  return sent
}

function encodeRuntimeUpdateBodies(
  context: WsDurableContext,
  targetUserId: string,
  bots: readonly OwnedBotRuntimeEntry[],
  removedBotIds: readonly string[],
): string[] {
  if (bots.length === 0 && removedBotIds.length === 0) return []
  const encoded = encodeCommunityBrowserEvent({
    type: WS_EVENTS.BOT_RUNTIME_UPDATE,
    bots: bots.map((entry) => ({ ...entry, clones: [...entry.clones] })),
    ...(removedBotIds.length > 0 ? { removedBotIds: [...removedBotIds] } : {}),
  })
  if (encoded.ok) return [encoded.body]
  if (encoded.reason === "oversized" && (bots.length > 1 || (bots.length > 0 && removedBotIds.length > 0))) {
    const bodies: string[] = []
    if (removedBotIds.length > 0) {
      const rm = encodeCommunityBrowserEvent({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [],
        removedBotIds: [...removedBotIds],
      })
      if (rm.ok) bodies.push(rm.body)
    }
    for (const entry of bots) {
      const single = encodeCommunityBrowserEvent({
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{ ...entry, clones: [...entry.clones] }],
      })
      if (single.ok) bodies.push(single.body)
    }
    if (bodies.length > 0) return bodies
  }
  context.log.warn("owned_bot_runtime_encode_failed", { targetUserId, reason: encoded.reason, botCount: bots.length })
  return []
}

function broadcastRuntimeUpdate(
  context: WsDurableContext,
  targetUserId: string,
  bots: readonly OwnedBotRuntimeEntry[],
  sdkBots: readonly OwnedBotRuntimeEntry[],
  removedBotIds: readonly string[],
  unverifiedSockets?: ReadonlySet<WebSocket>,
): number {
  const browserBodies = encodeRuntimeUpdateBodies(context, targetUserId, bots, removedBotIds)
  const browserSent = sendBodiesToUserSockets(
    context,
    targetUserId,
    browserBodies,
    unverifiedSockets,
    "browser",
  )
  const sdkBodies = encodeRuntimeUpdateBodies(context, targetUserId, sdkBots, removedBotIds)
  const sdkSent = sendBodiesToUserSockets(
    context,
    targetUserId,
    sdkBodies,
    unverifiedSockets,
    "sdk",
  )
  return browserSent + sdkSent
}

type BotContextUsageItem = { botId: string; contextUsage: BotContextUsage | null }

function encodeContextUsageFrame(bots: readonly BotContextUsageItem[], snapshot = false): string | null {
  const encoded = encodeCommunityBrowserEvent({
    type: WS_EVENTS.BOT_CONTEXT_USAGE,
    bots: [...bots],
    ...(snapshot ? { snapshot: true } : {}),
  })
  return encoded.ok ? encoded.body : null
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0
}

function isValidRuntimeState(v: unknown): v is OwnedBotRuntimeState {
  return typeof v === "string" && VALID_RUNTIME_STATES.has(v as OwnedBotRuntimeState)
}

function isValidMutation(body: unknown): body is OwnedBotRuntimeMutation {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false
  const m = body as Record<string, unknown>
  if (m.op === "replace_machine") {
    return isNonEmptyString(m.machineId) && Array.isArray(m.bots) && m.bots.every((b) =>
      b && typeof b === "object" && isNonEmptyString((b as Record<string, unknown>).botId)
      && typeof (b as Record<string, unknown>).online === "boolean"
      && isValidRuntimeState((b as Record<string, unknown>).state),
    )
  }
  if (m.op === "offline_machine") return isNonEmptyString(m.machineId)
  if (m.op === "upsert_bot") {
    return isNonEmptyString(m.botId) && isNonEmptyString(m.machineId)
      && typeof m.online === "boolean" && isValidRuntimeState(m.state)
      && (m.contextUsage === undefined || m.contextUsage === null
        || BotContextUsageSchema.safeParse(m.contextUsage).success)
  }
  if (m.op === "remove_bot") return isNonEmptyString(m.botId)
  return false
}

async function hydrateForWrite(
  context: WsDurableContext,
  targetUserId?: string,
): Promise<{ ok: true; state: OwnedBotRuntimeStoreState | null } | { ok: false; status: number; error: string }> {
  try { return { ok: true, state: await ensureHydrated(context) } } catch (err) {
    context.log.warn("owned_bot_runtime_hydrate_failed", { ...(targetUserId ? { targetUserId } : {}), err: String(err) })
    return { ok: false, status: 503, error: "owned bot runtime storage unavailable" }
  }
}

async function applyMutation(
  context: WsDurableContext,
  targetUserId: string,
  mutation: OwnedBotRuntimeMutation,
  unverifiedSockets?: ReadonlySet<WebSocket>,
): Promise<{ ok: true; sent: number; changed: boolean } | { ok: false; status: number; error: string }> {
  const hydrated = await hydrateForWrite(context, targetUserId)
  if (!hydrated.ok) return hydrated
  const runtimeState = hydrated.state
  if (!runtimeState) return { ok: true, sent: 0, changed: false }

  const byBotId = runtimeState.byBotId
  const prevLive = computeLiveBotSignature(byBotId)
  const contextUsageByBotId = runtimeState.contextUsageByBotId
  const changedBots: OwnedBotRuntimeEntry[] = []
  const sdkChangedBots: OwnedBotRuntimeEntry[] = []
  const removedBotIds: string[] = []
  const changedContextUsage: BotContextUsageItem[] = []
  const writeIfChanged = (nextEntry: OwnedBotRuntimeEntry) => {
    const prev = byBotId.get(nextEntry.botId)
    if (areEntriesEqual(prev, nextEntry)) return
    setBoundedMapEntry(byBotId, nextEntry.botId, nextEntry, MAX_OWNED_BOT_RUNTIME_ENTRIES)
    changedBots.push(nextEntry)
    if (!areSdkEntriesEqual(prev, nextEntry)) {
      sdkChangedBots.push(projectSdkBotRuntimeEntry(nextEntry))
    }
  }
  const clearContextIfPresent = (botId: string) => {
    if (contextUsageByBotId.delete(botId)) {
      changedContextUsage.push({ botId, contextUsage: null })
    }
  }
  const writeContextIfChanged = (botId: string, usage: BotContextUsage) => {
    const normalized: BotContextUsage = usage.limit != null
      ? { used: usage.used, limit: usage.limit }
      : { used: usage.used }
    const prior = contextUsageByBotId.get(botId)
    if (prior && prior.used === normalized.used && (prior.limit ?? null) === (normalized.limit ?? null)) return
    setBoundedMapEntry(contextUsageByBotId, botId, normalized, MAX_OWNED_BOT_RUNTIME_ENTRIES)
    changedContextUsage.push({ botId, contextUsage: normalized })
  }

  if (mutation.op === "replace_machine") {
    const incomingIds = new Set(mutation.bots.map((bot) => bot.botId))
    for (const [botId, existing] of byBotId) {
      if (existing.machineId === mutation.machineId && !incomingIds.has(botId)) {
        byBotId.delete(botId)
        removedBotIds.push(botId)
        clearContextIfPresent(botId)
      }
    }
    for (const bot of mutation.bots) {
      const existing = byBotId.get(bot.botId)
      const sameOnlineMachine = existing?.machineId === mutation.machineId && existing.online
      const state = bot.preserveOnlineState && sameOnlineMachine && bot.online
        ? existing.state
        : bot.state
      const clones = bot.clones !== undefined
        ? bot.clones
        : sameOnlineMachine && bot.online
          ? bot.preserveExistingClones === true
            ? existing.clones
            : bot.preserveExistingClones === "idle_only"
              ? existing.clones.filter((clone) => clone.status !== "working")
              : []
          : []
      const nextEntry = normalizeEntry({
        botId: bot.botId,
        machineId: mutation.machineId,
        online: bot.online,
        state,
        clones,
      })
      writeIfChanged(nextEntry)
      if (!nextEntry.online || !(bot.preserveExistingContextUsage && sameOnlineMachine)) {
        clearContextIfPresent(bot.botId)
      }
    }
  } else if (mutation.op === "offline_machine") {
    for (const [botId, existing] of [...byBotId.entries()]) {
      if (existing.machineId !== mutation.machineId) continue
      clearContextIfPresent(botId)
      if (mutation.removeEntries) { byBotId.delete(botId); removedBotIds.push(botId); continue }
      writeIfChanged(normalizeEntry({ botId, machineId: existing.machineId, online: false, state: "offline", clones: [] }))
    }
  } else if (mutation.op === "upsert_bot") {
    const existing = byBotId.get(mutation.botId)
    const clones = mutation.clones ?? (existing?.machineId === mutation.machineId ? existing.clones : [])
    const nextEntry = normalizeEntry({
      botId: mutation.botId,
      machineId: mutation.machineId,
      online: mutation.online,
      state: mutation.state,
      clones,
    })
    writeIfChanged(nextEntry)
    if (!nextEntry.online || mutation.contextUsage === null) {
      clearContextIfPresent(mutation.botId)
    } else if (mutation.contextUsage !== undefined) {
      writeContextIfChanged(mutation.botId, mutation.contextUsage)
    }
  } else if (mutation.op === "remove_bot") {
    if (byBotId.delete(mutation.botId)) removedBotIds.push(mutation.botId)
    clearContextIfPresent(mutation.botId)
  }

  const runtimeChanged = changedBots.length > 0 || removedBotIds.length > 0
  const contextChanged = changedContextUsage.length > 0
  if (!runtimeChanged && !contextChanged) return { ok: true, sent: 0, changed: false }
  if (runtimeChanged) {
    await persist(context, runtimeState)
    const nextLive = computeLiveBotSignature(byBotId)
    if (prevLive.signature !== nextLive.signature) {
      const isBoundary =
        (prevLive.liveCount === 0 && nextLive.liveCount > 0)
        || (prevLive.liveCount > 0 && nextLive.liveCount === 0)
      await scheduleLiveStatusPush(context, targetUserId, isBoundary ? "immediate" : "coalesced")
    }
  }
  const isHotWorkingContextTick = !runtimeChanged
    && mutation.op === "upsert_bot"
    && mutation.contextUsage != null
    && byBotId.get(mutation.botId)?.state === "working"
  if (contextChanged && isHotWorkingContextTick) {
    if (Date.now() - runtimeState.contextUsagePersistedAt >= WORKING_CONTEXT_PERSIST_INTERVAL_MS) {
      await persistContextUsage(context, runtimeState)
    } else {
      runtimeState.contextUsageDirty = true
    }
  } else if (contextChanged || (runtimeChanged && runtimeState.contextUsageDirty)) {
    await persistContextUsage(context, runtimeState)
  }
  const runtimeSent = runtimeChanged
    ? broadcastRuntimeUpdate(
        context,
        targetUserId,
        changedBots,
        sdkChangedBots,
        removedBotIds,
        unverifiedSockets,
      )
    : 0
  const contextBody = contextChanged ? encodeContextUsageFrame(changedContextUsage) : null
  const contextSent = contextBody
    ? sendBodiesToUserSockets(context, targetUserId, [contextBody], unverifiedSockets)
    : 0
  return {
    ok: true,
    sent: Math.max(runtimeSent, contextSent),
    changed: true,
  }
}

export async function applyOwnedBotRuntimeBroadcastBatch(
  context: WsDurableContext,
  targetUserId: string,
  events: readonly CommunityBotRuntimeUpdate[],
): Promise<
  | { ok: true; changed: boolean[]; sdkChanged: boolean[] }
  | { ok: false; status: number; error: string }
> {
  if (events.length === 0) return { ok: true, changed: [], sdkChanged: [] }
  const hydrated = await hydrateForWrite(context, targetUserId)
  if (!hydrated.ok) return hydrated
  const runtimeState = hydrated.state
  if (!runtimeState) {
    return { ok: true, changed: events.map(() => false), sdkChanged: events.map(() => false) }
  }

  const prevLive = computeLiveBotSignature(runtimeState.byBotId)
  let anyStorageChanged = false
  let contextChanged = false
  const seenRemovedBotIds = new Set<string>()
  const sdkChanged: boolean[] = []
  const changed = events.map((event) => {
    let eventChanged = false
    let sdkEventChanged = false
    let storageChanged = false
    for (const botId of event.removedBotIds ?? []) {
      const deleted = runtimeState.byBotId.delete(botId)
      if (deleted) storageChanged = true
      if (deleted || !seenRemovedBotIds.has(botId)) {
        seenRemovedBotIds.add(botId)
        eventChanged = true
        sdkEventChanged = true
      }
      if (runtimeState.contextUsageByBotId.delete(botId)) contextChanged = true
    }
    for (const entry of event.bots) {
      const normalized = normalizeEntry(entry)
      seenRemovedBotIds.delete(normalized.botId)
      if (!normalized.online && runtimeState.contextUsageByBotId.delete(normalized.botId)) {
        contextChanged = true
      }
      const prev = runtimeState.byBotId.get(normalized.botId)
      if (!areEntriesEqual(prev, normalized)) {
        setBoundedMapEntry(runtimeState.byBotId, normalized.botId, normalized, MAX_OWNED_BOT_RUNTIME_ENTRIES)
        storageChanged = true
        eventChanged = true
        if (!areSdkEntriesEqual(prev, normalized)) sdkEventChanged = true
      }
    }
    if (storageChanged) anyStorageChanged = true
    sdkChanged.push(sdkEventChanged)
    return eventChanged
  })
  if (anyStorageChanged) {
    await persist(context, runtimeState)
    const nextLive = computeLiveBotSignature(runtimeState.byBotId)
    if (prevLive.signature !== nextLive.signature) {
      const isBoundary =
        (prevLive.liveCount === 0 && nextLive.liveCount > 0)
        || (prevLive.liveCount > 0 && nextLive.liveCount === 0)
      await scheduleLiveStatusPush(context, targetUserId, isBoundary ? "immediate" : "coalesced")
    }
  }
  if (contextChanged) await persistContextUsage(context, runtimeState)
  return { ok: true, changed, sdkChanged }
}

export async function handleOwnedBotRuntimeRequest(
  context: WsDurableContext,
  request: Request,
  unverifiedSockets?: ReadonlySet<WebSocket>,
): Promise<Response> {
  const rawBody = request.method === "GET" ? "" : await request.text()
  if (rawBody.trim() === "") {
    const hydrated = await hydrateForWrite(context)
    return hydrated.ok
      ? Response.json({ bots: hydrated.state ? summarizeOwnedBotRuntime(hydrated.state) : {} })
      : Response.json({ error: hydrated.error }, { status: hydrated.status })
  }
  const targetUserId = getInternalCommunityUserTarget(request)
  if (!isValidCommunityUserTarget(targetUserId)) {
    return Response.json({ error: "invalid target user" }, { status: 400 })
  }
  let body: unknown
  try { body = JSON.parse(rawBody) } catch { return Response.json({ error: "invalid json" }, { status: 400 }) }
  if (!isValidMutation(body)) {
    return Response.json({ error: "invalid mutation" }, { status: 400 })
  }
  const result = await applyMutation(context, targetUserId, body, unverifiedSockets)
  return result.ok
    ? Response.json({ sent: result.sent, changed: result.changed }, { status: 200 })
    : Response.json({ error: result.error }, { status: result.status })
}

async function sendBotTasksSyncHint(
  context: WsDurableContext,
  ws: WebSocket,
  userId: string,
  bots: readonly OwnedBotRuntimeEntry[],
  socketState: SocketSnapshotState,
  mySeq: number,
  nowMs: number,
  snapshotAt: string,
): Promise<void> {
  const hasOwnerBotTasks = queries.communityBotTask?.hasOwnerBotTasks
  if (bots.length === 0 || !hasOwnerBotTasks) return
  const doneSinceIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString()
  const hasTasks = await withD1Retry(
    () => hasOwnerBotTasks(createPrimaryDb(context.env.DB), userId, bots.map((b) => b.botId), doneSinceIso),
    { route: "ws-do:bot-runtime-snapshot-bot-tasks" },
  ).catch(() => false)
  if (!hasTasks || socketState.seq !== mySeq) return
  if (!isWebSocketOpen(ws)) return
  const sync = encodeCommunityBrowserEvent({
    type: WS_EVENTS.BOT_TASK_UPDATE, botId: "*", channelId: "*", messageId: "*", state: "sync", updatedAt: snapshotAt,
  })
  if (sync.ok) safeSendWebSocket(ws, sync.body)
}

export async function sendOwnedBotRuntimeSnapshot(
  context: WsDurableContext,
  ws: WebSocket,
  userId: string,
  options?: { source?: "auth" | "resync" },
): Promise<void> {
  let socketState = socketSnapshotStates.get(ws)
  if (!socketState) {
    socketState = { seq: 0, lastResyncAt: -Infinity, inFlight: false }
    socketSnapshotStates.set(ws, socketState)
  }
  const nowMs = Date.now()
  if (options?.source === "resync") {
    if (socketState.inFlight || nowMs - socketState.lastResyncAt < BOT_RUNTIME_RESYNC_COOLDOWN_MS) return
    socketState.lastResyncAt = nowMs
  }
  const mySeq = ++socketState.seq
  socketState.inFlight = true
  const snapshotAt = new Date(nowMs).toISOString()

  try {
    const runtimeState = context.ownedBotRuntime
      ? await ensureHydrated(context).catch((err) => {
          context.log.warn("owned_bot_runtime_snapshot_hydrate_failed", { userId, err: String(err) })
          return null
        })
      : null
    if (socketState.seq !== mySeq) return
    if (!isWebSocketOpen(ws)) return
    const attachment = ws.deserializeAttachment?.() as ConnectionState | null | undefined
    if (
      attachment?.type !== "user"
      || !attachment.authenticated
      || attachment.userId !== userId
    ) {
      return
    }
    const isSdk = Boolean(attachment.sessionId?.startsWith(SDK_WS_SESSION_PREFIX))
    const bots: OwnedBotRuntimeEntry[] = runtimeState
      ? [...runtimeState.byBotId.values()].map((entry) =>
          isSdk
            ? projectSdkBotRuntimeEntry(entry)
            : { ...entry, clones: [...entry.clones] },
        )
      : []
    const sendContextSnapshot = () => {
      const contextBots: BotContextUsageItem[] = []
      if (runtimeState) {
        for (const [botId, usage] of runtimeState.contextUsageByBotId) {
          if (runtimeState.byBotId.get(botId)?.online) contextBots.push({ botId, contextUsage: usage })
        }
      }
      const body = encodeContextUsageFrame(contextBots, true)
      if (!body) return true
      return safeSendWebSocket(ws, body)
    }
    const encoded = encodeCommunityBrowserEvent({ type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT, bots, snapshotAt })
    if (encoded.ok) {
      if (!safeSendWebSocket(ws, encoded.body)) return
      if (isSdk) return
      if (!sendContextSnapshot()) return
      await sendBotTasksSyncHint(context, ws, userId, bots, socketState, mySeq, nowMs, snapshotAt)
      return
    }
    if (encoded.reason === "oversized" && bots.length > 0) {
      const emptySnap = encodeCommunityBrowserEvent({ type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT, bots: [], snapshotAt })
      if (emptySnap.ok) {
        if (!safeSendWebSocket(ws, emptySnap.body)) return
        for (const entry of bots) {
          const update = encodeCommunityBrowserEvent({ type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [entry] })
          if (!update.ok) continue
          if (!safeSendWebSocket(ws, update.body)) return
        }
        if (isSdk) return
        if (!sendContextSnapshot()) return
        await sendBotTasksSyncHint(context, ws, userId, bots, socketState, mySeq, nowMs, snapshotAt)
        return
      }
    }
    context.log.warn("owned_bot_runtime_snapshot_encode_failed", { userId, reason: encoded.reason, botCount: bots.length })
  } finally {
    if (socketState.seq === mySeq) socketState.inFlight = false
  }
}

export function notifyUserOwnedBotRuntime(
  context: WsDurableContext,
  ownerUserId: string,
  mutation: OwnedBotRuntimeMutation,
): Promise<boolean> {
  if (!isValidCommunityUserTarget(ownerUserId)) return Promise.resolve(false)
  return enqueueMachineRuntimeTask(context.machineRuntimeSync, "rpcQueue", async () => {
    try {
      const userStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(`user:${ownerUserId}`))
      const response = await userStub.fetch(new Request("http://internal/owned-bot-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: ownerUserId },
        body: JSON.stringify(mutation),
      }))
      return response.ok
    } catch (err) {
      context.log.warn("notify_user_owned_bot_runtime_failed", { ownerUserId, op: mutation.op, err: String(err) })
      return false
    }
  })
}
