import {
  BOT_PRESENCE_RENEW_INTERVAL_MS,
  flushPendingClearedStatuses,
  flushPendingMachineOnlineSync,
  publishMachinePresence,
  renewMachineBotsPresence,
} from "./machine-presence"
import { clearAllPendingRestarts, pruneExpiredPendingRestarts } from "./machine-restart"
import { clearPendingTunnels } from "./machine-control"
import { clearWakeTypingState } from "./machine-wake-typing"
import { notifyUserDO } from "./presence-typing"
import { COMMUNITY_MACHINE_HEARTBEAT_MS, COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS, DiagnosticCommandAckMessageSchema, MachineHeartbeatAckMessageSchema, MachineUpdateStatusFrameSchema, WS_EVENTS } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { readMachineSocketAnalyticsDefaults, recordWsDoAnalyticsEvent } from "./analytics"
import {
  addPendingClearedStatusBotId,
  clearMachinePendingSync,
  clearPendingStaleClearState,
  DIAGNOSTIC_ALARM_HINT_KEY,
  enqueueMachineRuntimeTask,
  HANDLE_KEY,
  hydrateMachinePendingSync,
  IDENTITY_KEY,
  isWebSocketOpen,
  MAX_OFFLINE_SYNC_RETRIES,
  persistMachinePendingSync,
  safeCloseWebSocket,
  safeSendWebSocket,
} from "./internal"
import { clearPersistedTelemetryDedupe } from "./telemetry-cache"
import type {
  CommunityMachineConnectionState,
  CommunityMachineHandle,
  CommunityMachineIdentity,
  ConnectionState,
  WsDurableContext,
} from "./internal"

const MACHINE_READY_GRACE_MS = 15_000
const MACHINE_LEASE_RENEW_INTERVAL_MS = 300_000
const HEARTBEAT_ALARM_JITTER_MS = 5_000

type DiagnosticAlarmHint = Readonly<{ machineId: string; deadlineAt: number }>

async function ensureAlarmAtMost(context: WsDurableContext, targetMs: number): Promise<void> {
  const sync = context.machineRuntimeSync
  const startForceCloseGen = sync?.forceCloseGen ?? 0
  const current = await context.ctx.storage.getAlarm()
  if (sync && sync.forceCloseGen !== startForceCloseGen) return
  if (current == null || current > targetMs) {
    await context.ctx.storage.setAlarm(targetMs)
  }
}

function authenticatedMachineSockets(context: WsDurableContext): WebSocket[] {
  return context.ctx.getWebSockets().filter((socket) => {
    if (!isWebSocketOpen(socket)) return false
    const state = socket.deserializeAttachment() as ConnectionState
    return state?.type === "community-machine" && state.authenticated
  })
}

export function hasLiveMachineSocket(
  context: WsDurableContext,
  userId: string,
  machineId: string,
  excludeSockets?: WebSocket | ReadonlySet<WebSocket>,
  requireReady = false,
): boolean {
  return authenticatedMachineSockets(context).some((socket) => {
    if (excludeSockets instanceof Set ? excludeSockets.has(socket) : socket === excludeSockets) {
      return false
    }
    const state = socket.deserializeAttachment() as CommunityMachineConnectionState
    return state.userId === userId
      && state.machineId === machineId
      && (!requireReady || state.controlHeartbeat === true)
  })
}

export async function scheduleHeartbeatAlarm(context: WsDurableContext): Promise<void> {
  const sync = context.machineRuntimeSync
  const startForceCloseGen = sync?.forceCloseGen ?? 0
  const now = Date.now()
  const hint = await context.ctx.storage.get<DiagnosticAlarmHint>(DIAGNOSTIC_ALARM_HINT_KEY)
  const handle = await context.ctx.storage.get<CommunityMachineHandle>(HANDLE_KEY)
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  const hasMachineSocket = authenticatedMachineSockets(context).length > 0
  const candidates: number[] = []
  if (hasMachineSocket || handle || identity) {
    const jitter = Math.floor((Math.random() * 2 - 1) * HEARTBEAT_ALARM_JITTER_MS)
    candidates.push(now + Math.max(1_000, COMMUNITY_MACHINE_HEARTBEAT_MS + jitter))
  }
  if (hint) candidates.push(Math.max(now, hint.deadlineAt))
  if (candidates.length === 0) {
    await context.ctx.storage.deleteAlarm()
    return
  }
  const want = Math.min(...candidates)
  const current = await context.ctx.storage.getAlarm()
  if (sync && sync.forceCloseGen !== startForceCloseGen) return
  if (current == null || current > want) await context.ctx.storage.setAlarm(want)
}

