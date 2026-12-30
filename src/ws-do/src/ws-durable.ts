import { DurableObject } from "cloudflare:workers"
import {
  WS_UPGRADE_AUTH_HEADER,
  createLogger,
  TYPING_INDICATOR_THROTTLE_MS,
  type MachineTunnelResFrame,
} from "@alook/shared"
import {
  createMachineRuntimeSyncState,
  safeCloseWebSocket,
  type MachineIdentityCache,
  type UserAuthAlarmState,
  type WsDurableContext,
} from "./ws-durable/internal"
import { ChannelAccessCache } from "./ws-durable/channel-access-cache"
import { QuotaPersistenceCache } from "./ws-durable/quota-persistence-cache"
import { MachineTelemetryCache } from "./ws-durable/telemetry-cache"
import { createScopeRoomState, handleScopeRoomAlarm, handleScopeRoomFetch } from "./ws-durable/scope-room"
import { createOwnedBotRuntimeState } from "./ws-durable/owned-bot-runtime"
import { createLiveStatusPushCoalescerState, handleLiveStatusPushAlarm } from "./ws-durable/live-status-push"
import {
  acceptUserWebSocket,
  handleUserAuthAlarm,
  handleWebSocketClose,
  handleWebSocketError,
  handleWebSocketMessage,
} from "./ws-durable/user-auth"
import { handleUserFetch } from "./ws-durable/user-delivery"
import { notifyUserDO } from "./ws-durable/presence-typing"
import {
  acceptCommunityMachineWebSocket,
  handleMachineControlFetch,
} from "./ws-durable/machine-control"
import {
  handleCommunityMachineClose,
  handleMachineAlarm,
} from "./ws-durable/machine-lifecycle"
import { handleCommunityMachineMessage } from "./ws-durable/machine-frames"
import { recordPendingRestarts } from "./ws-durable/machine-restart"
import {
  clearRuntimeErrorOverlay,
  fanOutMachineUpdated,
} from "./ws-durable/machine-ready"

const log = createLogger({ service: "ws-do" })

export class WebSocketDurableObject extends DurableObject<Env> {
  /**
   * Ephemeral typing dedup: channelId -> userId -> last timestamp.
   * Lost on DO eviction — acceptable, gracefully degraded (typing just re-fires).
   */
  private typingDedup = new Map<string, Map<string, number>>()

  /** Preserve start/stop delivery order independently for each user and scope. */
  private typingFanoutChains = new Map<string, Promise<void>>()

  /** Preserve online/offline presence transitions per user across multi-tab / reconnect races. */
  private presenceChains = new Map<string, Promise<void>>()

  private channelAccessCache = new ChannelAccessCache()

  private quotaPersistenceCache = new QuotaPersistenceCache()

  private telemetryCache = new MachineTelemetryCache()

  private scopeRoom = createScopeRoomState()

  private ownedBotRuntime = createOwnedBotRuntimeState()
  private liveStatusPush = createLiveStatusPushCoalescerState()
  private pendingTunnels = new Map<string, { resolve: (res: MachineTunnelResFrame) => void; timer: ReturnType<typeof setTimeout> }>()
  private machineIdentityCache: MachineIdentityCache = { value: undefined }
  private machineRuntimeSync = createMachineRuntimeSyncState()
  private userAuthAlarm: UserAuthAlarmState = { isUserDo: false }

  private static readonly SUBREQUEST_BATCH_SIZE = 40

  private domainContext(): WsDurableContext {
    return {
      ctx: this.ctx,
      env: this.env,
      log,
      typingDedup: this.typingDedup,
      typingFanoutChains: this.typingFanoutChains,
      presenceChains: this.presenceChains,
      typingDedupMs: TYPING_INDICATOR_THROTTLE_MS,
      subrequestBatchSize: WebSocketDurableObject.SUBREQUEST_BATCH_SIZE,
      channelAccessCache: this.channelAccessCache,
      quotaPersistenceCache: this.quotaPersistenceCache,
      telemetryCache: this.telemetryCache,
      scopeRoom: this.scopeRoom,
      ownedBotRuntime: this.ownedBotRuntime,
      liveStatusPush: this.liveStatusPush,
      pendingTunnels: this.pendingTunnels,
      machineIdentityCache: this.machineIdentityCache,
      machineRuntimeSync: this.machineRuntimeSync,
      userAuthAlarm: this.userAuthAlarm,
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      // Community-machine connections carry `Authorization: Bearer cmk_...`.
      // The router named this DO from `sha256(bearer).slice(0,32)` without
      // hitting D1; the DO is the source of truth and runs the ONE D1 lookup
      // by full 64-hex hash on first accept, then caches identity in
      // ctx.storage for the rest of the connection's life.
      const authHeader = request.headers.get("Authorization")
      if (authHeader?.startsWith("Bearer cmk_")) {
        return acceptCommunityMachineWebSocket(this.domainContext(), authHeader.slice(7).trim())
      }

      return await acceptUserWebSocket(
        this.domainContext(),
        url.searchParams.get("userId") ?? undefined,
        request.headers.get("X-Alook-Client-Ip-Key") ?? undefined,
        {
          upgradeAuth: request.headers.get(WS_UPGRADE_AUTH_HEADER) ?? undefined,
          communityContractRaw: url.searchParams.get("communityContract") ?? undefined,
          clientKind: url.searchParams.get("clientKind") ?? undefined,
        },
      )
    }

    const roomResponse = await handleScopeRoomFetch(this.domainContext(), request, url)
    if (roomResponse) return roomResponse

    const userResponse = await handleUserFetch(this.domainContext(), request, url)
    if (userResponse) return userResponse

    const machineResponse = await handleMachineControlFetch(
      this.domainContext(),
      request,
      url,
      {
        recordPendingRestarts: (body) => recordPendingRestarts(this.domainContext(), body),
        clearRuntimeErrorOverlay: () => clearRuntimeErrorOverlay(this.domainContext()),
        fanOutMachineUpdated: (userId, machineId) =>
          fanOutMachineUpdated(this.domainContext(), userId, machineId),
      },
    )
    if (machineResponse) return machineResponse

    return new Response("Expected WebSocket", { status: 426 })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await handleWebSocketMessage(
      this.domainContext(),
      ws,
      message,
      (parsed) => handleCommunityMachineMessage(
        this.domainContext(),
        ws,
        parsed,
        {
          fanOutMachineUpdated: (userId, machineId) =>
            fanOutMachineUpdated(this.domainContext(), userId, machineId),
          notifyUser: (userId, payload) => this.notifyUserDO(userId, payload),
        },
      ),
    )
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    safeCloseWebSocket(ws, code, reason)
    await handleWebSocketClose(
      this.domainContext(),
      ws,
      (state) => handleCommunityMachineClose(this.domainContext(), state, ws),
    )
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await handleWebSocketError(
      this.domainContext(),
      ws,
      error,
      (state) => handleCommunityMachineClose(this.domainContext(), state, ws),
    )
  }

  async alarm(): Promise<void> {
    const context = this.domainContext()
    const liveStatusHandled = await handleLiveStatusPushAlarm(context)
    if (await handleUserAuthAlarm(context)) return
    if (liveStatusHandled) return
    if (await handleScopeRoomAlarm(context)) return
    await handleMachineAlarm(context)
  }

  private async notifyUserDO(userId: string, payload: unknown): Promise<void> {
    await notifyUserDO(this.domainContext(), userId, payload)
  }

}
