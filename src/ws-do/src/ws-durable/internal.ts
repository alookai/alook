import type { CommunityContract, Logger, UserWsClientKind, UserWsDesktopRole } from "@alook/shared"
import type { AnalyticsPlatform } from "@alook/shared/analytics"
import type { ChannelAccessCache } from "./channel-access-cache"
import type { QuotaPersistenceCache } from "./quota-persistence-cache"
import type { MachineTelemetryCache } from "./telemetry-cache"
import type { ScopeRoomState } from "./scope-room"
import type { OwnedBotRuntimeStoreState } from "./owned-bot-runtime"
import type { LiveStatusPushCoalescerState } from "./live-status-push"
import type { MachineTunnelResFrame } from "@alook/shared"

export const MAX_OWNED_BOT_RUNTIME_ENTRIES = 64

export type ConnectionState =
  | {
    type: "user"
    userId: string
    targetUserId?: string
    authenticated: boolean
    authDeadlineMs?: number
    clientIpKey?: string
    sessionId?: string
    sessionValidUntil?: number
    sdkReadOnly?: boolean
    name?: string
    discriminator?: string
    communityContract?: CommunityContract
    focusedServerId?: string | null
    focusedChannelIds?: string[]
    focusRenewedAt?: number
    clientKind?: UserWsClientKind
    desktopOwnerRole?: UserWsDesktopRole
    desktopActiveUntil?: number
    hasPendingOwnerPairing?: boolean
  }
  | {
    type: "community-machine"
    machineId: string
    userId: string
    authenticated: boolean
    connectedAt?: number
    pii?: boolean
    localTriggers?: boolean
    accounts?: boolean
    accountsReactive?: boolean
    imConnector?: boolean
    emailConnector?: boolean
    emailOAuth?: boolean
    modelDiscovery?: boolean
    runtimeUpdate?: boolean
    machineRefresh?: boolean
    machineStop?: boolean
    remoteComputer?: boolean
    ownerSig?: boolean
    ownerSigEnforced?: boolean
    ownerMsgSig?: boolean
    ownerBotCert?: boolean
    controlHeartbeat?: boolean
    lastHeartbeatAckAt?: number
    lastLeaseRenewedAt?: number
    pendingHeartbeatNonce?: string
    presenceRenewedAt?: number
    platform?: AnalyticsPlatform
    daemonVersion?: string
  }

export type UserConnectionState = Extract<ConnectionState, { type: "user" }>
export type CommunityMachineConnectionState = Extract<ConnectionState, { type: "community-machine" }>

export interface CommunityMachineIdentity {
  userId: string
  machineId: string
  credentialHash: string
}

export interface MachineIdentityCache {
  value: CommunityMachineIdentity | undefined
}

export interface PendingBotStatusUpdate {
  statusEmoji: string | null
  statusText: string | null
}

export type PendingStaleClearMode = "full" | "idle_only"
type PendingStaleClearEntry = PendingStaleClearMode | "none"

interface PersistedMachinePendingSync {
  onlinePresence?: boolean
  ownedBotRuntime?: boolean
  pendingStaleClearDefault?: PendingStaleClearMode
  pendingStaleClearByBotId?: Record<string, PendingStaleClearEntry>
  offlineLastSeenAt?: string | null
  clearedStatusBotIds?: string[]
  pendingStatusUpdates?: Record<string, PendingBotStatusUpdate>
  offlineRetryCount?: number
}

const PENDING_SYNC_KEY = "machine_pending_sync"
export const MAX_OFFLINE_SYNC_RETRIES = 5
export const MAX_PENDING_CLEARED_STATUS_BOT_IDS = 64