export async function registerDiagnosticDeadline(
  context: WsDurableContext,
  machineId: string,
  deadlineAt: number,
): Promise<void> {
  const current = await context.ctx.storage.get<DiagnosticAlarmHint>(DIAGNOSTIC_ALARM_HINT_KEY)
  if (!current || current.machineId !== machineId || deadlineAt < current.deadlineAt) {
    await context.ctx.storage.put<DiagnosticAlarmHint>(DIAGNOSTIC_ALARM_HINT_KEY, {
      machineId,
      deadlineAt,
    })
  }
  await scheduleHeartbeatAlarm(context)
}

export async function handleMachineHeartbeatAck(
  _context: WsDurableContext,
  ws: WebSocket,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  const result = MachineHeartbeatAckMessageSchema.safeParse(parsed)
  if (!result.success) return false
  const state = ws.deserializeAttachment() as ConnectionState
  if (
    state?.type !== "community-machine" ||
    !state.authenticated ||
    state.userId !== identity.userId ||
    state.machineId !== identity.machineId ||
    state.controlHeartbeat !== true ||
    state.pendingHeartbeatNonce !== result.data.nonce
  ) return true
  ws.serializeAttachment({
    ...state,
    lastHeartbeatAckAt: Date.now(),
    pendingHeartbeatNonce: undefined,
  } satisfies CommunityMachineConnectionState)
  return true
}

export function handleDiagnosticCommandAck(
  context: WsDurableContext,
  ws: WebSocket,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): boolean {
  const result = DiagnosticCommandAckMessageSchema.safeParse(parsed)
  if (!result.success) return false
  const state = ws.deserializeAttachment() as ConnectionState
  if (
    state?.type !== "community-machine" ||
    !state.authenticated ||
    state.userId !== identity.userId ||
    state.machineId !== identity.machineId
  ) return true
  context.log.debug("diagnostics command receipted", {
    machineId: identity.machineId,
    reportId: result.data.reportId,
  })
  return true
}

export async function handleMachineUpdateStatusFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  ws?: WebSocket,
): Promise<void> {
  const input = MachineUpdateStatusFrameSchema.safeParse(parsed)
  if (!input.success) return
  recordWsDoAnalyticsEvent(
    context.env,
    {
      kind: "operation",
      name: "daemon.self_update",
      surface: "self_update",
      target: input.data.phase,
      outcome: input.data.phase === "started" ? "ok" : "error",
      ...(input.data.phase !== "started" ? { errorCode: input.data.code } : {}),
    },
    readMachineSocketAnalyticsDefaults(ws, identity),
  )
  try {
    const db = createDb(context.env.DB)
    const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
      type: "renew",
      epoch: identity,
    })
    if (epoch.type === "stale_epoch") return
    await notifyUserDO(context, identity.userId, {
      type: WS_EVENTS.MACHINE_UPDATE_STATUS,
      machineId: identity.machineId,
      phase: input.data.phase,
      code: input.data.code,
    })
  } catch {
    context.log.warn("machine update status frame unavailable", { machineId: identity.machineId })
  }
}

export async function clearLocalMachineLifecycle(
  context: WsDurableContext,
  options?: { readonly clearCaches?: boolean; readonly deleteIdentity?: boolean },
): Promise<void> {
  clearPendingTunnels(context)
  await clearWakeTypingState(context)
  await context.ctx.storage.delete(HANDLE_KEY)
  if (options?.deleteIdentity !== false) {
    await context.ctx.storage.delete(IDENTITY_KEY)
    if (context.machineIdentityCache) context.machineIdentityCache.value = undefined
  }
  await clearAllPendingRestarts(context)
  if (options?.clearCaches) {
    context.quotaPersistenceCache?.clear()
    context.telemetryCache?.clear()
    await clearPersistedTelemetryDedupe(context)
    if (context.machineRuntimeSync) {
      context.machineRuntimeSync.latestActivitySeqByBotId.clear()
      context.machineRuntimeSync.latestReadySocket = null
    }
  }
  if (options?.clearCaches || options?.deleteIdentity !== false) {
    await clearMachinePendingSync(context)
  }
}

