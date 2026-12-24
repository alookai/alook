import { AgentSessionMessageSchema, SessionErrorFrameSchema, WS_EVENTS } from "@alook/shared"
import { sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { readMachineSocketAnalyticsDefaults, recordWsDoAnalyticsEvent } from "./analytics"
import { handleFrameForBoundBot } from "./bound-bot-frame"
import { deliverBotErrorDmAlert } from "./bot-error-alert"
import { markRuntimeErrorOverlayPresence } from "./machine-ready"
import {
  normalizeRestartAttribution,
  RESTART_PENDING_PREFIX,
  RESTART_PENDING_TTL_MS,
  restartPendingKey,
  RUNTIME_ERROR_KEY,
} from "./internal"
import type {
  CommunityMachineIdentity,
  ResetTrigger,
  RestartAttribution,
  WsDurableContext,
} from "./internal"

export type MachineRestartHooks = Readonly<{
  fanOutMachineUpdated: (userId: string, machineId: string) => Promise<void>
  notifyUser: (userId: string, payload: unknown) => Promise<void>
}>

export async function handleAgentCommandAck(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  hooks: MachineRestartHooks,
  ws?: WebSocket,
): Promise<boolean> {
  if (
    !parsed || typeof parsed !== "object" || !("type" in parsed) ||
    typeof (parsed as { type: unknown }).type !== "string" ||
    (
      (parsed as { type: string }).type !== "agent_wake_ack" &&
      (parsed as { type: string }).type !== "agent_stopped_ack"
    )
  ) return false

  const ack = parsed as {
    type: string
    agentId?: string
    launchId?: string
    status?: string
    error?: { code?: string; message?: string }
  }
  if (ack.type === "agent_wake_ack" && (ack.status === "ok" || ack.status === "error")) {
    recordWsDoAnalyticsEvent(
      context.env,
      {
        kind: "operation",
        name: "bot.wake_ack",
        surface: "bot_wake",
        outcome: ack.status,
        ...(ack.status === "error" ? { errorCode: sanitizeAnalyticsSlug(ack.error?.code, "wake_error") } : {}),
      },
      readMachineSocketAnalyticsDefaults(ws, identity),
    )
  }
  if (ack.status === "error") {
    context.log.warn("agent command ack error", {
      machineId: identity.machineId,
      type: ack.type,
      agentId: ack.agentId,
      code: ack.error?.code,
      message: ack.error?.message,
    })
    if (ack.type === "agent_wake_ack" && typeof ack.launchId === "string" && ack.launchId.length > 0) {
      await evictPendingReset(context, ack.launchId)
    }
  } else if (ack.status === "ok") {
    if (ack.type === "agent_stopped_ack" && typeof ack.launchId === "string" && typeof ack.agentId === "string") {
      const stored = await context.ctx.storage.get<RestartAttribution>(restartPendingKey(ack.launchId))
      if (stored?.kind === "nap" && stored.stoppedAgentId === ack.agentId) {
        await completeRestart(context, identity, hooks, ack.agentId, ack.launchId, stored)
      }
    }
    context.log.debug("agent command ack ok", {
      machineId: identity.machineId,
      type: ack.type,
      agentId: ack.agentId,
    })
  }
  return true
}

function formatRuntimeUnavailableMessage(requested: string, available: readonly string[]): string {
  const cleanRequested = requested.trim()
  const cleanAvailable = available.map((v) => v.trim()).filter((v) => v.length > 0)
  if (cleanRequested && cleanAvailable.length > 0) {
    return `Runtime "${cleanRequested}" is not available on this machine (available: ${cleanAvailable.join(", ")}).`
  }
  if (cleanRequested) {
    return `Runtime "${cleanRequested}" is not available on this machine.`
  }
  return "Selected runtime is not available on this machine."
}

export async function handleSessionErrorFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  hooks: MachineRestartHooks,
  ws?: WebSocket,
): Promise<boolean> {
  const sessionErrorParse = SessionErrorFrameSchema.safeParse(parsed)
  if (!sessionErrorParse.success || sessionErrorParse.data.code !== "runtime_not_available") return false

  recordWsDoAnalyticsEvent(
    context.env,
    {
      kind: "operation",
      name: "bot.session_error",
      surface: "bot_session",
      outcome: "error",
      errorCode: "runtime_not_available",
    },
    readMachineSocketAnalyticsDefaults(ws, identity),
  )

  const payload = sessionErrorParse.data.payload ?? {}
  const requested = typeof payload.requested === "string" ? payload.requested : ""
  const availableRaw = Array.isArray(payload.available) ? payload.available : []
  const available = availableRaw.filter((value): value is string => typeof value === "string")
  const overlay = { requested, available, at: new Date().toISOString() }
  await context.ctx.storage.put(RUNTIME_ERROR_KEY, overlay)
  markRuntimeErrorOverlayPresence(context.ctx, "present")
  const launchId = sessionErrorParse.data.launchId
  if (typeof launchId === "string" && launchId.length > 0) {
    await evictPendingReset(context, launchId)
  }
  await hooks.fanOutMachineUpdated(identity.userId, identity.machineId).catch(() => { })

  const agentId = sessionErrorParse.data.agentId
  if (typeof agentId === "string" && agentId.length > 0) {
    try {
      const db = createDb(context.env.DB)
      const binding = await withD1Retry(
        () => queries.communityBot.getBotBindingWithOwner(db, agentId),
        { route: "ws-do:session-error-binding" },
      )
      if (binding && binding.machineId === identity.machineId) {
        const errorPayload = {
          scope: "spawn" as const,
          code: "runtime_not_available",
          message: formatRuntimeUnavailableMessage(requested, available),
          model: null,
        }
        const normalizedLaunchId = typeof launchId === "string" && launchId.length > 0 ? launchId : null
        const inserted = await queries.communityBotAuditLog.insertBotActivityEventAndPrune(db, {
          botId: agentId,
          sessionId: null,
          launchId: normalizedLaunchId,
          kind: "error",
          payload: JSON.stringify(errorPayload),
        })
        if (inserted) {
          await hooks.notifyUser(binding.ownerUserId, {
            type: WS_EVENTS.BOT_AUDIT_EVENT,
            botId: agentId,
            id: inserted.id,
            kind: "error",
            payload: errorPayload,
            sessionId: null,
            launchId: normalizedLaunchId,
            createdAt: inserted.createdAt,
          }).catch(() => { })
          await deliverBotErrorDmAlert(context, db, {
            ownerUserId: binding.ownerUserId,
            botId: agentId,
            botName: binding.name,
            botDiscriminator: binding.discriminator,
            eventId: inserted.id,
            scope: errorPayload.scope,
            code: errorPayload.code,
            message: errorPayload.message,
            model: errorPayload.model,
            occurredAt: inserted.createdAt,
            notifyUser: hooks.notifyUser,
          })
        }
      }
    } catch (err) {
      context.log.warn("bot_error_runtime_unavailable_alert_failed", {
        machineId: identity.machineId,
        agentId,
        err: err instanceof Error ? err : new Error(String(err)),
      })
    }
  }
  return true
}

