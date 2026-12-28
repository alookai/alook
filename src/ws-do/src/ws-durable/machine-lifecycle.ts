import {
  BOT_PRESENCE_RENEW_INTERVAL_MS,
  flushPendingMachineOnlineSync,
  publishMachinePresence,
  renewMachineBotsPresence,
} from "./machine-presence"
import { clearAllPendingRestarts, pruneExpiredPendingRestarts } from "./machine-restart"
import { clearPendingTunnels } from "./machine-control"
import { broadcastBotStatusUpdates } from "./ws-actor-egress"
import { notifyUserDO } from "./presence-typing"
import { COMMUNITY_MACHINE_HEARTBEAT_MS, COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS, DiagnosticCommandAckMessageSchema, MachineHeartbeatAckMessageSchema, MachineUpdateStatusFrameSchema, WS_EVENTS } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { readMachineSocketAnalyticsDefaults, recordWsDoAnalyticsEvent } from "./analytics"
import {
  DIAGNOSTIC_ALARM_HINT_KEY,
  enqueueMachineRuntimeTask,
  HANDLE_KEY,
  IDENTITY_KEY,
  isMachineSocketOpen,
} from "./internal"
import type {
  CommunityMachineConnectionState,
  CommunityMachineHandle,
  CommunityMachineIdentity,
  ConnectionState,
  WsDurableContext,
} from "./internal"

const MACHINE_READY_GRACE_MS = 15_000

type DiagnosticAlarmHint = Readonly<{ machineId: string; deadlineAt: number }>

async function ensureAlarmAtMost(context: WsDurableContext, targetMs: number): Promise<void> {
  const current = await context.ctx.storage.getAlarm()
  if (current == null || current > targetMs) {
    await context.ctx.storage.setAlarm(targetMs)
  }
}