async function runMarkIdentityOffline(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
  cause: "close" | "expire",
  offlineSeq: number,
  excludeSockets?: WebSocket | ReadonlySet<WebSocket>,
  startForceCloseGen = context.machineRuntimeSync?.forceCloseGen ?? 0,
  clearLocalOnStaleFlip = false,
): Promise<boolean> {
  const sync = context.machineRuntimeSync
  const isForceClosed = () => Boolean(sync && sync.forceCloseGen !== startForceCloseGen)
  const hasReplacement = () =>
    hasLiveMachineSocket(context, identity.userId, identity.machineId, excludeSockets)
  const handleStaleFlip = async (): Promise<false> => {
    if (clearLocalOnStaleFlip && !isForceClosed() && !hasReplacement()) {
      await clearLocalMachineLifecycle(context)
    }
    return false
  }
  const isSuperseded = () =>
    hasLiveMachineSocket(context, identity.userId, identity.machineId, excludeSockets, true)
    || Boolean(sync && offlineSeq > 0 && sync.latestReadySeq > offlineSeq)
    || isForceClosed()
  if (hasReplacement() || isSuperseded()) return true
  await hydrateMachinePendingSync(context)
  if (hasReplacement() || isSuperseded()) return true
  const db = createDb(context.env.DB)
  const result = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
    type: cause,
    epoch: identity,
  })
  let lastSeenAt: string
  if (result.type === "stale_epoch") {
    const pendingLastSeenAt = sync?.pendingOfflineLastSeenAt ?? null
    if (!pendingLastSeenAt) return handleStaleFlip()
    const activeCred = await queries.communityMachine.findCredentialByHash(
      db,
      identity.credentialHash,
    )
    if (
      !activeCred
      || activeCred.userId !== identity.userId
      || activeCred.machineId !== identity.machineId
    ) {
      if (sync && !isForceClosed()) {
        sync.pendingOfflineLastSeenAt = null
        sync.offlineRetryCount = 0
        await persistMachinePendingSync(context)
      }
      return handleStaleFlip()
    }
    lastSeenAt = pendingLastSeenAt
  } else {
    lastSeenAt = result.machine.lastSeenAt ?? new Date().toISOString()
    if (sync && !isForceClosed()) {
      if (offlineSeq === 0 || sync.latestReadySeq <= offlineSeq) {
        sync.latestReadySocket = null
      }
      sync.pendingOfflineLastSeenAt = lastSeenAt
      sync.pendingOnlinePresenceBroadcast = false
      sync.pendingOwnedBotRuntimeSync = false
      clearPendingStaleClearState(sync)
      await persistMachinePendingSync(context)
    }
  }
  if (isSuperseded()) return true
  let statusOk = true
  try {
    const disconnectLifecycleSeq = context.telemetryCache?.getLifecycleSeq()
    const clearedBots = await queries.communityMachine.clearBotActivityPresetsOnDisconnect(
      db,
      identity.machineId,
    )
    const liveClearedBots = disconnectLifecycleSeq === undefined
      ? clearedBots
      : clearedBots.filter(
          ({ botUserId }) =>
            (context.telemetryCache?.getAgentLifecycleGeneration(botUserId) ?? 0)
            <= disconnectLifecycleSeq,
        )
    if (sync && (liveClearedBots.length > 0 || sync.pendingStatusUpdates.size > 0)) {
      if (isForceClosed()) return true
      sync.pendingStatusUpdates.clear()
      for (const { botUserId } of liveClearedBots) {
        addPendingClearedStatusBotId(sync, botUserId)
      }
      await persistMachinePendingSync(context)
    }
    const pendingIds = [
      ...(sync?.pendingClearedStatusBotIds ?? liveClearedBots.map(({ botUserId }) => botUserId)),
    ]
    if (pendingIds.length > 0) {
      if (!isSuperseded()) {
        statusOk = await flushPendingClearedStatuses(context, identity.userId, {
          shouldContinue: () => !isForceClosed(),
          fallbackBotIds: pendingIds,
        })
      } else {
        // D1 was already cleared before the replacement socket arrived; pendingClearedStatusBotIds
        // stays persisted so the superseding ready (or flapping close) broadcasts STATUS_UPDATE(null, null),
        // and invalidating telemetryCache ensures live resyncs are never suppressed by a stale cache hit.
        for (const botUserId of pendingIds) {
          context.telemetryCache?.invalidateAgent(botUserId)
        }
        return true
      }
    }
  } catch (err) {
    statusOk = false
    context.log.warn("disconnect bot activity preset cleanup failed", {
      machineId: identity.machineId,
      err: String(err),
    })
  }
  if (isSuperseded()) return true
  const presenceOk = await publishMachinePresence(
    context,
    identity.userId,
    {
      type: WS_EVENTS.MACHINE_STATUS,
      machineId: identity.machineId,
      status: "offline",
      lastSeenAt,
    },
    false,
    undefined,
    () => !isSuperseded(),
  )
  if (!isSuperseded()) {
    if (presenceOk && statusOk) {
      if (!hasReplacement()) {
        clearPendingTunnels(context)
        await clearLocalMachineLifecycle(context, { clearCaches: true })
      } else if (sync) {
        sync.pendingOfflineLastSeenAt = null
        sync.offlineRetryCount = 0
        await persistMachinePendingSync(context)
      }
    } else if (!hasReplacement()) {
      clearPendingTunnels(context)
      const nextRetry = (sync?.offlineRetryCount ?? 0) + 1
      if (sync && nextRetry <= MAX_OFFLINE_SYNC_RETRIES) {
        sync.offlineRetryCount = nextRetry
        await persistMachinePendingSync(context)
        if (!isSuperseded()) await ensureAlarmAtMost(context, Date.now() + COMMUNITY_MACHINE_HEARTBEAT_MS)
      } else {
        context.log.warn("machine_offline_sync_retries_exhausted", {
          machineId: identity.machineId,
          retries: nextRetry,
        })
        await clearLocalMachineLifecycle(context, { clearCaches: true })
      }
    }
  }
  return true
}

