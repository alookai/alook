import type { CommunityWsEvent } from "@alook/shared"
import {
  COMMUNITY_CONTRACT_VERSION,
  isCommunityBrowserEventBatchCandidate,
  isCommunityEventCandidate,
  type CommunityContract,
} from "@alook/shared/community-contract"
import type { UserWsClientActivityFrame, UserWsClientKind } from "@alook/shared/user-ws-validation"
import {
  ALOOK_STREAM_DEFAULTS,
  createStreamEngine,
  deriveDefaultWsUrl,
  resolveWsCtor,
  type AlookStreamDroppedFrame,
  type AlookStreamErrorContext,
  type AlookStreamPhase,
  type AlookStreamSocketLike,
  type AlookStreamTimings,
  type AlookStreamWebSocketCtor,
} from "./stream-engine"
import { isPlainOutboundFrame, isPromiseLike, sanitizeEventType } from "./stream-frame"
import {
  cookieAuth,
  createAlookTransport,
  tokenAuth,
  type AlookAuthAdapter,
  type AlookTransport,
} from "./transport"

export { ALOOK_STREAM_DEFAULTS }
export type {
  AlookStreamDroppedFrame,
  AlookStreamErrorContext,
  AlookStreamPhase,
  AlookStreamSocketLike,
  AlookStreamWebSocketCtor,
}

export type AlookStreamEvent = CommunityWsEvent
export type AlookStreamMessage = AlookStreamEvent | (Record<string, unknown> & { type: string })
export type AlookStreamOutboundFrame = UserWsClientActivityFrame | { type: string; [key: string]: unknown }
export type AlookStreamListener<T = AlookStreamMessage> = (event: T) => void | Promise<void>

export type AlookStreamOptions = Omit<AlookStreamTimings, "validationTimeoutMs"> & {
  baseUrl?: string
  token?: string | (() => string)
  auth?: AlookAuthAdapter
  fetch?: typeof fetch
  transport?: AlookTransport
  WebSocket?: AlookStreamWebSocketCtor
  clientKind?: UserWsClientKind
  communityContract?: CommunityContract
  onPhaseChange?: (phase: AlookStreamPhase) => void
  onAuthenticated?: (info: { isReconnect: boolean; reconnectDurationMs: number }) => void
  onReconnect?: (info: { reconnectDurationMs: number }) => void
  onDisconnect?: () => void
  onError?: (error: unknown, context: Omit<AlookStreamErrorContext, "async" | "frame">) => void
  onContractMismatch?: (peerVersion: number) => void
  onDroppedFrame?: (info: AlookStreamDroppedFrame) => void
}

export type AlookClientStreamOptions = Omit<AlookStreamOptions, "transport" | "baseUrl" | "token" | "auth" | "fetch">

export type AlookStream = {
  start(): void
  close(): void
  reconnect(): void
  /** Sends a plain outbound frame when authenticated; stamps `schemaVersion` on `community:*` events. */
  send(frame: AlookStreamOutboundFrame): boolean
  /**
   * Subscribes to incoming events by `type`.
   * Server `community:events.batch.v<N>` envelopes dispatch the batch frame to batch-type listeners
   * AND transparently unpack valid child `community:*` events to matching typed listeners.
   */
  on<K extends AlookStreamEvent["type"]>(
    type: K,
    listener: AlookStreamListener<Extract<AlookStreamEvent, { type: K }>>,
  ): () => void
  on(type: string, listener: AlookStreamListener<AlookStreamMessage>): () => void
  /** Subscribes to every decoded wire frame (batch envelopes are delivered as-is without duplicate child calls). */
  onAny(listener: AlookStreamListener<AlookStreamMessage>): () => void
  getPhase(): AlookStreamPhase | null
  isAuthenticated(): boolean
}

export function createAlookStream(options: AlookStreamOptions = {}): AlookStream {
  const baseUrl = (options.transport ? options.transport.baseUrl : options.baseUrl ?? "").replace(/\/$/, "")
  if (!baseUrl) throw new Error("AlookStream requires baseUrl")
  deriveDefaultWsUrl(baseUrl, { userId: "probe" })
  resolveWsCtor(options.WebSocket)

  const auth = options.auth ?? (options.token !== undefined ? tokenAuth(options.token) : cookieAuth())
  const transport = options.transport ?? createAlookTransport({ baseUrl, auth, fetch: options.fetch })

  const typeListeners = new Map<string, Set<AlookStreamListener<never>>>()
  const anyListeners = new Set<AlookStreamListener<AlookStreamMessage>>()

  const reportError = (error: unknown, ctx: Omit<AlookStreamErrorContext, "async" | "frame">) => {
    options.onError?.(error, ctx)
  }

  const invoke = (listener: (event: AlookStreamMessage) => void | Promise<void>, event: AlookStreamMessage) => {
    const eventType = sanitizeEventType(event.type)
    try {
      const result: unknown = listener(event)
      if (isPromiseLike(result)) {
        void Promise.resolve(result).catch((err) => reportError(err, { phase: "listener", eventType }))
      }
    } catch (err) {
      reportError(err, { phase: "listener", eventType })
    }
  }

  const dispatch = (msg: AlookStreamMessage) => {
    const byType = typeListeners.get(msg.type)
    if (byType) for (const fn of [...byType]) invoke(fn as AlookStreamListener<AlookStreamMessage>, msg)
    for (const fn of [...anyListeners]) invoke(fn, msg)

    if (isCommunityBrowserEventBatchCandidate(msg) && Array.isArray(msg.events)) {
      for (const child of msg.events) {
        if (!isCommunityEventCandidate(child)) continue
        const listeners = typeListeners.get(child.type)
        if (!listeners) continue
        for (const fn of [...listeners]) {
          invoke(fn as AlookStreamListener<AlookStreamMessage>, child as AlookStreamMessage)
        }
      }
    }
  }

  const engine = createStreamEngine({
    ...options,
    transport,
    baseUrl,
    getCommunityContract: () => options.communityContract ?? COMMUNITY_CONTRACT_VERSION,
    onMessage: (msg) => { dispatch(msg as AlookStreamMessage) },
    onAuthenticated: (info) => {
      options.onAuthenticated?.(info)
      if (info.isReconnect) options.onReconnect?.({ reconnectDurationMs: info.reconnectDurationMs })
    },
    onError: (err, ctx) => reportError(err, { phase: ctx.phase, status: ctx.status, eventType: ctx.eventType }),
  })

  function on<K extends AlookStreamEvent["type"]>(
    type: K,
    listener: AlookStreamListener<Extract<AlookStreamEvent, { type: K }>>,
  ): () => void
  function on(type: string, listener: AlookStreamListener<AlookStreamMessage>): () => void
  function on(type: string, listener: AlookStreamListener<never>): () => void {
    let set = typeListeners.get(type)
    if (!set) {
      set = new Set()
      typeListeners.set(type, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0) typeListeners.delete(type)
    }
  }

  return {
    start: engine.start,
    close: engine.close,
    reconnect: () => engine.reconnect({ clearCredentialRetry: true, resetBackoff: true }),
    send: (frame: AlookStreamOutboundFrame) => (
      isPlainOutboundFrame(frame) ? engine.sendPayload(frame, true) : false
    ),
    on,
    onAny: (listener) => {
      anyListeners.add(listener)
      return () => { anyListeners.delete(listener) }
    },
    getPhase: engine.getPhase,
    isAuthenticated: engine.isAuthenticated,
  }
}
