import {
  filterBotsAtLifecycleSeq,
  flushPendingClearedStatuses,
  flushPendingMachineOnlineSync,
  publishMachinePresence,
} from "./machine-presence"
import {
  EMAIL_CONNECTOR_CAPABILITY,
  EMAIL_OAUTH_CAPABILITY,
  IM_CONNECTOR_CAPABILITY,
  LOCAL_TRIGGERS_CAPABILITY,
  MACHINE_ACCOUNTS_CAPABILITY,
  MACHINE_ACCOUNTS_REACTIVE_CAPABILITY,
  PII_CAPABILITY,
  REMOTE_COMPUTER_CAPABILITY,
} from "@alook/shared"
import {
  extractMachineOwnerSecurity,
  OWNER_BOT_CERT_CAPABILITY,
  OWNER_MSG_SIG_CAPABILITY,
  OWNER_SIG_ENFORCED_CAPABILITY,
  OWNER_SIG_VERIFY_CAPABILITY,
} from "@alook/shared/owner-auth"
import {
  COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS,
  CONTROL_HEARTBEAT_CAPABILITY,
  MACHINE_STOP_CAPABILITY,
  MACHINE_REFRESH_CAPABILITY,
  RUNTIME_MODEL_DISCOVERY_CAPABILITY,
  RUNTIME_UPDATE_CAPABILITY,
  HostReadyMessageSchema,
  providerQuotaCapability,
  ProviderQuotaSnapshotListSchema,
  dayKeyInTimeZone,
  WS_EVENTS,
} from "@alook/shared"
import { createDb, isTransientD1Error, queries, withD1Retry } from "@alook/shared/db"
import { normalizeAnalyticsPlatform } from "@alook/shared/analytics"
import type { CommunityMachineRuntime, CommunityMachineSummary } from "@alook/shared"
import {
  clearPendingStaleClearState,
  HANDLE_KEY,
  hydrateMachinePendingSync,
  IDENTITY_KEY,
  isWebSocketOpen,
  persistMachinePendingSync,
  resolvePendingStaleClearMode,
  RUNTIME_ERROR_KEY,
  safeCloseWebSocket,
  safeSendWebSocket,
  setPendingStaleClearOverride,
  upgradePendingStaleClearAll,
  upgradePendingStaleClearForBot,
  type PendingStaleClearMode,
} from "./internal"
import type {
  CommunityMachineConnectionState,
  CommunityMachineHandle,
  CommunityMachineIdentity,
  ConnectionState,
  WsDurableContext,
} from "./internal"
import {
  hasLiveMachineSocket,
  markIdentityOffline,
  scheduleHeartbeatAlarm,
} from "./machine-lifecycle"
import { clearPendingTunnels } from "./machine-control"
import { getWakeTypingSeq, reconcileWakeTypingFromReady } from "./machine-wake-typing"
import { notifyUserOwnedBotRuntime } from "./owned-bot-runtime"
import { prepareQuotaReplace } from "./provider-telemetry-persistence"
import { notifyMachineQuotaUpdated } from "./machine-telemetry"
import { hydrateTelemetryDedupe, persistTelemetryDedupe } from "./telemetry-cache"