export async function markIdentityOffline(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
  cause: "close" | "expire",
  excludeSockets?: WebSocket | ReadonlySet<WebSocket>,
  options?: {
    readonly serializeOnFrameQueue?: boolean
    readonly startForceCloseGen?: number
    readonly clearLocalOnStaleFlip?: boolean
  },
): Promise<boolean> {
  const sync = context.machineRuntimeSync
  const startForceCloseGen = options?.startForceCloseGen ?? (sync?.forceCloseGen ?? 0)
  if (hasLiveMachineSocket(context, identity.userId, identity.machineId, excludeSockets)) {
    return true
  }
  const offlineSeq = sync ? ++sync.ingressSeq : 0
  if (sync) {
    sync.latestOfflineSeq = offlineSeq
  }
  const run = () =>
    runMarkIdentityOffline(
      context, identity, cause, offlineSeq, excludeSockets, startForceCloseGen, options?.clearLocalOnStaleFlip,
    )
  if (options?.serializeOnFrameQueue === false) return run()
  return enqueueMachineRuntimeTask(sync, "frameQueue", run)
}

async function sweepDiagnosticDeadlines(context: WsDurableContext, nowMs: number): Promise<void> {
  const hint = await context.ctx.storage.get<DiagnosticAlarmHint>(DIAGNOSTIC_ALARM_HINT_KEY)
  if (!hint || hint.deadlineAt > nowMs) return
  try {
    const db = createDb(context.env.DB)
    await queries.communityDiagnosticReport.timeoutPendingDiagnosticReportsForMachine(db, {
      machineId: hint.machineId,
      nowMs,
    })
    const next = await queries.communityDiagnosticReport.getNextPendingDiagnosticDeadlineForMachine(db, {
      machineId: hint.machineId,
    })
    if (next == null) await context.ctx.storage.delete(DIAGNOSTIC_ALARM_HINT_KEY)
    else await context.ctx.storage.put<DiagnosticAlarmHint>(DIAGNOSTIC_ALARM_HINT_KEY, {
      machineId: hint.machineId,
      deadlineAt: next,
    })
  } catch (err) {
    context.log.warn("diagnostics deadline sweep failed", {
      machineId: hint.machineId,
      err: String(err),
    })
    await context.ctx.storage.put<DiagnosticAlarmHint>(DIAGNOSTIC_ALARM_HINT_KEY, {
      machineId: hint.machineId,
      deadlineAt: nowMs + COMMUNITY_MACHINE_HEARTBEAT_MS,
    })
  }
}