export async function handleAgentSessionFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  hooks: MachineRestartHooks,
): Promise<boolean> {
  const sessionParse = AgentSessionMessageSchema.safeParse(parsed)
  if (!sessionParse.success) return false

  const { agentId, launchId } = sessionParse.data
  const stored = await context.ctx.storage.get<ResetTrigger | RestartAttribution>(restartPendingKey(launchId))
  if (!stored) return true
  const attribution = normalizeRestartAttribution(stored)
  if (attribution.kind === "nap" && attribution.stoppedAgentId !== undefined) return true
  await completeRestart(context, identity, hooks, agentId, launchId, attribution)
  return true
}

async function completeRestart(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
  hooks: MachineRestartHooks,
  agentId: string,
  launchId: string,
  attribution: RestartAttribution,
): Promise<void> {
  await evictPendingReset(context, launchId)
  const db = createDb(context.env.DB)
  await handleFrameForBoundBot(context, {
    frameType: "agent_session",
    agentId,
    machineId: identity.machineId,
    writeCategory: "ws_frame_dropped_write",
    resolveBinding: () => withD1Retry(
      () => queries.communityBot.getBotBindingWithOwner(db, agentId),
      { route: "ws-do:agent-session-binding" },
    ),
    isMatch: (binding) => binding.machineId === identity.machineId,
    write: async (binding) => {
      const inserted = attribution.kind === "nap"
        ? await queries.communityBotAuditLog.insertBotAuditNap(db, { botId: agentId, launchId })
        : attribution.kind === "session_reset"
          ? await queries.communityBotAuditLog.insertBotAuditSessionReset(db, {
              botId: agentId,
              launchId,
              trigger: attribution.trigger,
            })
          : attribution.kind === "model_switch"
            ? await queries.communityBotAuditLog.insertBotAuditModelChanged(db, {
                botId: agentId,
                launchId,
                from: attribution.from,
                to: attribution.to,
              })
            : await queries.communityBotAuditLog.insertBotAuditProviderChanged(db, {
                botId: agentId,
                launchId,
                from: attribution.from,
                to: attribution.to,
              })
      if (!inserted) return
      if (attribution.kind !== "model_switch") {
        await queries.communityBot.touchBotRefreshContext(db, agentId, inserted.createdAt)
      }
      const payload = attribution.kind === "nap"
        ? { trigger: "nap" }
        : attribution.kind === "session_reset"
          ? { trigger: attribution.trigger }
          : { from: attribution.from, to: attribution.to }
      await hooks.notifyUser(binding.ownerUserId, {
        type: WS_EVENTS.BOT_AUDIT_EVENT,
        botId: agentId,
        id: inserted.id,
        kind: attribution.kind === "provider_switch"
          ? "provider_changed"
          : attribution.kind === "model_switch"
            ? "model_changed"
            : attribution.kind,
        payload,
        sessionId: null,
        launchId,
        createdAt: inserted.createdAt,
      }).catch(() => { })
    },
  })
}

