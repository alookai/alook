import {
  admitCommunityBrowserEventBatch,
  COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  COMMUNITY_CONTRACT_VERSION,
  communityBrowserEventBatchType,
  decodeCommunityBrowserEvent,
  isCommunityBrowserEventBatchCandidate,
  isCommunityEventCandidate,
  isUserWsConnectionPong,
  WS_EVENTS,
  type CommunityContract,
  type CommunityWsEvent,
} from "@alook/shared"

export { WS_EVENTS }

export type AlookStreamState =
  | "idle"
  | "connecting"
  | "authenticated"
  | "reconnecting"
  | "paused"
  | "closed"

export type AlookStreamTokenResult = {
  userId: string
  token: string
  wsUrl?: string
  wsPort?: number
}

export type AlookStreamOptions = {
  baseUrl: string
  getToken: (context: { refresh: boolean; signal: AbortSignal }) => Promise<AlookStreamTokenResult>
  WebSocket?: typeof WebSocket
  communityContract?: CommunityContract
  clientKind?: string
  reconnectInitMs?: number
  reconnectMaxMs?: number
  tokenTimeoutMs?: number
  connectTimeoutMs?: number
  pingIntervalMs?: number
  livenessTimeoutMs?: number
  roomRenewIntervalMs?: number
  onStateChange?: (state: AlookStreamState) => void
  onAuthenticated?: (info: { reconnect: boolean; reconnectDurationMs: number }) => void
  onDisconnect?: () => void
  onSchemaMismatch?: (expectedVersion: number) => void
  onDroppedFrame?: (reason: string, frame?: Record<string, unknown>) => void
}

export type AlookEventHandler<TType extends CommunityWsEvent["type"]> = (
  event: Extract<CommunityWsEvent, { type: TType }>,
) => void

export type AlookAnyEventHandler = (event: CommunityWsEvent) => void