export async function handleCommunityMachineClose(
  context: WsDurableContext,
  state: CommunityMachineConnectionState,
  closingSocket: WebSocket,
): Promise<void> {
  const sync = context.machineRuntimeSync
  const startForceCloseGen = sync?.forceCloseGen ?? 0
  const isForceClosed = () => Boolean(sync && sync.forceCloseGen !== startForceCloseGen)
  if (sync?.latestReadySocket === closingSocket) {
    sync.latestReadySocket = null
  }
  context.log.debug("community machine websocket closed", { machineId: state.machineId, userId: state.userId })
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  if (isForceClosed()) return
  if (!identity) {
    const hasHandle = (await context.ctx.storage.get(HANDLE_KEY)) !== undefined
    if (isForceClosed()) return
    if (!hasLiveMachineSocket(context, state.userId, state.machineId, closingSocket) && hasHandle) {
      await clearLocalMachineLifecycle(context, { deleteIdentity: false })
    }
    if (!isForceClosed()) await scheduleHeartbeatAlarm(context)
    return
  }
  if (hasLiveMachineSocket(context, state.userId, state.machineId, closingSocket)) return
  clearPendingTunnels(context)
  try {
    const flipped = await markIdentityOffline(context, identity, "close", closingSocket, {
      startForceCloseGen,
      clearLocalOnStaleFlip: true,
    })
    if (isForceClosed() || !flipped) return
  } catch (err) {
    context.log.warn("session close transition failed", { err: String(err) })
    if (!isForceClosed()) {
      await context.ctx.storage.setAlarm(Date.now() + COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS)
    }
  }
  if (!isForceClosed()) await scheduleHeartbeatAlarm(context)
}