const DO_STORAGE_BATCH_MAX_KEYS = 128

interface PendingRestartCacheEntry {
  state: "absent" | "present"
  generation: number
}

const pendingRestartPresence = new WeakMap<DurableObjectState, PendingRestartCacheEntry>()

function markPendingRestartPresent(ctx: DurableObjectState): void {
  const prev = pendingRestartPresence.get(ctx)
  pendingRestartPresence.set(ctx, { state: "present", generation: (prev?.generation ?? 0) + 1 })
}

async function putPendingEntriesBatched(
  storage: DurableObjectStorage,
  entries: ReadonlyArray<readonly [string, RestartAttribution]>,
): Promise<void> {
  if (entries.length === 1) {
    const [key, value] = entries[0]!
    await storage.put<RestartAttribution>(key, value)
    return
  }
  for (let i = 0; i < entries.length; i += DO_STORAGE_BATCH_MAX_KEYS) {
    await storage.put<RestartAttribution>(
      Object.fromEntries(entries.slice(i, i + DO_STORAGE_BATCH_MAX_KEYS)),
    )
  }
}

async function deleteKeysBatched(
  storage: DurableObjectStorage,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 1) {
    await storage.delete(keys[0]!)
    return
  }
  for (let i = 0; i < keys.length; i += DO_STORAGE_BATCH_MAX_KEYS) {
    await storage.delete(keys.slice(i, i + DO_STORAGE_BATCH_MAX_KEYS))
  }
}