function canonicalRuntimes(list: CommunityMachineRuntime[]): string {
  const sorted = [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return JSON.stringify(
    sorted.map((runtime) => ({
      id: runtime.id,
      ...(runtime.version !== undefined ? { version: runtime.version } : {}),
      status: runtime.status ?? "healthy",
      ...(runtime.lastError !== undefined ? { lastError: runtime.lastError } : {}),
      ...(runtime.reasoning !== undefined ? { reasoning: runtime.reasoning } : {}),
      ...(runtime.installMethod !== undefined ? { installMethod: runtime.installMethod } : {}),
      ...(runtime.updateCapability !== undefined ? { updateCapability: runtime.updateCapability } : {}),
    }))
  )
}

async function isReadyEpochStillLive(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (!hasLiveMachineSocket(context, identity.userId, identity.machineId)) return false
  const currentIdentity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  return (
    currentIdentity !== undefined &&
    currentIdentity.userId === identity.userId &&
    currentIdentity.machineId === identity.machineId &&
    currentIdentity.credentialHash === identity.credentialHash
  )
}

async function recoverClosedReady(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
  startForceCloseGen: number,
): Promise<void> {
  const sync = context.machineRuntimeSync
  const isForceClosed = () => Boolean(sync && sync.forceCloseGen !== startForceCloseGen)
  const currentIdentity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  if (isForceClosed()) return
  if (
    currentIdentity &&
    (currentIdentity.userId !== identity.userId ||
      currentIdentity.machineId !== identity.machineId ||
      currentIdentity.credentialHash !== identity.credentialHash)
  ) {
    return
  }
  try {
    await markIdentityOffline(context, identity, "close", undefined, {
      serializeOnFrameQueue: false,
      startForceCloseGen,
      clearLocalOnStaleFlip: true,
    })
    if (!isForceClosed()) await scheduleHeartbeatAlarm(context)
  } catch (err) {
    context.log.warn("session close recovery after ready failed", {
      machineId: identity.machineId,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    if (isForceClosed()) return
    if (!hasLiveMachineSocket(context, identity.userId, identity.machineId)) {
      await context.ctx.storage.put(IDENTITY_KEY, identity)
      if (isForceClosed()) {
        await context.ctx.storage.delete(IDENTITY_KEY)
        return
      }
      if (context.machineIdentityCache) context.machineIdentityCache.value = identity
      await context.ctx.storage.setAlarm(Date.now() + COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS)
    }
    if (!isForceClosed()) await scheduleHeartbeatAlarm(context)
  }
}

async function summaryWithOverlay(
  context: WsDurableContext,
  row: Parameters<typeof queries.communityMachine.toSummary>[0],
): Promise<CommunityMachineSummary> {
  // The runtime error is transient DO-local state, not a D1 field. Overlay it
  // only at summary construction so persistence stays authoritative.
  const base = queries.communityMachine.toSummary(row)
  const overlay = await context.ctx.storage.get<{
    requested: string
    available: string[]
    at: string
  }>(RUNTIME_ERROR_KEY)
  return overlay ? { ...base, lastRuntimeError: overlay } : base
}

/**
 * Only strict flat ready frames reach persistence. A missing machine row
 * stops before reconciliation, handle refresh, notification, or alarm work.
 * Write failures are classified and logged; an initial ready that exhausts
 * transient D1 retries closes with 1011 so the daemon reconnects and replays
 * ready instead of stranding the machine offline.
 */
const HostReadyBaseSchema = HostReadyMessageSchema.omit({ providerQuotas: true }).loose()
const MACHINE_READY_D1_RETRY_OPTS = {
  route: "ws-do:machine-ready",
  attempts: 5,
  baseDelayMs: 200,
} as const

export async function handleReadyFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  ws: WebSocket,
  readySeq = 0,
  readyWakeSeq = getWakeTypingSeq(context.ctx),
): Promise<boolean> {
  const readyParse = HostReadyBaseSchema.safeParse(parsed)
  if (!readyParse.success) return false
  const sync = context.machineRuntimeSync
  const startForceCloseGen = sync?.forceCloseGen ?? 0
  const isForceClosed = (): boolean => Boolean(sync && sync.forceCloseGen !== startForceCloseGen)
  try {
    await hydrateMachinePendingSync(context)
  } catch (err) {
    context.log.warn("machine_ready_pending_sync_hydrate_failed", {
      machineId: identity.machineId,
      err: String(err),
    })
  }
  if (isForceClosed()) return true
  const isSocketLive = (socket: WebSocket): boolean => {
    if (!isWebSocketOpen(socket)) return false
    const current = socket.deserializeAttachment() as ConnectionState
    return current?.type === "community-machine" && current.authenticated
  }
  const isThisSocketLive = (): boolean => isSocketLive(ws)
  if (!isThisSocketLive()) {
    try {
      if (
        sync
        && readySeq > 0
        && sync.latestReadySeq === readySeq
        && (
          sync.pendingOnlinePresenceBroadcast
          || sync.pendingOwnedBotRuntimeSync
          || sync.pendingClearedStatusBotIds.size > 0
          || sync.pendingStatusUpdates.size > 0
        )
        && await isReadyEpochStillLive(context, identity)
      ) {
        const stillLive = () =>
          !isForceClosed() && hasLiveMachineSocket(context, identity.userId, identity.machineId, undefined, true)
        await flushPendingMachineOnlineSync(
          context,
          identity.userId,
          identity.machineId,
          new Date().toISOString(),
          stillLive,
        )
      }
    } catch (err) {
      context.log.warn("machine_ready_closed_handoff_flush_failed", {
        machineId: identity.machineId,
        err: String(err),
      })
    }
    return true
  }
  const ready = readyParse.data
  const raw = parsed as Record<string, unknown>
  const rawProviderQuotas = Array.isArray(raw.providerQuotas)
    ? raw.providerQuotas.filter((item) => {
        const backendId = item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>).agentBackendId
          : undefined
        return typeof backendId !== "string" || providerQuotaCapability(backendId) !== "unsupported"
      })
    : raw.providerQuotas
  const quotaParse = ProviderQuotaSnapshotListSchema.safeParse(rawProviderQuotas)
  const providerQuotas = quotaParse.success ? quotaParse.data : []
  const controlHeartbeat = ready.capabilities.includes(CONTROL_HEARTBEAT_CAPABILITY)
  const state = ws.deserializeAttachment() as ConnectionState
  const isSteadyStateReady = state?.type === "community-machine" && state.controlHeartbeat === true
  const patchAttachment = (patch: Partial<CommunityMachineConnectionState>): void => {
    if (!isWebSocketOpen(ws)) return
    const current = ws.deserializeAttachment() as ConnectionState
    if (
      current?.type !== "community-machine"
      || !current.authenticated
      || current.userId !== identity.userId
      || current.machineId !== identity.machineId
    ) {
      return
    }
    ws.serializeAttachment({ ...current, ...patch })
  }
  const ownerSig = ready.capabilities.includes(OWNER_SIG_VERIFY_CAPABILITY)
  const ownerSigEnforced = ready.capabilities.includes(OWNER_SIG_ENFORCED_CAPABILITY)
  const ownerMsgSig = ready.capabilities.includes(OWNER_MSG_SIG_CAPABILITY)
  const ownerBotCert = ready.capabilities.includes(OWNER_BOT_CERT_CAPABILITY)
  const writeSocketAttachment = (heartbeatEnabled: boolean, lastSeenAt?: string | null): void => {
    const parsedLastSeenMs = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN
    const leaseRenewedAt = Number.isFinite(parsedLastSeenMs) ? parsedLastSeenMs : Date.now()
    patchAttachment({
      controlHeartbeat: heartbeatEnabled,
      pii: ready.capabilities.includes(PII_CAPABILITY),
      localTriggers: ready.capabilities.includes(LOCAL_TRIGGERS_CAPABILITY),
      accounts: ready.capabilities.includes(MACHINE_ACCOUNTS_CAPABILITY),
      accountsReactive: ready.capabilities.includes(MACHINE_ACCOUNTS_REACTIVE_CAPABILITY),
      imConnector: ready.capabilities.includes(IM_CONNECTOR_CAPABILITY),
      emailConnector: ready.capabilities.includes(EMAIL_CONNECTOR_CAPABILITY),
      emailOAuth: ready.capabilities.includes(EMAIL_OAUTH_CAPABILITY),
      modelDiscovery: ready.capabilities.includes(RUNTIME_MODEL_DISCOVERY_CAPABILITY),
      runtimeUpdate: ready.capabilities.includes(RUNTIME_UPDATE_CAPABILITY),
      machineStop: ready.capabilities.includes(MACHINE_STOP_CAPABILITY),
      machineRefresh: ready.capabilities.includes(MACHINE_REFRESH_CAPABILITY),
      remoteComputer: ready.capabilities.includes(REMOTE_COMPUTER_CAPABILITY),
      ownerSig,
      ownerSigEnforced,
      ownerMsgSig,
      ownerBotCert,
      ...(heartbeatEnabled
        ? { lastHeartbeatAckAt: Date.now(), lastLeaseRenewedAt: leaseRenewedAt }
        : {}),
      pendingHeartbeatNonce: undefined,
      platform: normalizeAnalyticsPlatform(ready.platform),
      ...(ready.daemonVersion ? { daemonVersion: ready.daemonVersion } : {}),
    })
  }
  if (!controlHeartbeat) {
    writeSocketAttachment(false)
    safeSendWebSocket(ws, JSON.stringify({
      type: "error",
      code: "UPGRADE_REQUIRED",
      reason: "daemon does not support the required heartbeat lease",
    }))
    safeCloseWebSocket(ws, 1008, "Daemon upgrade required")
    return true
  }
  const isOfflineSuperseded = (): boolean =>
    Boolean(sync && readySeq > 0 && sync.latestOfflineSeq > readySeq && !isThisSocketLive())
  const hasSameSocketNewerReady = (): boolean =>
    Boolean(sync && readySeq > 0 && sync.latestReadySeq > readySeq && sync.latestReadySocket === ws)
  const hasLiveNewerReady = (): boolean => {
    if (!sync || readySeq <= 0 || sync.latestReadySeq <= readySeq) return false
    const latest = sync.latestReadySocket
    if (!latest || !isSocketLive(latest)) return false
    return latest === ws || context.ctx.getWebSockets().includes(latest)
  }
  const isSupersededBeforeD1 = (): boolean =>
    isForceClosed()
    || isOfflineSuperseded()
    || !isThisSocketLive()
    || hasSameSocketNewerReady()
    || (hasLiveNewerReady() && !context.ctx.getWebSockets().includes(ws))
  const isSuperseded = (): boolean => isForceClosed() || isOfflineSuperseded() || hasLiveNewerReady()
  const abortIfOfflineSuperseded = async (): Promise<boolean> => {
    if (isForceClosed()) return true
    if (!isOfflineSuperseded()) return false
    const stillLive = await isReadyEpochStillLive(context, identity)
    if (isForceClosed()) return true
    if (!stillLive) {
      await recoverClosedReady(context, identity, startForceCloseGen)
    } else {
      await scheduleHeartbeatAlarm(context)
    }
    return true
  }
  if (isSupersededBeforeD1()) return true
  try {
    const hostname = ready.hostname ?? ""
    const platform = ready.platform ?? ""
    const arch = ready.arch ?? ""
    const daemonVersion = ready.daemonVersion ?? ""
    const osRelease = ready.osRelease ?? ""
    let timeZone: string | undefined
    if (ready.timeZone) {
      try {
        dayKeyInTimeZone(new Date(), ready.timeZone)
        timeZone = ready.timeZone
      } catch { }
    }
    const availableRuntimes: CommunityMachineRuntime[] = ready.runtimeReport
    const deviceFingerprint = ready.deviceFingerprint

    const hasOwnerSecurity = ownerSig || ownerSigEnforced || ownerMsgSig || ownerBotCert
      || Boolean(ready.pinnedRootKeyId || ready.machineBotKeyId || ready.machineBotPubKey)
    const metadataPatch: Record<string, unknown> = {}
    if (hasOwnerSecurity) {
      metadataPatch.ownerSecurity = {
        ownerSig,
        ownerSigEnforced,
        ownerMsgSig,
        ...(ownerBotCert ? { ownerBotCert: true } : {}),
        ...(ready.pinnedRootKeyId ? { pinnedRootKeyId: ready.pinnedRootKeyId } : {}),
        ...(ready.machineBotKeyId ? { machineBotKeyId: ready.machineBotKeyId } : {}),
        ...(ready.machineBotPubKey ? { machineBotPubKey: ready.machineBotPubKey } : {}),
        ...(ready.machineBotCertExpiresAt !== undefined
          ? { machineBotCertExpiresAt: ready.machineBotCertExpiresAt }
          : {}),
      }
    }
    if (ready.e2eePubKey) metadataPatch.e2eePubKey = ready.e2eePubKey
    if (ready.hostFingerprint) metadataPatch.hostFingerprint = ready.hostFingerprint
    const serializedMetadata =
      Object.keys(metadataPatch).length > 0 ? JSON.stringify(metadataPatch) : undefined

    const db = createDb(context.env.DB)
    const result = await withD1Retry(
      async () => {
        if (isSupersededBeforeD1()) return { type: "superseded" as const }
        return queries.communityMachineSession.transitionMachineSessionEpoch(db, {
          type: "ready",
          epoch: identity,
          metadata: {
            hostname,
            platform,
            arch,
            daemonVersion,
            osRelease,
            timeZone,
            ...(deviceFingerprint ? { deviceFingerprint } : {}),
            ...(serializedMetadata ? { metadata: serializedMetadata } : {}),
            availableRuntimes,
          },
        })
      },
      MACHINE_READY_D1_RETRY_OPTS,
    )
    if (result.type === "superseded") {
      await abortIfOfflineSuperseded()
      return true
    }
    if (result.type === "stale_epoch") {
      context.log.warn("community machine epoch rejected on ready", { machineId: identity.machineId })
      safeSendWebSocket(ws, JSON.stringify({ type: "error", code: "AUTH_REJECTED" }))
      safeCloseWebSocket(ws, 1008, "Credential no longer current")
      if (!hasLiveMachineSocket(context, identity.userId, identity.machineId, ws)) {
        clearPendingTunnels(context)
      }
      return true
    }
    if (isForceClosed()) return true
    if (sync) {
      const hadPendingOffline = sync.pendingOfflineLastSeenAt !== null || sync.offlineRetryCount > 0
      sync.pendingOfflineLastSeenAt = null
      sync.offlineRetryCount = 0
      if (result.priorStatus !== "online") {
        sync.pendingOnlinePresenceBroadcast = true
        sync.pendingOwnedBotRuntimeSync = true
      }
      if (result.priorStatus !== "online" || hadPendingOffline) {
        await persistMachinePendingSync(context)
      }
    }
    if (isThisSocketLive() && !isForceClosed()) {
      writeSocketAttachment(true, result.machine.lastSeenAt)
    }
    if (isSuperseded()) {
      if (!(await abortIfOfflineSuperseded())) {
        const stillLive = await isReadyEpochStillLive(context, identity)
        if (!stillLive && !isForceClosed()) {
          await recoverClosedReady(context, identity, startForceCloseGen)
        }
      }
      return true
    }
    if (!(await isReadyEpochStillLive(context, identity))) {
      if (!isForceClosed()) await recoverClosedReady(context, identity, startForceCloseGen)
      return true
    }
    const { machine, priorAvailableRuntimes, priorDaemonVersion, priorMetadata, priorStatus } = result
    if (timeZone) {
      context.telemetryCache?.updateMachineTimeZone(identity.machineId, timeZone)
    }
    const acceptedQuotas = providerQuotas.filter((snapshot) =>
      ready.runtimeReport.some((runtime) => runtime.id === snapshot.agentBackendId)
    )
    if (acceptedQuotas.length > 0) {
      const now = new Date()
      const nowIso = now.toISOString()
      const quotaTimeZone = timeZone ?? machine.timeZone
      let quotaDay = nowIso.slice(0, 10)
      if (quotaTimeZone) {
        try {
          quotaDay = dayKeyInTimeZone(now, quotaTimeZone)
        } catch { }
      }
      try {
        await hydrateTelemetryDedupe(context)
        if (isForceClosed()) return true
        const nowMs = now.getTime()
        const quotasChanged = acceptedQuotas.filter(
          (snapshot) => !context.quotaPersistenceCache?.shouldSkip(identity.machineId, snapshot, quotaDay, nowMs),
        )
        if (quotasChanged.length > 0) {
          await context.env.DB.batch(
            quotasChanged.map((snapshot) =>
              prepareQuotaReplace(context.env.DB, identity, snapshot, nowIso, quotaDay),
            ),
          )
          if (isForceClosed()) return true
          for (const snapshot of quotasChanged) {
            context.quotaPersistenceCache?.record(identity.machineId, snapshot, quotaDay, nowMs)
          }
          await persistTelemetryDedupe(context, startForceCloseGen)
          await Promise.all(
            quotasChanged.map((snapshot) => notifyMachineQuotaUpdated(context, identity, nowIso, snapshot)),
          )
        }
      } catch (err) {
        // Quota is an optional sibling of the existing ready lifecycle. A
        // telemetry-only persistence failure must not strand reconciliation,
        // heartbeat scheduling, or machine status after ready already won its
        // authenticated session transition.
        context.log.warn("provider_quota_dropped", {
          frame_type: "ready",
          machineId: identity.machineId,
          err: err instanceof Error ? err : new Error(String(err)),
        })
      }
    }

    if (await abortIfOfflineSuperseded()) return true
    const supersededByNewerReady = hasLiveNewerReady()
    const supersededActivityBotIds = new Set<string>()
    if (sync && readySeq > 0) {
      for (const [botId, seq] of sync.latestActivitySeqByBotId) {
        if (seq > readySeq) supersededActivityBotIds.add(botId)
      }
    }

    // Reconciliation is the coarse safety net for an activity frame lost
    // during disconnect. It clears only stale system-owned activity pills;
    // owner-authored custom statuses remain untouched in the query layer.
    if (!supersededByNewerReady) {
      await reconcileWakeTypingFromReady(context, {
        runningAgents: ready.runningAgents,
        runningMainAgents: ready.runningMainAgents,
        supersededBotIds: supersededActivityBotIds,
        maxWakeSeq: readyWakeSeq,
      })
      if (isForceClosed()) return true
      const reconcileRunningAgents = supersededActivityBotIds.size > 0
        ? [...new Set([...ready.runningAgents, ...supersededActivityBotIds])]
        : ready.runningAgents
      const reconcileLifecycleSeq = context.telemetryCache?.getLifecycleSeq()
      const activityChanges = await queries.communityMachine.reconcileBotActivityFromRunningAgents(
        db,
        machine.id,
        reconcileRunningAgents,
      )
      if (isForceClosed()) return true
      const liveActivityChanges = reconcileLifecycleSeq === undefined
        ? activityChanges
        : activityChanges.filter(
            ({ botUserId }) =>
              (context.telemetryCache?.getAgentLifecycleGeneration(botUserId) ?? 0)
              <= reconcileLifecycleSeq,
          )
      await flushPendingClearedStatuses(context, identity.userId, {
        shouldContinue: () => !isForceClosed(),
        dropBotIds: new Set(ready.runningAgents),
        deferBotIds: supersededActivityBotIds,
        extraUpdates: liveActivityChanges,
      })
    }

    const summary = await summaryWithOverlay(context, machine)

    const botsLifecycleSeq = context.telemetryCache?.getLifecycleSeq()

    let boundBots: ReadonlyArray<{ id: string }> | undefined
    try {
      boundBots = await withD1Retry(
        () => queries.communityBot.listBotsForMachine(db, machine.id),
        { route: "ws-do:machine-ready-bound-bots" },
      )
    } catch (err) {
      context.log.warn("machine_ready_bound_bots_lookup_failed", {
        machineId: machine.id,
        err: String(err),
      })
    }

    if (isForceClosed()) return true
    if (!(await isReadyEpochStillLive(context, identity))) {
      if (!isForceClosed()) await recoverClosedReady(context, identity, startForceCloseGen)
      return true
    }
    if (await abortIfOfflineSuperseded()) return true

    await context.ctx.storage.put<CommunityMachineHandle>(HANDLE_KEY, {
      userId: identity.userId,
      machineId: machine.id,
    })
    if (isForceClosed()) {
      await context.ctx.storage.delete(HANDLE_KEY)
      return true
    }
    if (await abortIfOfflineSuperseded()) return true

    let ownedRuntimeSynced = false
    const stillSupersededByNewerReady = hasLiveNewerReady()
    if (!stillSupersededByNewerReady) {
      context.telemetryCache?.clearBotRuntimeForMachine(machine.id)
      const activeBotIds: string[] = []
      const staleBotIds: string[] = []
      if (boundBots !== undefined) {
        const liveBoundBots = filterBotsAtLifecycleSeq(context, boundBots, botsLifecycleSeq)
        const runningAgentSet = new Set(ready.runningAgents)
        const runningMainAgentSet = ready.runningMainAgents !== undefined
          ? new Set(ready.runningMainAgents)
          : null
        ownedRuntimeSynced = await notifyUserOwnedBotRuntime(context, identity.userId, {
          op: "replace_machine",
          machineId: machine.id,
          bots: liveBoundBots.map((bot) => {
            const latestActivitySeq = sync?.latestActivitySeqByBotId.get(bot.id) ?? 0
            const hasNewerActivity = readySeq > 0 && latestActivitySeq > readySeq
            const isRunningAny = runningAgentSet.has(bot.id)
            if (isRunningAny || hasNewerActivity) activeBotIds.push(bot.id)
            else staleBotIds.push(bot.id)
            const isWorking = runningMainAgentSet !== null
              ? runningMainAgentSet.has(bot.id)
              : isRunningAny
            const preserveActive = (priorStatus === "online" && isRunningAny) || hasNewerActivity
            const pendingClearMode = resolvePendingStaleClearMode(sync, bot.id)
            const preserveIdleSteady =
              priorStatus === "online"
              && isSteadyStateReady
              && pendingClearMode !== "full"
            return {
              botId: bot.id,
              online: true,
              state: isWorking ? "working" : "idle",
              preserveExistingClones: preserveActive
                ? true
                : preserveIdleSteady
                  ? "idle_only"
                  : false,
              preserveExistingContextUsage: preserveActive || preserveIdleSteady,
              preserveOnlineState: runningMainAgentSet !== null
                ? hasNewerActivity
                : isWorking || hasNewerActivity,
            }
          }),
        })
        if (!ownedRuntimeSynced) {
          context.log.warn("machine_ready_owned_bot_runtime_failed", {
            machineId: machine.id,
            userId: identity.userId,
          })
        }
      }
      if (sync && !isForceClosed()) {
        sync.pendingOwnedBotRuntimeSync = !ownedRuntimeSynced
        if (ownedRuntimeSynced) {
          clearPendingStaleClearState(sync)
        } else {
          sync.pendingSyncMutationGen += 1
          const clearMode: PendingStaleClearMode =
            !isSteadyStateReady || priorStatus !== "online" ? "full" : "idle_only"
          if (boundBots !== undefined) {
            const boundIdSet = new Set(boundBots.map((b) => b.id))
            for (const botId of [...sync.pendingStaleClearByBotId.keys()]) {
              if (!boundIdSet.has(botId)) sync.pendingStaleClearByBotId.delete(botId)
            }
            for (const botId of activeBotIds) setPendingStaleClearOverride(sync, botId, null)
            for (const botId of staleBotIds) upgradePendingStaleClearForBot(sync, botId, clearMode)
          } else {
            const activeSet = new Set(ready.runningAgents)
            for (const [botId, seq] of sync.latestActivitySeqByBotId) {
              if (readySeq > 0 && seq > readySeq) activeSet.add(botId)
            }
            upgradePendingStaleClearAll(sync, clearMode, activeSet)
          }
        }
        await persistMachinePendingSync(context)
      }
    }

    if (await abortIfOfflineSuperseded()) return true

    const priorCanonical = canonicalRuntimes(priorAvailableRuntimes ?? [])
    const nextCanonical = canonicalRuntimes(availableRuntimes)
    const priorOwnerSec = extractMachineOwnerSecurity(priorMetadata)
    const nextOwnerSec = summary.ownerSecurity ?? extractMachineOwnerSecurity(machine.metadata)
    const ownerSecurityChanged =
      priorOwnerSec?.pinnedRootKeyId !== nextOwnerSec?.pinnedRootKeyId
      || priorOwnerSec?.ownerSigEnforced !== nextOwnerSec?.ownerSigEnforced
      || priorOwnerSec?.ownerBotCert !== nextOwnerSec?.ownerBotCert
      || priorOwnerSec?.machineBotCertExpiresAt !== nextOwnerSec?.machineBotCertExpiresAt
      || priorOwnerSec?.machineBotKeyId !== nextOwnerSec?.machineBotKeyId
    const becameOnline = priorStatus !== "online" || Boolean(sync?.pendingOnlinePresenceBroadcast)
    const shouldBroadcastPresence =
      becameOnline || priorCanonical !== nextCanonical || priorDaemonVersion !== daemonVersion || ownerSecurityChanged
    // Runtime status/lastError drift is machine metadata drift and must reach
    // open clients even when the runtime set and versions are unchanged.
    if (shouldBroadcastPresence) {
      const liveBoundBots = boundBots !== undefined
        ? filterBotsAtLifecycleSeq(context, boundBots, botsLifecycleSeq)
        : undefined
      const { ownerSecurity: _wsOmittedOwnerSecurity, ...wsSummary } = summary
      const published = await publishMachinePresence(
        context,
        identity.userId,
        {
          type: WS_EVENTS.MACHINE_UPDATED,
          machine: wsSummary,
        },
        becameOnline,
        liveBoundBots,
        () => !isForceClosed(),
      )
      if (published && !isForceClosed() && sync?.pendingOnlinePresenceBroadcast) {
        sync.pendingOnlinePresenceBroadcast = false
        await persistMachinePendingSync(context)
      }
      if (published && becameOnline && ownedRuntimeSynced) {
        patchAttachment({ presenceRenewedAt: Date.now() })
      }
    }

    if (!isForceClosed()) await scheduleHeartbeatAlarm(context)
  } catch (err) {
    context.log.warn("ws_frame_dropped", {
      category: "ws_frame_dropped",
      frame_type: "ready",
      phase: "write",
      machineId: identity.machineId,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    if (!isSteadyStateReady && !isSuperseded() && isTransientD1Error(err)) {
      safeCloseWebSocket(ws, 1011, "Temporary persistence error")
    }
  }
  return true
}

/**
 * Wakes and force-close optimistically clear the transient runtime error. A
 * stored overlay is deleted before the fresh summary is fanned out; missing
 * identity or a missing row leaves the operation a safe no-op.
 */
interface RuntimeErrorOverlayCacheEntry {
  state: "absent" | "present"
  generation: number
}

const runtimeErrorOverlayPresence = new WeakMap<DurableObjectState, RuntimeErrorOverlayCacheEntry>()

export function markRuntimeErrorOverlayPresence(
  ctx: DurableObjectState,
  state: "absent" | "present",
): void {
  const prev = runtimeErrorOverlayPresence.get(ctx)
  const generation = (prev?.generation ?? 0) + (state === "present" ? 1 : 0)
  runtimeErrorOverlayPresence.set(ctx, { state, generation })
}

export async function clearRuntimeErrorOverlay(context: WsDurableContext): Promise<void> {
  const entryBefore = runtimeErrorOverlayPresence.get(context.ctx)
  if (entryBefore?.state === "absent") return
  const genBefore = entryBefore?.generation ?? 0
  const overlay = await context.ctx.storage.get(RUNTIME_ERROR_KEY)
  if (overlay === undefined) {
    if ((runtimeErrorOverlayPresence.get(context.ctx)?.generation ?? 0) === genBefore) {
      runtimeErrorOverlayPresence.set(context.ctx, { state: "absent", generation: genBefore })
    }
    return
  }
  await context.ctx.storage.delete(RUNTIME_ERROR_KEY)
  if ((runtimeErrorOverlayPresence.get(context.ctx)?.generation ?? 0) === genBefore) {
    runtimeErrorOverlayPresence.set(context.ctx, { state: "absent", generation: genBefore })
  }
  const identity = await context.ctx.storage.get<CommunityMachineIdentity>(IDENTITY_KEY)
  if (!identity) return
  await fanOutMachineUpdated(context, identity.userId, identity.machineId).catch(() => { })
}

export async function fanOutMachineUpdated(
  context: WsDurableContext,
  userId: string,
  machineId: string,
): Promise<void> {
  const db = createDb(context.env.DB)
  const row = await queries.communityMachine.getMachineByIdForUser(db, userId, machineId)
  if (!row) return
  const { ownerSecurity: _wsOmittedOwnerSecurity, ...wsSummary } = await summaryWithOverlay(context, row)
  await publishMachinePresence(context, userId, {
    type: WS_EVENTS.MACHINE_UPDATED,
    machine: wsSummary,
  })
}
