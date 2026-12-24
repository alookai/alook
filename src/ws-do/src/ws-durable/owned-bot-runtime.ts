import {
  BUSINESS_SCHEMA_VERSION,
  OwnedBotRuntimeEntryWithSidechatSchema,
  WS_EVENTS,
  encodeCommunityBrowserEvent,
  isValidCommunityUserTarget,
  type BotCloneSummary,
  type BotCloneSummaryWithSidechat,
  type BotSidechatRuntimeBinding,
  type BotSidechatRuntimeBot,
  type CommunityBotRuntimeUpdate,
  type OwnedBotRuntimeEntry,
  type OwnedBotRuntimeEntryWithSidechat,
  type OwnedBotRuntimeState,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { INTERNAL_USER_TARGET_HEADER, getInternalCommunityUserTarget } from "../internal-user-broadcast"
import { setBoundedMapEntry } from "./bounded-map"
import { MAX_OWNED_BOT_RUNTIME_ENTRIES, type ConnectionState, type WsDurableContext } from "./internal"
import { createPrimaryDb } from "./typing-fanout"

export const OWNED_BOT_RUNTIME_KEY = "owned-bot-runtime"
export const BOT_RUNTIME_RESYNC_COOLDOWN_MS = 1_500
const LEGACY_KEYS = ["owned-bot-clones", "owned-bot-activity"] as const
const VALID_RUNTIME_STATES = new Set<OwnedBotRuntimeState>(["offline", "idle", "working"])

type SocketSnapshotState = { seq: number; lastResyncAt: number; inFlight: boolean }
const socketSnapshotStates = new WeakMap<WebSocket, SocketSnapshotState>()

export type StoredBotCloneSummary = BotCloneSummaryWithSidechat
type StoredOwnedBotRuntimeEntry = OwnedBotRuntimeEntryWithSidechat

function stripCloneSidechatFields(clone: StoredBotCloneSummary): BotCloneSummary {
  return {
    id: clone.id,
    purpose: clone.purpose,
    status: clone.status,
    createdAt: clone.createdAt,
    ...(clone.workingSince !== undefined ? { workingSince: clone.workingSince } : {}),
    ...(clone.backend !== undefined ? { backend: clone.backend } : {}),
    ...(clone.model !== undefined ? { model: clone.model } : {}),
  }
}

function toWireRuntimeEntry(entry: StoredOwnedBotRuntimeEntry): OwnedBotRuntimeEntry {
  return {
    botId: entry.botId,
    machineId: entry.machineId,
    online: entry.online,
    state: entry.state,
    clones: entry.clones.map(stripCloneSidechatFields),
  }
}

function extractSidechatBindings(entry: StoredOwnedBotRuntimeEntry): BotSidechatRuntimeBinding[] {
  const bindings: BotSidechatRuntimeBinding[] = []
  for (const clone of entry.clones) {
    if (
      clone.dmChannelId === undefined
      && clone.dmChannelRef === undefined
      && clone.origin === undefined
    ) {
      continue
    }
    bindings.push({
      cloneId: clone.id,
      ...(clone.dmChannelId !== undefined ? { dmChannelId: clone.dmChannelId } : {}),
      ...(clone.dmChannelRef !== undefined ? { dmChannelRef: clone.dmChannelRef } : {}),
      ...(clone.origin !== undefined ? { origin: clone.origin } : {}),
    })
  }
  return bindings
}

function encodeSidechatRuntimeFrames(
  mode: "snapshot" | "update",
  bots: readonly BotSidechatRuntimeBot[],
  removedBotIds: readonly string[],
): string[] {
  const encoded = encodeCommunityBrowserEvent({
    type: WS_EVENTS.BOT_SIDECHAT_RUNTIME,
    mode,
    bots: bots.map((bot) => ({ botId: bot.botId, bindings: [...bot.bindings] })),
    ...(removedBotIds.length > 0 ? { removedBotIds: [...removedBotIds] } : {}),
  })
  if (encoded.ok) return [encoded.body]
  if (encoded.reason !== "oversized") return []
  const bodies: string[] = []
  if (mode === "snapshot") {
    const emptySnap = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_SIDECHAT_RUNTIME,
      mode: "snapshot",
      bots: [],
    })
    if (!emptySnap.ok) return []
    bodies.push(emptySnap.body)
  } else if (removedBotIds.length > 0) {
    const rm = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_SIDECHAT_RUNTIME,
      mode: "update",
      bots: [],
      removedBotIds: [...removedBotIds],
    })
    if (rm.ok) bodies.push(rm.body)
  }
  for (const bot of bots) {
    const single = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_SIDECHAT_RUNTIME,
      mode: "update",
      bots: [{ botId: bot.botId, bindings: [...bot.bindings] }],
    })
    if (single.ok) bodies.push(single.body)
  }
  return bodies
}