export async function handleMachineAlarm(context: WsDurableContext): Promise<void> {
  const sync = context.machineRuntimeSync
  const startForceCloseGen = sync?.forceCloseGen ?? 0
  const isForceClosed = () => Boolean(sync && sync.forceCloseGen !== startForceCloseGen)
  const scheduleAlarmIfLive = async (atMs: number) => {
    if (!isForceClosed()) await context.ctx.storage.setAlarm(atMs)
  }
  const scheduleHeartbeatIfLive = async () => {
    if (!isForceClosed()) await scheduleHeartbeatAlarm(context)
  }
  const now = Date.now()
  await sweepDiagnosticDeadlines(context, now)
  await pruneExpiredPendingRestarts(context, now)
  await hydrateMachinePendingSync(context)
  if (isForceClosed()) return

  const liveMachines: Array<{
    ws: WebSocket
    userId: string
    machineId: string
    presenceRenewedAt?: number
    lastLeaseRenewedAt?: number
  }> = []
  let expiredMachineSocket = false
  const expiredSockets = new Set<WebSocket>()
  let earliestReadyDeadline: number | null = null
  for (const ws of authenticatedMachineSockets(context)) {
    const state = ws.deserializeAttachment() as CommunityMachineConnectionState
    if (state.controlHeartbeat !== true) {
      if (
        state.controlHeartbeat === undefined
        && typeof state.connectedAt === "number"
        && now - state.connectedAt < MACHINE_READY_GRACE_MS
      ) {
        const readyDeadline = state.connectedAt + MACHINE_READY_GRACE_MS
        earliestReadyDeadline = earliestReadyDeadline === null
          ? readyDeadline
          : Math.min(earliestReadyDeadline, readyDeadline)
        continue
      }
      expiredMachineSocket = true
      expiredSockets.add(ws)
      safeCloseWebSocket(ws, 1008, "Daemon upgrade required")
      continue
    }
    const lastAckAt = state.lastHeartbeatAckAt ?? 0
    if (now - lastAckAt >= COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS) {
      expiredMachineSocket = true
      expiredSockets.add(ws)
      recordWsDoAnalyticsEvent(
        context.env,
        {
          kind: "lifecycle",
          name: "ws.machine_disconnect",
          surface: "ws_machine",
          outcome: "timeout",
          errorCode: "heartbeat_expired",
        },
        {
          actorId: state.userId,
          clientType: "daemon",
          platform: state.platform ?? "server",
          ...(state.daemonVersion ? { appVersion: state.daemonVersion } : {}),
        },
      )
      safeCloseWebSocket(ws, 1011, "Heartbeat lease expired")
      continue
    }
    const nonce = state.pendingHeartbeatNonce ?? crypto.randomUUID()
    ws.serializeAttachment({ ...state, pendingHeartbeatNonce: nonce })
    safeSendWebSocket(ws, JSON.stringify({ type: "machine:heartbeat", nonce }))
    liveMachines.push({
      ws,
      userId: state.userId,
      machineId: state.machineId,
      presenceRenewedAt: state.presenceRenewedAt,
      lastLeaseRenewedAt: state.lastLeaseRenewedAt,
    })
  }

  if (liveMachines.length > 0) {
    const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
    if (isForceClosed()) return
    const hasPendingSync = Boolean(
      sync && (
        sync.pendingOnlinePresenceBroadcast
        || sync.pendingOwnedBotRuntimeSync
        || sync.pendingClearedStatusBotIds.size > 0
        || sync.pendingStatusUpdates.size > 0
        || sync.pendingOfflineLastSeenAt !== null
      ),
    )
    let dbInstance: ReturnType<typeof createDb> | undefined
    const getDb = () => (dbInstance ??= createDb(context.env.DB))
    let currentLeaseCount = 0
    let heartbeatUnavailable = false
    for (const machine of liveMachines) {
      if (identity && identity.userId === machine.userId && identity.machineId === machine.machineId) {
        const stampAttachment = (patch: Partial<CommunityMachineConnectionState>) => {
          if (!isWebSocketOpen(machine.ws)) return
          const latest = machine.ws.deserializeAttachment() as ConnectionState
          if (
            latest?.type === "community-machine"
            && latest.authenticated
            && latest.userId === machine.userId
            && latest.machineId === machine.machineId
          ) {
            machine.ws.serializeAttachment({
              ...latest,
              ...patch,
            } satisfies CommunityMachineConnectionState)
          }
        }
        const maybeRenewBotsPresence = async () => {
          if (
            machine.presenceRenewedAt === undefined
            || now - machine.presenceRenewedAt >= BOT_PRESENCE_RENEW_INTERVAL_MS
          ) {
            const renewed = await renewMachineBotsPresence(context, identity.machineId)
            if (renewed && !isForceClosed()) stampAttachment({ presenceRenewedAt: now })
          }
        }
        const needsLeaseRenew =
          hasPendingSync
          || machine.lastLeaseRenewedAt === undefined
          || now < machine.lastLeaseRenewedAt
          || now - machine.lastLeaseRenewedAt >= MACHINE_LEASE_RENEW_INTERVAL_MS
        if (!needsLeaseRenew) {
          currentLeaseCount++
          await maybeRenewBotsPresence()
          continue
        }
        try {
          const heartbeat = await queries.communityMachineSession.transitionMachineSessionEpoch(getDb(), {
            type: "renew",
            epoch: identity,
          })
          if (heartbeat.type === "stale_epoch") {
            expiredMachineSocket = true
            for (const ws of authenticatedMachineSockets(context)) {
              const state = ws.deserializeAttachment() as CommunityMachineConnectionState
              if (state.userId === machine.userId && state.machineId === machine.machineId) {
                expiredSockets.add(ws)
                safeCloseWebSocket(ws, 1008, "Credential no longer current")
              }
            }
            if (!hasLiveMachineSocket(context, machine.userId, machine.machineId, expiredSockets)) {
              clearPendingTunnels(context)
            }
            continue
          }
          currentLeaseCount++
          stampAttachment({ lastLeaseRenewedAt: now })
          const stillLive = () =>
            !isForceClosed() && hasLiveMachineSocket(context, identity.userId, identity.machineId, undefined, true)
          const lastSeenAt = heartbeat.machine.lastSeenAt ?? new Date().toISOString()
          const onlineBroadcastNeeded =
            heartbeat.priorStatus === "offline"
            || Boolean(sync?.pendingOnlinePresenceBroadcast)
          const published = await flushPendingMachineOnlineSync(
            context,
            identity.userId,
            identity.machineId,
            lastSeenAt,
            stillLive,
            heartbeat.priorStatus === "offline",
            { serializeClearedStatusFlush: true },
          )
          if (isForceClosed()) return
          if (published) stampAttachment({ presenceRenewedAt: now })
          else if (!onlineBroadcastNeeded) await maybeRenewBotsPresence()
        } catch (err) {
          heartbeatUnavailable = true
          context.log.warn("current-epoch heartbeat failed", { err: String(err) })
        }
      }
    }
    if (isForceClosed()) return
    if (currentLeaseCount > 0 || heartbeatUnavailable) {
      await scheduleHeartbeatIfLive()
      if (earliestReadyDeadline !== null && !isForceClosed()) {
        await ensureAlarmAtMost(context, earliestReadyDeadline)
      }
      return
    }
  }

  if (earliestReadyDeadline !== null) {
    if (isForceClosed()) return
    await scheduleHeartbeatIfLive()
    if (!isForceClosed()) await ensureAlarmAtMost(context, earliestReadyDeadline)
    return
  }

  const stored = await context.ctx.storage.get<CommunityMachineHandle>(HANDLE_KEY)
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  if (isForceClosed()) return
  if ((expiredMachineSocket || Boolean(sync?.pendingOfflineLastSeenAt)) && identity) {
    try {
      await markIdentityOffline(context, identity, "expire", expiredSockets, {
        startForceCloseGen,
        clearLocalOnStaleFlip: true,
      })
      if (isForceClosed()) return
    } catch (err) {
      context.log.warn("session expiry transition failed", { err: String(err) })
      if (!hasLiveMachineSocket(context, identity.userId, identity.machineId, expiredSockets)) {
        clearPendingTunnels(context)
      }
      await scheduleAlarmIfLive(now + COMMUNITY_MACHINE_HEARTBEAT_MS)
      return
    }
    await scheduleHeartbeatIfLive()
    return
  }
  const handle = stored ?? (identity ? { userId: identity.userId, machineId: identity.machineId } : undefined)
  if (!handle) {
    await scheduleHeartbeatIfLive()
    return
  }

  const db = createDb(context.env.DB)
  let machine: Awaited<ReturnType<typeof queries.communityMachine.getMachineByIdForUser>>
  try {
    machine = await queries.communityMachine.getMachineByIdForUser(db, handle.userId, handle.machineId)
  } catch (err) {
    context.log.warn("stale session lookup failed", { err: String(err) })
    await scheduleAlarmIfLive(now + COMMUNITY_MACHINE_HEARTBEAT_MS)
    return
  }
  if (isForceClosed()) return
  if (!machine) {
    if (!hasLiveMachineSocket(context, handle.userId, handle.machineId)) {
      await clearLocalMachineLifecycle(context)
    }
    await scheduleHeartbeatIfLive()
    return
  }
  const lastSeen = machine.lastSeenAt ? Date.parse(machine.lastSeenAt) : 0
  const elapsed = now - lastSeen
  if (elapsed >= COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS) {
    if (identity) {
      try {
        await markIdentityOffline(context, identity, "expire", undefined, {
          startForceCloseGen,
          clearLocalOnStaleFlip: true,
        })
      } catch (err) {
        context.log.warn("stale session expiry transition failed", { err: String(err) })
        await scheduleAlarmIfLive(now + COMMUNITY_MACHINE_HEARTBEAT_MS)
        return
      }
      if (isForceClosed()) return
    } else {
      await publishMachinePresence(
        context,
        handle.userId,
        {
          type: WS_EVENTS.MACHINE_STATUS,
          machineId: handle.machineId,
          status: "offline",
          lastSeenAt: machine.lastSeenAt ?? new Date().toISOString(),
        },
        false,
        undefined,
        () => !isForceClosed(),
      ).catch(() => { })
      if (!isForceClosed() && !hasLiveMachineSocket(context, handle.userId, handle.machineId)) {
        await clearLocalMachineLifecycle(context, { deleteIdentity: false })
      }
    }
    await scheduleHeartbeatIfLive()
    return
  }
  await scheduleAlarmIfLive(now + (COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS - elapsed))
}