export interface MachineRuntimeSyncState {
  ingressSeq: number
  latestReadySeq: number
  latestReadySocket: WebSocket | null
  latestOfflineSeq: number
  forceCloseGen: number
  pendingSyncHydrated: boolean
  pendingSyncHydration: Promise<void> | null
  pendingSyncPersisted: boolean
  pendingOnlinePresenceBroadcast: boolean
  pendingOwnedBotRuntimeSync: boolean
  pendingSyncMutationGen: number
  pendingStaleClearDefault: PendingStaleClearMode | null
  pendingStaleClearByBotId: Map<string, PendingStaleClearEntry>
  pendingOfflineLastSeenAt: string | null
  pendingClearedStatusBotIds: Set<string>
  pendingStatusUpdates: Map<string, PendingBotStatusUpdate>
  offlineRetryCount: number
  latestActivitySeqByBotId: Map<string, number>
  frameQueue: Promise<void>
  rpcQueue: Promise<void>
  pendingSyncQueue: Promise<void>
}

export function createMachineRuntimeSyncState(): MachineRuntimeSyncState {
  return {
    ingressSeq: 0,
    latestReadySeq: 0,
    latestReadySocket: null,
    latestOfflineSeq: 0,
    forceCloseGen: 0,
    pendingSyncHydrated: false,
    pendingSyncHydration: null,
    pendingSyncPersisted: false,
    pendingOnlinePresenceBroadcast: false,
    pendingOwnedBotRuntimeSync: false,
    pendingSyncMutationGen: 0,
    pendingStaleClearDefault: null,
    pendingStaleClearByBotId: new Map(),
    pendingOfflineLastSeenAt: null,
    pendingClearedStatusBotIds: new Set(),
    pendingStatusUpdates: new Map(),
    offlineRetryCount: 0,
    latestActivitySeqByBotId: new Map(),
    frameQueue: Promise.resolve(),
    rpcQueue: Promise.resolve(),
    pendingSyncQueue: Promise.resolve(),
  }
}

const mergeStaleClearMode = (
  cur: PendingStaleClearMode | null,
  next: PendingStaleClearMode,
): PendingStaleClearMode => (cur === "full" || next === "full" ? "full" : "idle_only")

export function resolvePendingStaleClearMode(
  sync: MachineRuntimeSyncState | undefined,
  botId: string,
): PendingStaleClearMode | null {
  const v = sync?.pendingStaleClearByBotId.get(botId)
  return v === "none" ? null : (v ?? sync?.pendingStaleClearDefault ?? null)
}

export function clearPendingStaleClearState(sync: MachineRuntimeSyncState): void {
  sync.pendingSyncMutationGen += 1
  sync.pendingStaleClearDefault = null
  sync.pendingStaleClearByBotId.clear()
}

export function setPendingStaleClearOverride(
  sync: MachineRuntimeSyncState,
  botId: string,
  mode: PendingStaleClearMode | null,
): boolean {
  if (botId.length === 0) return false
  const prev = sync.pendingStaleClearByBotId.get(botId)
  const target: PendingStaleClearEntry | undefined =
    mode === sync.pendingStaleClearDefault ? undefined : (mode ?? "none")
  if (prev === target) return false
  if (target === undefined) {
    const deleted = sync.pendingStaleClearByBotId.delete(botId)
    if (deleted) sync.pendingSyncMutationGen += 1
    return deleted
  }
  if (prev === undefined && sync.pendingStaleClearByBotId.size >= MAX_OWNED_BOT_RUNTIME_ENTRIES) {
    return false
  }
  sync.pendingStaleClearByBotId.set(botId, target)
  sync.pendingSyncMutationGen += 1
  return true
}

export function upgradePendingStaleClearForBot(
  sync: MachineRuntimeSyncState,
  botId: string,
  mode: PendingStaleClearMode,
): boolean {
  return setPendingStaleClearOverride(
    sync,
    botId,
    mergeStaleClearMode(resolvePendingStaleClearMode(sync, botId), mode),
  )
}