function authenticatedMachineSockets(context: WsDurableContext): WebSocket[] {
  return context.ctx.getWebSockets().filter((socket) => {
    if (!isMachineSocketOpen(socket)) return false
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
  const now = Date.now()
  const hint = await context.ctx.storage.get<DiagnosticAlarmHint>(DIAGNOSTIC_ALARM_HINT_KEY)
  const handle = await context.ctx.storage.get<CommunityMachineHandle>(HANDLE_KEY)
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  const hasMachineSocket = authenticatedMachineSockets(context).length > 0
  const candidates: number[] = []
  if (hasMachineSocket || handle || identity) candidates.push(now + COMMUNITY_MACHINE_HEARTBEAT_MS)
  if (hint) candidates.push(Math.max(now, hint.deadlineAt))
  if (candidates.length === 0) {
    await context.ctx.storage.deleteAlarm()
    return
  }
  const want = Math.min(...candidates)
  const current = await context.ctx.storage.getAlarm()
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
  await context.ctx.storage.delete(HANDLE_KEY)
  if (options?.deleteIdentity !== false) {
    await context.ctx.storage.delete(IDENTITY_KEY)
    if (context.machineIdentityCache) context.machineIdentityCache.value = undefined
  }
  await clearAllPendingRestarts(context)
  if (options?.clearCaches) {
    context.quotaPersistenceCache?.clear()
    context.telemetryCache?.clear()
    if (context.machineRuntimeSync) {
      context.machineRuntimeSync.latestActivitySeqByBotId.clear()
      context.machineRuntimeSync.latestReadySocket = null
      context.machineRuntimeSync.pendingOnlinePresenceBroadcast = false
      context.machineRuntimeSync.pendingOwnedBotRuntimeSync = false
      context.machineRuntimeSync.pendingOfflineLastSeenAt = null
    }
  }
}

async function runMarkIdentityOffline(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
  cause: "close" | "expire",
  offlineSeq: number,
  excludeSockets?: WebSocket | ReadonlySet<WebSocket>,
): Promise<boolean> {
  const sync = context.machineRuntimeSync
  const hasReplacement = () =>
    hasLiveMachineSocket(context, identity.userId, identity.machineId, excludeSockets)
  const isSuperseded = () =>
    hasLiveMachineSocket(context, identity.userId, identity.machineId, excludeSockets, true)
    || Boolean(sync && offlineSeq > 0 && sync.latestReadySeq > offlineSeq)
  if (hasReplacement() || isSuperseded()) return true
  const db = createDb(context.env.DB)
  const result = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
    type: cause,
    epoch: identity,
  })
  let lastSeenAt: string
  if (result.type === "stale_epoch") {
    const pendingLastSeenAt = sync?.pendingOfflineLastSeenAt ?? null
    if (!pendingLastSeenAt) return false
    const activeCred = await queries.communityMachine.findCredentialByHash(
      db,
      identity.credentialHash,
    )
    if (
      !activeCred
      || activeCred.userId !== identity.userId
      || activeCred.machineId !== identity.machineId
    ) {
      if (sync) sync.pendingOfflineLastSeenAt = null
      return false
    }
    lastSeenAt = pendingLastSeenAt
  } else {
    lastSeenAt = result.machine.lastSeenAt ?? new Date().toISOString()
    if (sync) {
      sync.latestReadySocket = null
      sync.pendingOfflineLastSeenAt = lastSeenAt
      sync.pendingOnlinePresenceBroadcast = false
      sync.pendingOwnedBotRuntimeSync = false
    }
  }
  if (isSuperseded()) return true
  try {
    const clearedBots = await queries.communityMachine.clearBotActivityPresetsOnDisconnect(
      db,
      identity.machineId,
    )
    if (clearedBots.length > 0) {
      if (!isSuperseded()) {
        const clearedAtMs = Date.now()
        for (const { botUserId } of clearedBots) {
          context.telemetryCache?.updateBotProfileStatus(botUserId, null, null, clearedAtMs)
        }
        await broadcastBotStatusUpdates(
          context,
          clearedBots.map(({ botUserId }) => ({
            botUserId,
            status: { statusEmoji: null, statusText: null },
            ownerUserId: identity.userId,
          })),
        )
      } else {
        // D1 was already cleared before the replacement socket arrived; invalidate
        // telemetryCache so the reconnected daemon's resyncActivities() writes D1
        // and broadcasts live status instead of hitting a stale cached preset.
        for (const { botUserId } of clearedBots) {
          context.telemetryCache?.invalidateAgent(botUserId)
        }
        return true
      }
    }
  } catch (err) {
    context.log.warn("disconnect bot activity preset cleanup failed", {
      machineId: identity.machineId,
      err: String(err),
    })
  }
  if (isSuperseded()) return true
  await publishMachinePresence(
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
    if (sync) sync.pendingOfflineLastSeenAt = null
    if (!hasReplacement()) {
      clearPendingTunnels(context)
      await clearLocalMachineLifecycle(context, { clearCaches: true })
    }
  }
  return true
}

export async function markIdentityOffline(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
  cause: "close" | "expire",
  excludeSockets?: WebSocket | ReadonlySet<WebSocket>,
  options?: { readonly serializeOnFrameQueue?: boolean },
): Promise<boolean> {
  const sync = context.machineRuntimeSync
  if (hasLiveMachineSocket(context, identity.userId, identity.machineId, excludeSockets)) {
    return true
  }
  const offlineSeq = sync ? ++sync.ingressSeq : 0
  if (sync) {
    sync.latestOfflineSeq = offlineSeq
  }
  const run = () => runMarkIdentityOffline(context, identity, cause, offlineSeq, excludeSockets)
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
  if (context.machineRuntimeSync?.latestReadySocket === closingSocket) {
    context.machineRuntimeSync.latestReadySocket = null
  }
  context.log.debug("community machine websocket closed", { machineId: state.machineId, userId: state.userId })
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  if (!identity) {
    if (
      !hasLiveMachineSocket(context, state.userId, state.machineId, closingSocket) &&
      (await context.ctx.storage.get(HANDLE_KEY)) !== undefined
    ) {
      await clearLocalMachineLifecycle(context, { deleteIdentity: false })
    }
    await scheduleHeartbeatAlarm(context)
    return
  }
  if (hasLiveMachineSocket(context, state.userId, state.machineId, closingSocket)) return
  clearPendingTunnels(context)
  try {
    const flipped = await markIdentityOffline(context, identity, "close", closingSocket)
    if (!flipped) {
      // The guarded row belongs to a newer credential (or is already
      // offline), so this close is terminal for the old DO identity unless a
      // replacement socket connected while the D1 transition was in flight.
      if (!hasLiveMachineSocket(context, state.userId, state.machineId, closingSocket)) {
        await clearLocalMachineLifecycle(context)
      }
      return
    }
  } catch (err) {
    context.log.warn("session close transition failed", { err: String(err) })
    await context.ctx.storage.setAlarm(Date.now() + COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS)
  }
  await scheduleHeartbeatAlarm(context)
}