export type AlookStream = {
  connect(): void
  disconnect(): void
  pause(): void
  resume(): void
  getState(): AlookStreamState
  send(frame: Record<string, unknown> | string): boolean
  on<TType extends CommunityWsEvent["type"]>(type: TType, handler: AlookEventHandler<TType>): () => void
  onAny(handler: AlookAnyEventHandler): () => void
  awaitAsyncRequest<TType extends CommunityWsEvent["type"]>(
    requestId: string,
    eventType: TType,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<Extract<CommunityWsEvent, { type: TType }>>
}

const DEFAULT_RECONNECT_INIT_MS = 1_000
const DEFAULT_RECONNECT_MAX_MS = 30_000
const DEFAULT_TOKEN_TIMEOUT_MS = 10_000
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const DEFAULT_PING_INTERVAL_MS = 25_000
const DEFAULT_LIVENESS_TIMEOUT_MS = 30_000
const DEFAULT_ROOM_RENEW_INTERVAL_MS = 10 * 60 * 1_000
const DEFAULT_ASYNC_REQUEST_TIMEOUT_MS = 45_000
const MAX_PENDING_ADMISSIONS = 32
const MAX_SEEN_OPERATION_IDS = 512
const WS_CLOSE_ADMISSION_OVERLOADED = 4008
const BATCH_VERSION_RE = /^community:events\.batch\.v(\d+)$/

type PendingAsyncWaiter = {
  requestId: string
  eventType: CommunityWsEvent["type"]
  resolve: (event: CommunityWsEvent) => void
  reject: (error: Error) => void
  cleanup: () => void
}

function resolveStreamUrl(baseUrl: string, token: AlookStreamTokenResult): string {
  if (token.wsUrl) {
    const parsed = new URL(token.wsUrl)
    if (!parsed.searchParams.has("userId")) {
      parsed.searchParams.set("userId", token.userId)
    }
    return parsed.toString()
  }
  const parsed = new URL(baseUrl)
  if (parsed.protocol === "http:") {
    parsed.protocol = "ws:"
  } else if (parsed.protocol === "https:") {
    parsed.protocol = "wss:"
  }
  if (token.wsPort) {
    parsed.port = String(token.wsPort)
  }
  if (parsed.pathname === "/" || parsed.pathname === "") {
    parsed.pathname = "/api/ws/user"
  }
  parsed.searchParams.set("userId", token.userId)
  return parsed.toString()
}

function utf8Length(input: string, maxBytes: number): number {
  if (input.length * 3 <= maxBytes) return input.length
  return new TextEncoder().encode(input).byteLength
}

export function createAlookStream(options: AlookStreamOptions): AlookStream {
  const requestedContract = options.communityContract ?? COMMUNITY_CONTRACT_VERSION
  const clientKind = options.clientKind ?? "sdk"
  const reconnectInitMs = options.reconnectInitMs ?? DEFAULT_RECONNECT_INIT_MS
  const reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
  const tokenTimeoutMs = options.tokenTimeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
  const livenessTimeoutMs = options.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS
  const roomRenewIntervalMs = options.roomRenewIntervalMs ?? DEFAULT_ROOM_RENEW_INTERVAL_MS

  let state: AlookStreamState = "idle"
  let generation = 0
  let socket: WebSocket | null = null
  let authenticatedGeneration: number | null = null
  let hasAuthenticatedBefore = false
  let disconnectedAt: number | null = null
  let lastMessageAt = 0
  let lastRoomRenewPingAt = 0
  let reconnectDelay = reconnectInitMs
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let tokenController: AbortController | null = null
  let tokenTimer: ReturnType<typeof setTimeout> | null = null
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let pingInterval: ReturnType<typeof setInterval> | null = null
  let livenessInterval: ReturnType<typeof setInterval> | null = null
  let paused = false
  let closed = false
  let stoppedByProtocol = false
  let refreshNextToken = false

  const typedHandlers = new Map<CommunityWsEvent["type"], Set<(event: CommunityWsEvent) => void>>()
  const anyHandlers = new Set<AlookAnyEventHandler>()
  const asyncWaiters = new Set<PendingAsyncWaiter>()
  const seenOperationIds = new Set<string>()

  const setState = (next: AlookStreamState) => {
    if (state === next) return
    state = next
    options.onStateChange?.(next)
  }

  const clearTimeoutRef = (timer: ReturnType<typeof setTimeout> | null): null => {
    if (timer !== null) clearTimeout(timer)
    return null
  }

  const clearIntervalRef = (timer: ReturnType<typeof setInterval> | null): null => {
    if (timer !== null) clearInterval(timer)
    return null
  }

  const stopHeartbeat = () => {
    pingInterval = clearIntervalRef(pingInterval)
    livenessInterval = clearIntervalRef(livenessInterval)
  }

  const abortTokenAttempt = () => {
    if (tokenController) {
      tokenController.abort()
      tokenController = null
    }
    tokenTimer = clearTimeoutRef(tokenTimer)
  }

  const retireSocket = (reportDisconnect: boolean) => {
    const ws = socket
    const wasAuthenticated = reportDisconnect && authenticatedGeneration !== null
    socket = null
    if (wasAuthenticated) {
      authenticatedGeneration = null
      disconnectedAt ??= Date.now()
    }
    stopHeartbeat()
    connectTimer = clearTimeoutRef(connectTimer)
    ws?.close()
    if (wasAuthenticated) {
      options.onDisconnect?.()
    }
  }

  const rememberOperationId = (operationId: string): boolean => {
    if (seenOperationIds.has(operationId)) return false
    seenOperationIds.add(operationId)
    if (seenOperationIds.size > MAX_SEEN_OPERATION_IDS) {
      const oldest = seenOperationIds.values().next().value
      if (oldest !== undefined) seenOperationIds.delete(oldest)
    }
    return true
  }

  const dispatchEvent = (event: CommunityWsEvent) => {
    const handlers = typedHandlers.get(event.type)
    if (handlers) {
      for (const handler of [...handlers]) {
        handler(event)
      }
    }
    for (const handler of [...anyHandlers]) {
      handler(event)
    }
    if ("requestId" in event && typeof event.requestId === "string") {
      for (const waiter of [...asyncWaiters]) {
        if (waiter.eventType === event.type && waiter.requestId === event.requestId) {
          waiter.cleanup()
          waiter.resolve(event)
        }
      }
    }
  }

  const scheduleReconnect = (expectedGeneration: number) => {
    if (expectedGeneration !== generation || paused || closed || stoppedByProtocol) return
    const windowMs = Math.min(reconnectDelay, reconnectMaxMs)
    const delayMs = Math.floor(Math.random() * windowMs)
    reconnectDelay = Math.min(windowMs * 2, reconnectMaxMs)
    setState("reconnecting")
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (expectedGeneration !== generation || paused || closed || stoppedByProtocol) return
      void openConnection()
    }, delayMs)
  }

  const startHeartbeat = (ws: WebSocket, expectedGeneration: number) => {
    stopHeartbeat()
    lastMessageAt = Date.now()
    pingInterval = setInterval(() => {
      if (
        paused
        || closed
        || ws !== socket
        || expectedGeneration !== generation
        || authenticatedGeneration !== expectedGeneration
        || ws.readyState !== 1
      ) {
        return
      }
      const now = Date.now()
      if (now - lastRoomRenewPingAt >= roomRenewIntervalMs) {
        lastRoomRenewPingAt = now
        ws.send(JSON.stringify({ type: "connection.ping", nonce: crypto.randomUUID() }))
      } else {
        ws.send("ping")
      }
    }, pingIntervalMs)

    const livenessPollMs = Math.max(100, Math.min(5_000, Math.floor(livenessTimeoutMs / 2)))
    livenessInterval = setInterval(() => {
      if (
        paused
        || closed
        || ws !== socket
        || expectedGeneration !== generation
        || authenticatedGeneration !== expectedGeneration
      ) {
        return
      }
      if (Date.now() - lastMessageAt > livenessTimeoutMs) {
        retireSocket(true)
        scheduleReconnect(expectedGeneration)
      }
    }, livenessPollMs)
  }

  const openConnection = async () => {
    if (paused || closed || stoppedByProtocol) return
    const currentGen = ++generation
    reconnectTimer = clearTimeoutRef(reconnectTimer)
    abortTokenAttempt()
    setState(hasAuthenticatedBefore ? "reconnecting" : "connecting")

    const controller = new AbortController()
    tokenController = controller
    const refresh = refreshNextToken
    refreshNextToken = false

    let tokenResult: AlookStreamTokenResult
    try {
      tokenTimer = setTimeout(() => {
        if (tokenController === controller) {
          controller.abort()
        }
      }, tokenTimeoutMs)
      tokenResult = await options.getToken({ refresh, signal: controller.signal })
    } catch {
      if (currentGen !== generation || paused || closed) return
      scheduleReconnect(currentGen)
      return
    } finally {
      if (tokenController === controller) {
        tokenController = null
        tokenTimer = clearTimeoutRef(tokenTimer)
      }
    }

    if (currentGen !== generation || paused || closed) return

    const WsCtor = options.WebSocket ?? globalThis.WebSocket
    const url = resolveStreamUrl(options.baseUrl, tokenResult)
    let ws: WebSocket
    try {
      retireSocket(true)
      if (currentGen !== generation || paused || closed) return
      ws = new WsCtor(url)
    } catch {
      if (currentGen !== generation || paused || closed) return
      scheduleReconnect(currentGen)
      return
    }

    socket = ws
    let protocolRejection: "reconnect" | "stop" | undefined
    let activeContract: CommunityContract = COMMUNITY_CONTRACT_VERSION
    let admissionChain = Promise.resolve()
    let pendingAdmissions = 0

    const owns = () => ws === socket && currentGen === generation && !paused && !closed

    const rejectContract = (version: unknown) => {
      const peerVersion = typeof version === "number" && Number.isSafeInteger(version) && version > 0
        ? version
        : undefined
      protocolRejection = peerVersion !== undefined && peerVersion < COMMUNITY_CONTRACT_VERSION
        ? "reconnect"
        : "stop"
      if (peerVersion !== undefined && peerVersion > COMMUNITY_CONTRACT_VERSION) {
        options.onSchemaMismatch?.(peerVersion)
      }
      ws.close()
    }

    connectTimer = setTimeout(() => {
      if (!owns()) return
      retireSocket(true)
      scheduleReconnect(currentGen)
    }, connectTimeoutMs)

    ws.onopen = () => {
      if (!owns()) return
      try {
        ws.send(JSON.stringify({
          type: "auth",
          token: tokenResult.token,
          communityContract: requestedContract,
          clientKind,
        }))
      } catch {
        ws.close()
      }
    }

    ws.onmessage = (event) => {
      if (!owns()) return
      lastMessageAt = Date.now()
      if (typeof event.data !== "string") {
        options.onDroppedFrame?.("invalid-json")
        return
      }
      if (event.data === "pong") return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        options.onDroppedFrame?.("invalid-json")
        return
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        options.onDroppedFrame?.("non-object")
        return
      }
      const msg = parsed as Record<string, unknown>
      if (msg.type === "auth.error") {
        rejectContract(msg.communityContract)
        return
      }
      if (typeof msg.type !== "string" || msg.type.length === 0) {
        options.onDroppedFrame?.("missing-type", msg)
        return
      }
      if (msg.type === "connection.pong") {
        if (!isUserWsConnectionPong(msg)) {
          options.onDroppedFrame?.("invalid-payload", msg)
        }
        return
      }
      if (msg.type === "auth.ok") {
        if (authenticatedGeneration === currentGen) {
          options.onDroppedFrame?.("duplicate-auth-ok", msg)
          return
        }
        const confirmed = msg.communityContract
        if (confirmed !== COMMUNITY_CONTRACT_VERSION || confirmed !== requestedContract) {
          options.onDroppedFrame?.("invalid-payload", msg)
          rejectContract(confirmed)
          return
        }
        activeContract = confirmed
        authenticatedGeneration = currentGen
        connectTimer = clearTimeoutRef(connectTimer)
        const isReconnect = hasAuthenticatedBefore
        hasAuthenticatedBefore = true
        const reconnectDurationMs = disconnectedAt === null
          ? 0
          : Math.max(0, Date.now() - disconnectedAt)
        disconnectedAt = null
        reconnectDelay = reconnectInitMs
        lastRoomRenewPingAt = Date.now()
        setState("authenticated")
        startHeartbeat(ws, currentGen)
        options.onAuthenticated?.({ reconnect: isReconnect, reconnectDurationMs })
        return
      }
      if (authenticatedGeneration !== currentGen) {
        options.onDroppedFrame?.("pre-auth-frame", msg)
        return
      }

      const isBatch = isCommunityBrowserEventBatchCandidate(msg)
      const isSingle = isCommunityEventCandidate(msg)
      if (!isBatch && !isSingle) {
        options.onDroppedFrame?.("unknown-community-type", msg)
        return
      }

      const maxBytes = isBatch ? COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES : COMMUNITY_BROWSER_EVENT_MAX_BYTES
      const byteLength = utf8Length(event.data, maxBytes)
      if (byteLength > maxBytes) {
        options.onDroppedFrame?.("oversized", msg)
        return
      }

      if (
        (isBatch && msg.type !== communityBrowserEventBatchType(activeContract))
        || (isSingle && !isBatch && msg.schemaVersion !== activeContract)
      ) {
        options.onDroppedFrame?.("invalid-payload", msg)
        const rawVersion = isBatch
          ? (Number(BATCH_VERSION_RE.exec(msg.type)?.[1]) || msg.schemaVersion)
          : msg.schemaVersion
        rejectContract(rawVersion)
        return
      }

      const admit = async () => {
        if (!owns() || authenticatedGeneration !== currentGen) return
        if (isBatch) {
          const result = await admitCommunityBrowserEventBatch(msg)
          if (!owns() || authenticatedGeneration !== currentGen) return
          if (!result.ok) {
            options.onDroppedFrame?.(result.reason, msg)
            return
          }
          if (!rememberOperationId(result.batch.operationId)) return
          for (const child of result.events) {
            dispatchEvent(child)
          }
          return
        }
        const decoded = decodeCommunityBrowserEvent(msg, activeContract)
        if (!decoded.ok) {
          options.onDroppedFrame?.(decoded.reason, msg)
          return
        }
        dispatchEvent(decoded.event)
      }

      if (isBatch || pendingAdmissions > 0) {
        if (pendingAdmissions >= MAX_PENDING_ADMISSIONS) {
          ws.close(WS_CLOSE_ADMISSION_OVERLOADED, "Community admission overloaded")
          return
        }
        pendingAdmissions += 1
        admissionChain = admissionChain
          .then(admit)
          .catch(() => {
            options.onDroppedFrame?.("invalid-payload", msg)
          })
          .finally(() => {
            pendingAdmissions -= 1
          })
        return
      }

      void admit().catch(() => {
        options.onDroppedFrame?.("invalid-payload", msg)
      })
    }

    ws.onerror = () => {}

    ws.onclose = (closeEvent) => {
      if (ws !== socket || currentGen !== generation) return
      const wasAuthenticated = authenticatedGeneration === currentGen
      socket = null
      if (wasAuthenticated) {
        authenticatedGeneration = null
        disconnectedAt ??= Date.now()
        options.onDisconnect?.()
      }
      stopHeartbeat()
      connectTimer = clearTimeoutRef(connectTimer)
      if (paused || closed) return
      if (!wasAuthenticated && !protocolRejection && closeEvent?.code === 1008 && closeEvent.reason === "Unauthorized") {
        refreshNextToken = true
      }
      if (protocolRejection === "stop") {
        stoppedByProtocol = true
        setState("closed")
        return
      }
      scheduleReconnect(currentGen)
    }
  }

  return {
    connect() {
      if (closed) return
      paused = false
      stoppedByProtocol = false
      if (socket && (socket.readyState === 0 || socket.readyState === 1)) return
      void openConnection()
    },

    disconnect() {
      closed = true
      paused = false
      generation += 1
      abortTokenAttempt()
      reconnectTimer = clearTimeoutRef(reconnectTimer)
      retireSocket(true)
      setState("closed")
      for (const waiter of [...asyncWaiters]) {
        waiter.cleanup()
        waiter.reject(new DOMException("Stream disconnected", "AbortError"))
      }
    },

    pause() {
      if (closed || paused) return
      paused = true
      generation += 1
      abortTokenAttempt()
      reconnectTimer = clearTimeoutRef(reconnectTimer)
      retireSocket(true)
      setState("paused")
    },

    resume() {
      if (closed || !paused) return
      paused = false
      if (stoppedByProtocol) return
      void openConnection()
    },

    getState() {
      return state
    },

    send(frame) {
      if (
        !socket
        || authenticatedGeneration !== generation
        || socket.readyState !== 1
      ) {
        return false
      }
      const payload = typeof frame === "string" ? frame : JSON.stringify(frame)
      socket.send(payload)
      return true
    },

    on(type, handler) {
      let set = typedHandlers.get(type)
      if (!set) {
        set = new Set()
        typedHandlers.set(type, set)
      }
      const wrapped = handler as (event: CommunityWsEvent) => void
      set.add(wrapped)
      return () => {
        set?.delete(wrapped)
      }
    },

    onAny(handler) {
      anyHandlers.add(handler)
      return () => {
        anyHandlers.delete(handler)
      }
    },

    awaitAsyncRequest(requestId, eventType, timeoutMs = DEFAULT_ASYNC_REQUEST_TIMEOUT_MS, signal) {
      if (closed) {
        return Promise.reject(new DOMException("Stream disconnected", "AbortError"))
      }
      if (signal?.aborted) {
        return Promise.reject(new DOMException("Cancelled async request", "AbortError"))
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          cleanup()
          reject(new DOMException("Cancelled async request", "AbortError"))
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(new DOMException(`Timed out waiting for ${eventType}`, "TimeoutError"))
        }, timeoutMs)
        const cleanup = () => {
          clearTimeout(timer)
          signal?.removeEventListener("abort", onAbort)
          asyncWaiters.delete(waiter)
        }
        const waiter: PendingAsyncWaiter = {
          requestId,
          eventType,
          resolve: resolve as (event: CommunityWsEvent) => void,
          reject,
          cleanup,
        }
        asyncWaiters.add(waiter)
        signal?.addEventListener("abort", onAbort, { once: true })
      })
    },
  }
}