export function upgradePendingStaleClearAll(
  sync: MachineRuntimeSyncState,
  mode: PendingStaleClearMode,
  activeBotIds: ReadonlySet<string>,
): void {
  sync.pendingSyncMutationGen += 1
  sync.pendingStaleClearDefault = mergeStaleClearMode(sync.pendingStaleClearDefault, mode)
  for (const [botId, cur] of [...sync.pendingStaleClearByBotId.entries()]) {
    if (activeBotIds.has(botId)) continue
    setPendingStaleClearOverride(sync, botId, mergeStaleClearMode(cur === "none" ? null : cur, mode))
  }
  for (const botId of activeBotIds) setPendingStaleClearOverride(sync, botId, null)
}

export function addPendingClearedStatusBotId(sync: MachineRuntimeSyncState, botId: string): void {
  if (botId.length === 0) return
  sync.pendingStatusUpdates.delete(botId)
  if (sync.pendingClearedStatusBotIds.has(botId)) return
  if (sync.pendingClearedStatusBotIds.size >= MAX_PENDING_CLEARED_STATUS_BOT_IDS) {
    const oldest = sync.pendingClearedStatusBotIds.values().next().value
    if (oldest !== undefined) sync.pendingClearedStatusBotIds.delete(oldest)
  }
  sync.pendingClearedStatusBotIds.add(botId)
}

export function setPendingStatusUpdate(
  sync: MachineRuntimeSyncState,
  botId: string,
  status: PendingBotStatusUpdate,
): void {
  if (botId.length === 0) return
  sync.pendingClearedStatusBotIds.delete(botId)
  sync.pendingStatusUpdates.delete(botId)
  if (sync.pendingStatusUpdates.size >= MAX_PENDING_CLEARED_STATUS_BOT_IDS) {
    const oldest = sync.pendingStatusUpdates.keys().next().value
    if (oldest !== undefined) sync.pendingStatusUpdates.delete(oldest)
  }
  sync.pendingStatusUpdates.set(botId, {
    statusEmoji: status.statusEmoji,
    statusText: status.statusText,
  })
}

function mergeStoredPendingSync(
  sync: MachineRuntimeSyncState,
  stored: PersistedMachinePendingSync,
): void {
  if (stored.onlinePresence) sync.pendingOnlinePresenceBroadcast = true
  if (stored.ownedBotRuntime) sync.pendingOwnedBotRuntimeSync = true
  const hadInMemoryDefault = sync.pendingStaleClearDefault !== null
  if (stored.pendingStaleClearDefault === "full" || stored.pendingStaleClearDefault === "idle_only") {
    sync.pendingStaleClearDefault = mergeStaleClearMode(
      sync.pendingStaleClearDefault,
      stored.pendingStaleClearDefault,
    )
  }
  if (stored.pendingStaleClearByBotId && typeof stored.pendingStaleClearByBotId === "object") {
    for (const [id, entry] of Object.entries(stored.pendingStaleClearByBotId)) {
      if (
        id.length > 0
        && (entry === "full" || entry === "idle_only" || entry === "none")
        && !(entry === "none" && hadInMemoryDefault)
        && entry !== sync.pendingStaleClearDefault
        && !sync.pendingStaleClearByBotId.has(id)
        && sync.pendingStaleClearByBotId.size < MAX_OWNED_BOT_RUNTIME_ENTRIES
      ) {
        sync.pendingStaleClearByBotId.set(id, entry)
      }
    }
  }
  if (
    typeof stored.offlineLastSeenAt === "string"
    && stored.offlineLastSeenAt.length > 0
    && !sync.pendingOfflineLastSeenAt
  ) {
    sync.pendingOfflineLastSeenAt = stored.offlineLastSeenAt
  }
  if (Array.isArray(stored.clearedStatusBotIds)) {
    for (const id of stored.clearedStatusBotIds) {
      if (typeof id === "string" && !sync.pendingStatusUpdates.has(id)) {
        addPendingClearedStatusBotId(sync, id)
      }
    }
  }
  if (stored.pendingStatusUpdates && typeof stored.pendingStatusUpdates === "object") {
    for (const [botId, entry] of Object.entries(stored.pendingStatusUpdates)) {
      if (
        botId.length === 0
        || sync.pendingStatusUpdates.has(botId)
        || sync.pendingClearedStatusBotIds.has(botId)
        || !entry
        || typeof entry !== "object"
      ) {
        continue
      }
      const statusEmoji = typeof entry.statusEmoji === "string" ? entry.statusEmoji : null
      const statusText = typeof entry.statusText === "string" ? entry.statusText : null
      setPendingStatusUpdate(sync, botId, { statusEmoji, statusText })
    }
  }
  if (typeof stored.offlineRetryCount === "number" && stored.offlineRetryCount > 0) {
    sync.offlineRetryCount = Math.max(sync.offlineRetryCount, stored.offlineRetryCount)
  }
}

