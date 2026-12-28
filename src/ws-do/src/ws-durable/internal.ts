import type { CommunityContract, Logger, UserWsClientKind } from "@alook/shared"
import type { AnalyticsPlatform } from "@alook/shared/analytics"
import type { ChannelAccessCache } from "./channel-access-cache"
import type { QuotaPersistenceCache } from "./quota-persistence-cache"
import type { MachineTelemetryCache } from "./telemetry-cache"
import type { ScopeRoomState } from "./scope-room"
import type { OwnedBotRuntimeStoreState } from "./owned-bot-runtime"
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
    desktopActiveUntil?: number
  }
  | {
    type: "community-machine"
    machineId: string
    userId: string
    authenticated: boolean
    connectedAt?: number
    pii?: boolean
    accounts?: boolean
    accountsReactive?: boolean
    imConnector?: boolean
    emailConnector?: boolean
    modelDiscovery?: boolean
    runtimeUpdate?: boolean
    machineRefresh?: boolean
    machineStop?: boolean
    remoteComputer?: boolean
    controlHeartbeat?: boolean
    lastHeartbeatAckAt?: number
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

export interface MachineRuntimeSyncState {
  ingressSeq: number
  latestReadySeq: number
  latestReadySocket: WebSocket | null
  latestOfflineSeq: number
  pendingOnlinePresenceBroadcast: boolean
  pendingOwnedBotRuntimeSync: boolean
  pendingOfflineLastSeenAt: string | null
  latestActivitySeqByBotId: Map<string, number>
  frameQueue: Promise<void>
  rpcQueue: Promise<void>
}

export function createMachineRuntimeSyncState(): MachineRuntimeSyncState {
  return {
    ingressSeq: 0,
    latestReadySeq: 0,
    latestReadySocket: null,
    latestOfflineSeq: 0,
    pendingOnlinePresenceBroadcast: false,
    pendingOwnedBotRuntimeSync: false,
    pendingOfflineLastSeenAt: null,
    latestActivitySeqByBotId: new Map(),
    frameQueue: Promise.resolve(),
    rpcQueue: Promise.resolve(),
  }
}

const WS_READY_STATE_OPEN = 1

export function isMachineSocketOpen(ws: WebSocket): boolean {
  return typeof ws.readyState !== "number" || ws.readyState === WS_READY_STATE_OPEN
}

export function enqueueMachineRuntimeTask<T>(
  sync: MachineRuntimeSyncState | undefined,
  lane: "frameQueue" | "rpcQueue",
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
  readonly pendingTunnels?: Map<string, { resolve: (res: MachineTunnelResFrame) => void; timer: ReturnType<typeof setTimeout> }>
  readonly machineIdentityCache?: MachineIdentityCache
  readonly machineRuntimeSync?: MachineRuntimeSyncState
  readonly userAuthAlarm?: UserAuthAlarmState
}