export type OwnedBotRuntimeStoreState = {
  hydrated: boolean
  hydratePromise: Promise<void> | null
  byBotId: Map<string, StoredOwnedBotRuntimeEntry>
}

export type OwnedBotRuntimeMutation =
  | { op: "replace_machine"; machineId: string; bots: ReadonlyArray<{ botId: string; online: boolean; state: OwnedBotRuntimeState; clones?: readonly StoredBotCloneSummary[]; preserveExistingClones?: boolean; preserveOnlineState?: boolean }> }
  | { op: "offline_machine"; machineId: string; removeEntries?: boolean }
  | { op: "upsert_bot"; botId: string; machineId: string; online: boolean; state: OwnedBotRuntimeState; clones?: readonly StoredBotCloneSummary[] }
  | { op: "remove_bot"; botId: string }

export function createOwnedBotRuntimeState(): OwnedBotRuntimeStoreState {
  return { hydrated: false, hydratePromise: null, byBotId: new Map() }
}

function areEntriesEqual(left: StoredOwnedBotRuntimeEntry | undefined, right: StoredOwnedBotRuntimeEntry): boolean {
  if (!left || left.botId !== right.botId || left.machineId !== right.machineId
    || left.online !== right.online || left.state !== right.state
    || left.clones.length !== right.clones.length) return false
  for (let i = 0; i < left.clones.length; i += 1) {
    const a = left.clones[i]!, b = right.clones[i]!
    if (a.id !== b.id || a.purpose !== b.purpose || a.status !== b.status
      || a.createdAt !== b.createdAt || (a.workingSince ?? null) !== (b.workingSince ?? null)
      || (a.backend ?? null) !== (b.backend ?? null)
      || (a.model ?? null) !== (b.model ?? null)
      || (a.dmChannelId ?? null) !== (b.dmChannelId ?? null)
      || (a.dmChannelRef ?? null) !== (b.dmChannelRef ?? null)
      || (a.origin ?? null) !== (b.origin ?? null)) return false
  }
  return true
}