export async function hydrateMachinePendingSync(context: WsDurableContext): Promise<void> {
  const sync = context.machineRuntimeSync
  if (!sync || sync.pendingSyncHydrated) return
  if (sync.pendingSyncHydration) {
    await sync.pendingSyncHydration
    return
  }
  const hydration = (async () => {
    const stored = await context.ctx.storage?.get?.<PersistedMachinePendingSync>(PENDING_SYNC_KEY)
    if (sync.pendingSyncHydrated) return
    sync.pendingSyncHydrated = true
    if (!stored) return
    sync.pendingSyncPersisted = true
    mergeStoredPendingSync(sync, stored)
  })()
  sync.pendingSyncHydration = hydration
  try {
    await hydration
  } finally {
    if (sync.pendingSyncHydration === hydration) sync.pendingSyncHydration = null
  }
}

export function persistMachinePendingSync(context: WsDurableContext): Promise<void> {
  const sync = context.machineRuntimeSync
  if (!sync) return Promise.resolve()
  return enqueueMachineRuntimeTask(sync, "pendingSyncQueue", async () => {
    if (!sync.pendingSyncHydrated) {
      const stored = await context.ctx.storage?.get?.<PersistedMachinePendingSync>(PENDING_SYNC_KEY)
      if (!sync.pendingSyncHydrated) {
        sync.pendingSyncHydrated = true
        if (stored) {
          sync.pendingSyncPersisted = true
          mergeStoredPendingSync(sync, stored)
        }
      }
    }
    const record: PersistedMachinePendingSync = {}
    if (sync.pendingOnlinePresenceBroadcast) record.onlinePresence = true
    if (sync.pendingOwnedBotRuntimeSync) {
      record.ownedBotRuntime = true
      if (sync.pendingStaleClearDefault !== null) {
        record.pendingStaleClearDefault = sync.pendingStaleClearDefault
      }
      if (sync.pendingStaleClearByBotId.size > 0) {
        record.pendingStaleClearByBotId = Object.fromEntries(sync.pendingStaleClearByBotId)
      }
    }
    if (sync.pendingOfflineLastSeenAt) record.offlineLastSeenAt = sync.pendingOfflineLastSeenAt
    if (sync.pendingClearedStatusBotIds.size > 0) {
      record.clearedStatusBotIds = [...sync.pendingClearedStatusBotIds]
    }
    if (sync.pendingStatusUpdates.size > 0) {
      record.pendingStatusUpdates = Object.fromEntries(sync.pendingStatusUpdates)
    }
    if (sync.offlineRetryCount > 0 && sync.pendingOfflineLastSeenAt) {
      record.offlineRetryCount = sync.offlineRetryCount
    }
    if (Object.keys(record).length === 0) {
      if (sync.pendingSyncPersisted) {
        await context.ctx.storage?.delete?.(PENDING_SYNC_KEY)
        sync.pendingSyncPersisted = false
      }
    } else {
      await context.ctx.storage?.put?.(PENDING_SYNC_KEY, record)
      sync.pendingSyncPersisted = true
    }
  })
}

export function clearMachinePendingSync(context: WsDurableContext): Promise<void> {
  const sync = context.machineRuntimeSync
  if (!sync) return Promise.resolve()
  if (!sync.pendingSyncHydrated) sync.pendingSyncPersisted = true
  sync.pendingSyncHydrated = true
  sync.pendingSyncHydration = null
  sync.pendingOnlinePresenceBroadcast = false
  sync.pendingOwnedBotRuntimeSync = false
  clearPendingStaleClearState(sync)
  sync.pendingOfflineLastSeenAt = null
  sync.pendingClearedStatusBotIds.clear()
  sync.pendingStatusUpdates.clear()
  sync.offlineRetryCount = 0
  return persistMachinePendingSync(context)
}

