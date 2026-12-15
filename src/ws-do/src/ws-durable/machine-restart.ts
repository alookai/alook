import { AgentSessionMessageSchema, SessionErrorFrameSchema, WS_EVENTS } from "@alook/shared"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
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
): Promise<boolean> {
  const sessionErrorParse = SessionErrorFrameSchema.safeParse(parsed)
  if (!sessionErrorParse.success || sessionErrorParse.data.code !== "runtime_not_available") return false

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
  const put = async (launchId: unknown, attribution: RestartAttribution) => {
    if (typeof launchId !== "string" || launchId.length === 0) return
    await context.ctx.storage.put<RestartAttribution>(restartPendingKey(launchId), {
      ...attribution,
      createdAt: now,
    })
  }
  if (parsed.type === "agent:reset") {
    await put((parsed as { launchId?: unknown }).launchId, { kind: "session_reset", trigger: "single" })
  } else if (parsed.type === "agent:nap") {
    const nap = parsed as { launchId?: unknown; agentId?: unknown; handoff?: unknown }
    if (nap.handoff === undefined && typeof nap.agentId !== "string") return
    await put(nap.launchId, {
      kind: "nap",
      ...(nap.handoff === undefined ? { stoppedAgentId: nap.agentId as string } : {}),
    })
  } else if (parsed.type === "machine:reset_all") {
    const resets = (parsed as { resets?: unknown }).resets
    if (Array.isArray(resets)) {
      for (const reset of resets) {
        if (reset && typeof reset === "object") {
          await put((reset as { launchId?: unknown }).launchId, { kind: "session_reset", trigger: "reset_all" })
        }
      }
    }
  }
}

async function evictPendingReset(context: WsDurableContext, launchId: string): Promise<void> {
  await context.ctx.storage.delete(restartPendingKey(launchId))
}

export async function clearAllPendingRestarts(context: WsDurableContext): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage.list !== "function") return
  const entries = await storage.list({ prefix: RESTART_PENDING_PREFIX })
  for (const key of entries.keys()) {
    await storage.delete(key)
  }
}

export async function pruneExpiredPendingRestarts(
  context: WsDurableContext,
  nowMs: number,
): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage.list !== "function") return
  const entries = await storage.list<ResetTrigger | RestartAttribution>({ prefix: RESTART_PENDING_PREFIX })
  for (const [key, value] of entries) {
    if (
      typeof value === "object"
      && value !== null
      && typeof value.createdAt === "number"
      && nowMs - value.createdAt >= RESTART_PENDING_TTL_MS
    ) {
      await storage.delete(key)
    }
  }
}