export async function putPendingRestart(
  context: WsDurableContext,
  launchId: string,
  attribution: RestartAttribution,
): Promise<void> {
  if (launchId.length === 0) return
  markPendingRestartPresent(context.ctx)
  try {
    await context.ctx.storage.put<RestartAttribution>(restartPendingKey(launchId), attribution)
  } finally {
    markPendingRestartPresent(context.ctx)
  }
}

export async function recordPendingRestarts(
  context: WsDurableContext,
  body: string,
): Promise<void> {
  let frame: unknown
  try {
    frame = JSON.parse(body)
  } catch {
    return
  }
  if (!frame || typeof frame !== "object") return
  const parsed = frame as { type?: unknown }
  const now = Date.now()
  const entries: Array<readonly [string, RestartAttribution]> = []
  const queue = (launchId: unknown, attribution: RestartAttribution) => {
    if (typeof launchId !== "string" || launchId.length === 0) return
    entries.push([restartPendingKey(launchId), { ...attribution, createdAt: now }])
  }
  if (parsed.type === "agent:reset") {
    queue((parsed as { launchId?: unknown }).launchId, { kind: "session_reset", trigger: "single" })
  } else if (parsed.type === "agent:nap") {
    const nap = parsed as { launchId?: unknown; agentId?: unknown; handoff?: unknown }
    if (nap.handoff === undefined && typeof nap.agentId !== "string") return
    queue(nap.launchId, {
      kind: "nap",
      ...(nap.handoff === undefined ? { stoppedAgentId: nap.agentId as string } : {}),
    })
  } else if (parsed.type === "machine:reset_all") {
    const resets = (parsed as { resets?: unknown }).resets
    if (Array.isArray(resets)) {
      for (const reset of resets) {
        if (reset && typeof reset === "object") {
          queue((reset as { launchId?: unknown }).launchId, { kind: "session_reset", trigger: "reset_all" })
        }
      }
    }
  }
  if (entries.length === 0) return
  markPendingRestartPresent(context.ctx)
  try {
    await putPendingEntriesBatched(context.ctx.storage, entries)
  } finally {
    markPendingRestartPresent(context.ctx)
  }
}

async function evictPendingReset(context: WsDurableContext, launchId: string): Promise<void> {
  await context.ctx.storage.delete(restartPendingKey(launchId))
}

export async function clearAllPendingRestarts(context: WsDurableContext): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage.list !== "function") return
  const entryBefore = pendingRestartPresence.get(context.ctx)
  if (entryBefore?.state === "absent") return
  const genBefore = entryBefore?.generation ?? 0
  const entries = await storage.list({ prefix: RESTART_PENDING_PREFIX })
  const keys = [...entries.keys()]
  if (keys.length > 0) {
    await deleteKeysBatched(storage, keys)
  }
  if ((pendingRestartPresence.get(context.ctx)?.generation ?? 0) === genBefore) {
    pendingRestartPresence.set(context.ctx, { state: "absent", generation: genBefore })
  }
}

export async function pruneExpiredPendingRestarts(
  context: WsDurableContext,
  nowMs: number,
): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage.list !== "function") return
  const entryBefore = pendingRestartPresence.get(context.ctx)
  if (entryBefore?.state === "absent") return
  const genBefore = entryBefore?.generation ?? 0
  const entries = await storage.list<ResetTrigger | RestartAttribution>({ prefix: RESTART_PENDING_PREFIX })
  const expiredKeys: string[] = []
  let remainingCount = 0
  for (const [key, value] of entries) {
    if (
      typeof value === "object"
      && value !== null
      && typeof value.createdAt === "number"
      && nowMs - value.createdAt >= RESTART_PENDING_TTL_MS
    ) {
      expiredKeys.push(key)
    } else {
      remainingCount += 1
    }
  }
  if (expiredKeys.length > 0) {
    await deleteKeysBatched(storage, expiredKeys)
  }
  if (remainingCount === 0 && (pendingRestartPresence.get(context.ctx)?.generation ?? 0) === genBefore) {
    pendingRestartPresence.set(context.ctx, { state: "absent", generation: genBefore })
  }
}