const WS_READY_STATE_OPEN = 1

export function isWebSocketOpen(ws: WebSocket): boolean {
  return typeof ws.readyState !== "number" || ws.readyState === WS_READY_STATE_OPEN
}

export function safeSendWebSocket(ws: WebSocket, data: string): boolean {
  if (!isWebSocketOpen(ws)) return false
  try {
    ws.send(data)
    return true
  } catch {
    return false
  }
}

export function safeCloseWebSocket(ws: WebSocket, code?: number, reason?: string): boolean {
  try {
    if (code === undefined) {
      ws.close()
    } else if (reason === undefined) {
      ws.close(code)
    } else {
      ws.close(code, reason)
    }
    return true
  } catch {
    return false
  }
}

export function enqueueMachineRuntimeTask<T>(
  sync: MachineRuntimeSyncState | undefined,
  lane: "frameQueue" | "rpcQueue" | "pendingSyncQueue",
  task: () => Promise<T>,
): Promise<T> {
  if (!sync) return task()
  const run = sync[lane].catch(() => {}).then(task)
  sync[lane] = run.then(() => {}, () => {})
  return run
}

export interface UserAuthAlarmState {
  isUserDo: boolean
}

export type CommunityMachineHandle = Pick<CommunityMachineIdentity, "userId" | "machineId">

export const IDENTITY_KEY = "community-machine-identity"
export const HANDLE_KEY = "community-machine-handle"
export const RUNTIME_ERROR_KEY = "community-machine-runtime-error"
export const DIAGNOSTIC_ALARM_HINT_KEY = "community-machine-diagnostic-alarm-hint"
export const RESTART_PENDING_PREFIX = "reset-pending:"
export const RESTART_PENDING_TTL_MS = 10 * 60 * 1000
export const restartPendingKey = (launchId: string) => RESTART_PENDING_PREFIX + launchId

export type ResetTrigger = "single" | "reset_all" | "nap"
export type RestartAttribution =
  | { kind: "session_reset"; trigger: "single" | "reset_all"; createdAt?: number }
  | { kind: "nap"; stoppedAgentId?: string; createdAt?: number }
  | { kind: "model_switch"; from: string | null; to: string | null; createdAt?: number }
  | { kind: "provider_switch"; from: string; to: string; createdAt?: number }

export function normalizeRestartAttribution(value: ResetTrigger | RestartAttribution): RestartAttribution {
  if (typeof value !== "string") return value
  return value === "nap" ? { kind: "nap" } : { kind: "session_reset", trigger: value }
}

export interface WsDurableContext {
  readonly ctx: DurableObjectState
  readonly env: Env
  readonly log: Logger
  readonly typingDedup: Map<string, Map<string, number>>
  readonly typingFanoutChains: Map<string, Promise<void>>
  readonly presenceChains?: Map<string, Promise<void>>
  readonly typingDedupMs: number
  readonly subrequestBatchSize: number
  readonly channelAccessCache: ChannelAccessCache
  readonly quotaPersistenceCache?: QuotaPersistenceCache
  readonly telemetryCache?: MachineTelemetryCache
  readonly scopeRoom: ScopeRoomState
  readonly ownedBotRuntime?: OwnedBotRuntimeStoreState
  readonly liveStatusPush?: LiveStatusPushCoalescerState
  readonly pendingTunnels?: Map<string, { resolve: (res: MachineTunnelResFrame) => void; timer: ReturnType<typeof setTimeout> }>
  readonly machineIdentityCache?: MachineIdentityCache
  readonly machineRuntimeSync?: MachineRuntimeSyncState
  readonly userAuthAlarm?: UserAuthAlarmState
}