function normalizeEntry(input: {
  botId: string; machineId: string; online: boolean; state: OwnedBotRuntimeState; clones: readonly StoredBotCloneSummary[]
}): StoredOwnedBotRuntimeEntry {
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
        const stored = await storage.get<Record<string, unknown>>(OWNED_BOT_RUNTIME_KEY)
        if (stored && typeof stored === "object" && !Array.isArray(stored)) {
          for (const [botId, rawEntry] of Object.entries(stored)) {
            if (!botId || state.byBotId.has(botId)) continue
            const parsed = OwnedBotRuntimeEntryWithSidechatSchema.safeParse(rawEntry)
            if (parsed.success && parsed.data.botId === botId) {
              setBoundedMapEntry(state.byBotId, botId, parsed.data, MAX_OWNED_BOT_RUNTIME_ENTRIES)
            }
          }
        } else if (stored === undefined && storage.delete) {
          await Promise.allSettled(LEGACY_KEYS.map((key) => storage.delete!(key)))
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
): number {
  if (bodies.length === 0) return 0
  let sent = 0
  for (const ws of context.ctx.getWebSockets()) {
    if (unverifiedSockets?.has(ws)) continue
    const attachment = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (attachment?.type !== "user" || !attachment.authenticated || attachment.userId !== targetUserId
      || attachment.communityContract !== BUSINESS_SCHEMA_VERSION) continue
    let deliveredAny = false
    for (const body of bodies) {
      try { ws.send(body); deliveredAny = true } catch { break }
    }
    if (deliveredAny) sent += 1
  }
  return sent
}

function broadcastRuntimeUpdate(
  context: WsDurableContext,
  targetUserId: string,
  bots: readonly StoredOwnedBotRuntimeEntry[],
  removedBotIds: readonly string[],
  unverifiedSockets?: ReadonlySet<WebSocket>,
): number {
  if (bots.length === 0 && removedBotIds.length === 0) return 0
  const wireBots = bots.map(toWireRuntimeEntry)
  const runtimeBodies: string[] = []
  const encoded = encodeCommunityBrowserEvent({
    type: WS_EVENTS.BOT_RUNTIME_UPDATE,
    bots: wireBots,
    ...(removedBotIds.length > 0 ? { removedBotIds: [...removedBotIds] } : {}),
  })
  if (encoded.ok) {
    runtimeBodies.push(encoded.body)
  } else if (encoded.reason === "oversized" && (wireBots.length > 1 || (wireBots.length > 0 && removedBotIds.length > 0))) {
    if (removedBotIds.length > 0) {
      const rm = encodeCommunityBrowserEvent({ type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [], removedBotIds: [...removedBotIds] })
      if (rm.ok) runtimeBodies.push(rm.body)
    }
    for (const entry of wireBots) {
      const single = encodeCommunityBrowserEvent({ type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [entry] })
      if (single.ok) runtimeBodies.push(single.body)
    }
  } else {
    context.log.warn("owned_bot_runtime_encode_failed", { targetUserId, reason: encoded.reason, botCount: bots.length })
    return 0
  }
  if (runtimeBodies.length === 0) return 0

  const sidechatBots: BotSidechatRuntimeBot[] = bots.map((entry) => ({
    botId: entry.botId,
    bindings: extractSidechatBindings(entry),
  }))
  const sidechatBodies = encodeSidechatRuntimeFrames("update", sidechatBots, removedBotIds)
  return sendBodiesToUserSockets(
    context,
    targetUserId,
    [...runtimeBodies, ...sidechatBodies],
    unverifiedSockets,
  )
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
  const changedBots: StoredOwnedBotRuntimeEntry[] = []
  const removedBotIds: string[] = []
  const writeIfChanged = (nextEntry: StoredOwnedBotRuntimeEntry) => {
    if (areEntriesEqual(byBotId.get(nextEntry.botId), nextEntry)) return
    setBoundedMapEntry(byBotId, nextEntry.botId, nextEntry, MAX_OWNED_BOT_RUNTIME_ENTRIES)
    changedBots.push(nextEntry)
  }

  if (mutation.op === "replace_machine") {
    const incomingIds = new Set(mutation.bots.map((bot) => bot.botId))
    for (const [botId, existing] of byBotId) {
      if (existing.machineId === mutation.machineId && !incomingIds.has(botId)) {
        byBotId.delete(botId)
        removedBotIds.push(botId)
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
        : bot.preserveExistingClones && sameOnlineMachine && bot.online
          ? existing.clones
          : []
      writeIfChanged(normalizeEntry({ botId: bot.botId, machineId: mutation.machineId, online: bot.online, state, clones }))
    }
  } else if (mutation.op === "offline_machine") {
    for (const [botId, existing] of [...byBotId.entries()]) {
      if (existing.machineId !== mutation.machineId) continue
      if (mutation.removeEntries) { byBotId.delete(botId); removedBotIds.push(botId); continue }
      writeIfChanged(normalizeEntry({ botId, machineId: existing.machineId, online: false, state: "offline", clones: [] }))
    }
  } else if (mutation.op === "upsert_bot") {
    const existing = byBotId.get(mutation.botId)
    const clones = mutation.clones ?? (existing?.machineId === mutation.machineId ? existing.clones : [])
    writeIfChanged(normalizeEntry({ botId: mutation.botId, machineId: mutation.machineId, online: mutation.online, state: mutation.state, clones }))
  } else if (mutation.op === "remove_bot") {
    if (byBotId.delete(mutation.botId)) removedBotIds.push(mutation.botId)
  }

  if (changedBots.length === 0 && removedBotIds.length === 0) return { ok: true, sent: 0, changed: false }
  await persist(context, runtimeState)
  return {
    ok: true,
    sent: broadcastRuntimeUpdate(context, targetUserId, changedBots, removedBotIds, unverifiedSockets),
    changed: true,
  }
}

export async function applyOwnedBotRuntimeBroadcastUpdate(
  context: WsDurableContext,
  targetUserId: string,
  event: CommunityBotRuntimeUpdate,
): Promise<{ ok: true; changed: boolean } | { ok: false; status: number; error: string }> {
  const hydrated = await hydrateForWrite(context, targetUserId)
  if (!hydrated.ok) return hydrated
  const runtimeState = hydrated.state
  if (!runtimeState) return { ok: true, changed: false }

  const byBotId = runtimeState.byBotId
  let changed = false
  for (const botId of event.removedBotIds ?? []) {
    if (byBotId.delete(botId)) changed = true
  }
  for (const entry of event.bots) {
    const normalized = normalizeEntry(entry)
    if (!areEntriesEqual(byBotId.get(normalized.botId), normalized)) {
      setBoundedMapEntry(byBotId, normalized.botId, normalized, MAX_OWNED_BOT_RUNTIME_ENTRIES)
      changed = true
    }
  }
  if (changed) await persist(context, runtimeState)
  return { ok: true, changed }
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
  if (typeof ws.readyState === "number" && ws.readyState !== WebSocket.OPEN) return
  const sync = encodeCommunityBrowserEvent({
    type: WS_EVENTS.BOT_TASK_UPDATE, botId: "*", channelId: "*", messageId: "*", state: "sync", updatedAt: snapshotAt,
  })
  if (sync.ok) { try { ws.send(sync.body) } catch { } }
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
    if (typeof ws.readyState === "number" && ws.readyState !== WebSocket.OPEN) return
    const attachment = ws.deserializeAttachment?.() as ConnectionState | null | undefined
    if (attachment?.type !== "user" || !attachment.authenticated || attachment.userId !== userId) return

    const storedBots: StoredOwnedBotRuntimeEntry[] = runtimeState
      ? [...runtimeState.byBotId.values()].map((entry) => ({ ...entry, clones: [...entry.clones] }))
      : []
    const wireBots = storedBots.map(toWireRuntimeEntry)
    const sidechatBots: BotSidechatRuntimeBot[] = storedBots
      .map((entry) => ({ botId: entry.botId, bindings: extractSidechatBindings(entry) }))
      .filter((bot) => bot.bindings.length > 0)
    const sidechatBodies = encodeSidechatRuntimeFrames("snapshot", sidechatBots, [])
    const sendSidechatBodies = () => {
      for (const body of sidechatBodies) {
        try { ws.send(body) } catch { return false }
      }
      return true
    }

    const encoded = encodeCommunityBrowserEvent({ type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT, bots: wireBots, snapshotAt })
    if (encoded.ok) {
      try { ws.send(encoded.body) } catch { return }
      if (!sendSidechatBodies()) return
      await sendBotTasksSyncHint(context, ws, userId, wireBots, socketState, mySeq, nowMs, snapshotAt)
      return
    }
    if (encoded.reason === "oversized" && wireBots.length > 0) {
      const emptySnap = encodeCommunityBrowserEvent({ type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT, bots: [], snapshotAt })
      if (emptySnap.ok) {
        try { ws.send(emptySnap.body) } catch { return }
        for (const entry of wireBots) {
          const update = encodeCommunityBrowserEvent({ type: WS_EVENTS.BOT_RUNTIME_UPDATE, bots: [entry] })
          if (!update.ok) continue
          try { ws.send(update.body) } catch { break }
        }
        if (!sendSidechatBodies()) return
        await sendBotTasksSyncHint(context, ws, userId, wireBots, socketState, mySeq, nowMs, snapshotAt)
        return
      }
    }
    context.log.warn("owned_bot_runtime_snapshot_encode_failed", { userId, reason: encoded.reason, botCount: wireBots.length })
  } finally {
    if (socketState.seq === mySeq) socketState.inFlight = false
  }
}

export async function notifyUserOwnedBotRuntime(
  context: WsDurableContext,
  ownerUserId: string,
  mutation: OwnedBotRuntimeMutation,
): Promise<boolean> {
  if (!isValidCommunityUserTarget(ownerUserId)) return false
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
}