export async function handleMachineAlarm(context: WsDurableContext): Promise<void> {
  const now = Date.now()
  await sweepDiagnosticDeadlines(context, now)
  await pruneExpiredPendingRestarts(context, now)

  const liveMachines: Array<{
    ws: WebSocket
    userId: string
    machineId: string
    presenceRenewedAt?: number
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
      try { ws.close(1008, "Daemon upgrade required") } catch { }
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
      try { ws.close(1011, "Heartbeat lease expired") } catch { }
      continue
    }
    const nonce = state.pendingHeartbeatNonce ?? crypto.randomUUID()
    ws.serializeAttachment({ ...state, pendingHeartbeatNonce: nonce })
    try { ws.send(JSON.stringify({ type: "machine:heartbeat", nonce })) } catch { }
    liveMachines.push({
      ws,
      userId: state.userId,
      machineId: state.machineId,
      presenceRenewedAt: state.presenceRenewedAt,
    })
  }

  if (liveMachines.length > 0) {
    const db = createDb(context.env.DB)
    const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
    let currentLeaseCount = 0
    let heartbeatUnavailable = false
    for (const machine of liveMachines) {
      if (identity && identity.userId === machine.userId && identity.machineId === machine.machineId) {
        try {
          const heartbeat = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
            type: "renew",
            epoch: identity,
          })
          if (heartbeat.type === "stale_epoch") {
            expiredMachineSocket = true
            for (const ws of authenticatedMachineSockets(context)) {
              const state = ws.deserializeAttachment() as CommunityMachineConnectionState
              if (state.userId === machine.userId && state.machineId === machine.machineId) {
                expiredSockets.add(ws)
                try { ws.close(1008, "Credential no longer current") } catch { }
              }
            }
            if (!hasLiveMachineSocket(context, machine.userId, machine.machineId, expiredSockets)) {
              clearPendingTunnels(context)
            }
            continue
          }
          currentLeaseCount++
          const stampPresenceRenewedAt = () => {
            const latest = machine.ws.deserializeAttachment() as ConnectionState
            if (
              latest?.type === "community-machine" &&
              latest.authenticated &&
              latest.userId === machine.userId &&
              latest.machineId === machine.machineId
            ) {
              machine.ws.serializeAttachment({
                ...latest,
                presenceRenewedAt: now,
              } satisfies CommunityMachineConnectionState)
            }
          }
          const stillLive = () =>
            hasLiveMachineSocket(context, identity.userId, identity.machineId, undefined, true)
          const lastSeenAt = heartbeat.machine.lastSeenAt ?? new Date().toISOString()
          const onlineBroadcastNeeded =
            heartbeat.priorStatus === "offline"
            || Boolean(context.machineRuntimeSync?.pendingOnlinePresenceBroadcast)
          const published = await flushPendingMachineOnlineSync(
            context,
            identity.userId,
            identity.machineId,
            lastSeenAt,
            stillLive,
            heartbeat.priorStatus === "offline",
          )
          if (published) {
            stampPresenceRenewedAt()
          } else if (
            !onlineBroadcastNeeded
            && (
              machine.presenceRenewedAt === undefined
              || now - machine.presenceRenewedAt >= BOT_PRESENCE_RENEW_INTERVAL_MS
            )
          ) {
            const renewed = await renewMachineBotsPresence(context, identity.machineId)
            if (renewed) stampPresenceRenewedAt()
          }
        } catch (err) {
          heartbeatUnavailable = true
          context.log.warn("current-epoch heartbeat failed", { err: String(err) })
        }
      }
    }
    if (currentLeaseCount > 0 || heartbeatUnavailable) {
      await scheduleHeartbeatAlarm(context)
      if (earliestReadyDeadline !== null) {
        await ensureAlarmAtMost(context, earliestReadyDeadline)
      }
      return
    }
  }

  if (earliestReadyDeadline !== null) {
    await scheduleHeartbeatAlarm(context)
    await ensureAlarmAtMost(context, earliestReadyDeadline)
    return
  }

  const stored = await context.ctx.storage.get<CommunityMachineHandle>(HANDLE_KEY)
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  if (expiredMachineSocket && identity) {
    try {
      const flipped = await markIdentityOffline(context, identity, "expire", expiredSockets)
      if (!flipped && !hasLiveMachineSocket(context, identity.userId, identity.machineId, expiredSockets)) {
        // A guarded no-op means this credential no longer owns the D1 row
        // (or another actor already won the offline transition). Forget only
        // this DO's stale lifecycle state; do not broadcast over the current
        // credential's presence.
        await clearLocalMachineLifecycle(context)
      }
    } catch (err) {
      context.log.warn("session expiry transition failed", { err: String(err) })
      if (!hasLiveMachineSocket(context, identity.userId, identity.machineId, expiredSockets)) {
        clearPendingTunnels(context)
      }
      await context.ctx.storage.setAlarm(now + COMMUNITY_MACHINE_HEARTBEAT_MS)
      return
    }
    await scheduleHeartbeatAlarm(context)
    return
  }
  const handle = stored ?? (identity ? { userId: identity.userId, machineId: identity.machineId } : undefined)
  if (!handle) {
    await scheduleHeartbeatAlarm(context)
    return
  }

  const db = createDb(context.env.DB)
  let machine: Awaited<ReturnType<typeof queries.communityMachine.getMachineByIdForUser>>
  try {
    machine = await queries.communityMachine.getMachineByIdForUser(db, handle.userId, handle.machineId)
  } catch (err) {
    context.log.warn("stale session lookup failed", { err: String(err) })
    await context.ctx.storage.setAlarm(now + COMMUNITY_MACHINE_HEARTBEAT_MS)
    return
  }
  if (!machine) {
    if (!hasLiveMachineSocket(context, handle.userId, handle.machineId)) {
      await clearLocalMachineLifecycle(context)
    }
    await scheduleHeartbeatAlarm(context)
    return
  }
  const lastSeen = machine.lastSeenAt ? Date.parse(machine.lastSeenAt) : 0
  const elapsed = now - lastSeen
  if (elapsed >= COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS) {
    if (identity) {
      let flipped: boolean
      try {
        flipped = await markIdentityOffline(context, identity, "expire")
      } catch (err) {
        context.log.warn("stale session expiry transition failed", { err: String(err) })
        await context.ctx.storage.setAlarm(now + COMMUNITY_MACHINE_HEARTBEAT_MS)
        return
      }
      // This is the legacy no-socket stale-row cleanup path. Once its D1
      // observation is stale, drop the local lifecycle record even when the
      // guarded flip was already won elsewhere. A thrown update is transient
      // and retains the identity for the retry path above.
      if (!flipped && !hasLiveMachineSocket(context, identity.userId, identity.machineId)) {
        await clearLocalMachineLifecycle(context)
      }
    } else {
      await publishMachinePresence(context, handle.userId, {
        type: WS_EVENTS.MACHINE_STATUS,
        machineId: handle.machineId,
        status: "offline",
        lastSeenAt: machine.lastSeenAt ?? new Date().toISOString(),
      }).catch(() => { })
      if (!hasLiveMachineSocket(context, handle.userId, handle.machineId)) {
        await clearLocalMachineLifecycle(context, { deleteIdentity: false })
      }
    }
    await scheduleHeartbeatAlarm(context)
    return
  }
  await context.ctx.storage.setAlarm(now + (COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS - elapsed))
}
