import {
  COMMUNITY_CONTRACT_VERSION,
  isCommunityEventCandidate,
  WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED,
  type CommunityBrowserEventFailureReason,
  type CommunityContract,
} from "@alook/shared/community-contract"
import { isUserWsConnectionPong, type UserWsClientKind } from "@alook/shared/user-ws-validation"
import {
  checkCommunityFrame,
  createAdmissionQueue,
  isPromiseLike,
  parsePeerContractVersion,
  parseStreamFrame,
  sanitizeEventType,
} from "./stream-frame"
import type { AlookTransport } from "./transport"

export const ALOOK_STREAM_DEFAULTS = {
  tokenTimeoutMs: 10_000,
  connectTimeoutMs: 10_000,
  validationTimeoutMs: 2_500,
  reconnectInitMs: 1_000,
  reconnectMaxMs: 30_000,
  heartbeatIntervalMs: 25_000,
  livenessIntervalMs: 5_000,
  livenessTimeoutMs: 30_000,
  roomRenewIntervalMs: 10 * 60 * 1_000,
  maxPendingAdmissions: 32,
} as const

export type AlookStreamTimings = { -readonly [K in keyof typeof ALOOK_STREAM_DEFAULTS]?: number }
export type AlookStreamPhase = "authenticated" | "reconnecting" | "suspended" | "offline"

export type AlookStreamSocketLike = {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
}

export type AlookStreamWebSocketCtor = {
  new (url: string): AlookStreamSocketLike
  readonly CONNECTING?: number
  readonly OPEN?: number
}

export type AlookStreamDroppedFrame = {
  reason: CommunityBrowserEventFailureReason
  frame?: Record<string, unknown>
  byteCount?: number
}

export type AlookStreamErrorContext = {
  phase: "token" | "socket" | "listener" | "send"
  status?: number
  eventType?: string
  async?: boolean
  frame?: Record<string, unknown>
}

export type StreamEngineCredentials = {
  userId: string
  token: string
  wsPort?: number
  sessionTag?: string
}

export type StreamEngineConfig = AlookStreamTimings & {
  transport: AlookTransport
  baseUrl?: string
  WebSocket?: AlookStreamWebSocketCtor
  getCommunityContract?: () => CommunityContract
  clientKind?: UserWsClientKind | (() => UserWsClientKind)
  resolveCredentials?: (ctx: {
    hasAuthenticatedBefore: boolean
    rejectedSessionTag: string | null
  }) => StreamEngineCredentials | undefined
  acceptCredentials?: (creds: StreamEngineCredentials) => boolean
  resolveUrl?: (creds: StreamEngineCredentials) => string
  isPaused?: () => boolean
  isOffline?: () => boolean
  isActive?: () => boolean
  stopOnCredentialError?: () => boolean
  resolveInactivePhase?: () => Exclude<AlookStreamPhase, "authenticated">
  onMessage?: (
    msg: Record<string, unknown> & { type: string },
    assertCurrent: (() => void) | undefined,
    communityContract: CommunityContract,
  ) => unknown
  onPhaseChange?: (phase: AlookStreamPhase) => void
  onAuthenticated?: (info: { isReconnect: boolean; reconnectDurationMs: number }) => void
  onValidated?: (info: { reconnectDurationMs: number | null }) => void
  onDisconnect?: () => void
  onSocketClosed?: () => void
  onClose?: (info: { code?: number; reason?: string; wasAuthenticated: boolean; generation: number }) => void
  onCredentialRejected?: (info: { fromHttp?: boolean; status?: number; reason?: string }) => void
  onContractMismatch?: (peerVersion: number) => void
  onDroppedFrame?: (info: AlookStreamDroppedFrame) => void
  onError?: (error: unknown, context: AlookStreamErrorContext) => void
  onConnectAttemptStart?: (info: { generation: number; isReconnect: boolean }) => void
  onConnectAttemptFinish?: (info: {
    generation: number
    outcome: "ok" | "error" | "timeout"
    errorCode?: string
  }) => void
  onConnectAttemptClear?: () => void
  onPreAuthClose?: (info: { generation: number; protocolRejection?: "reconnect" | "stop"; code?: number }) => void
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
const noop = () => {}

export function deriveDefaultWsUrl(baseUrl: string, creds: Pick<StreamEngineCredentials, "userId" | "wsPort">): string {
  const url = new URL(baseUrl)
  if (url.protocol === "http:") url.protocol = "ws:"
  else if (url.protocol === "https:") url.protocol = "wss:"
  if (creds.wsPort && Number.isSafeInteger(creds.wsPort) && LOCAL_HOSTS.has(url.hostname)) {
    url.port = String(creds.wsPort)
  }
  url.pathname = "/api/ws/user"
  url.search = ""
  url.searchParams.set("userId", creds.userId)
  return url.toString()
}

export function resolveWsCtor(custom?: AlookStreamWebSocketCtor): AlookStreamWebSocketCtor {
  const ctor = custom ?? (globalThis as { WebSocket?: AlookStreamWebSocketCtor }).WebSocket
  if (!ctor) throw new Error("WebSocket implementation is unavailable")
  return ctor
}

const detachSocket = (ws: AlookStreamSocketLike) => {
  ws.onopen = null
  ws.onmessage = null
  ws.onclose = null
  ws.onerror = noop
}

export function createStreamEngine(cfg: StreamEngineConfig) {
  const num = <K extends keyof typeof ALOOK_STREAM_DEFAULTS>(k: K) => cfg[k] ?? ALOOK_STREAM_DEFAULTS[k]

  let socket: AlookStreamSocketLike | null = null
  let wsOpenCode = 1
  let wsConnectingCode = 0
  let reconnectDelay = num("reconnectInitMs")
  let lastPhase: AlookStreamPhase | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pendingToken: { controller: AbortController; generation: number } | null = null
  let tokenTimeout: ReturnType<typeof setTimeout> | null = null
  let connectTimeout: ReturnType<typeof setTimeout> | null = null
  let connectStartedAt = 0
  let hasAuthenticatedBefore = false
  let authenticatedGeneration: number | null = null
  let disconnectedAt: number | null = null
  let lastMessageAt = 0
  let lastRoomRenewPingAt = 0
  let pingInterval: ReturnType<typeof setInterval> | null = null
  let livenessInterval: ReturnType<typeof setInterval> | null = null
  let connectionGeneration = 0
  let validation: {
    ws: AlookStreamSocketLike
    generation: number
    nonce: string
    timeout: ReturnType<typeof setTimeout>
  } | null = null
  let rejectedSessionTag: string | null = null
  let refreshUsed = false
  let credentialStopped = false

  const isOffline = () => Boolean(cfg.isOffline?.())
  const isPaused = () => Boolean(cfg.isPaused?.() || isOffline())
  const isActive = () => cfg.isActive?.() ?? true
  const stopOnCredError = () => cfg.stopOnCredentialError?.() ?? true
  const inactivePhase = (): Exclude<AlookStreamPhase, "authenticated"> => (
    cfg.resolveInactivePhase?.() ?? (isOffline() ? "offline" : isPaused() ? "suspended" : "reconnecting")
  )
  const owns = (ws: AlookStreamSocketLike, gen: number) => ws === socket && gen === connectionGeneration && isActive()
  const ownsAuth = (ws: AlookStreamSocketLike, gen: number) => (
    owns(ws, gen) && authenticatedGeneration === gen && ws.readyState === wsOpenCode
  )

  const publishPhase = (phase: AlookStreamPhase) => {
    if (lastPhase === phase) return
    lastPhase = phase
    cfg.onPhaseChange?.(phase)
  }

  const clearValidation = () => {
    if (!validation) return
    clearTimeout(validation.timeout)
    validation = null
  }

  const abortPendingToken = () => {
    if (pendingToken) {
      pendingToken.controller.abort()
      pendingToken = null
    }
    if (tokenTimeout !== null) {
      clearTimeout(tokenTimeout)
      tokenTimeout = null
    }
  }

  const stopHeartbeat = () => {
    if (pingInterval !== null) {
      clearInterval(pingInterval)
      pingInterval = null
    }
    if (livenessInterval !== null) {
      clearInterval(livenessInterval)
      livenessInterval = null
    }
  }

  const clearReconnectTimer = () => {
    if (reconnectTimer === null) return
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  const clearConnectTimeout = () => {
    if (connectTimeout === null) return
    clearTimeout(connectTimeout)
    connectTimeout = null
  }

  const invalidateGeneration = () => {
    connectionGeneration += 1
    cfg.onConnectAttemptClear?.()
  }

  const stopPending = () => {
    clearValidation()
    stopHeartbeat()
    clearReconnectTimer()
    abortPendingToken()
  }

  const retireSocket = (reportDisconnect: boolean) => {
    const ws = socket
    const disconnected = reportDisconnect && authenticatedGeneration !== null
    socket = null
    authenticatedGeneration = null
    clearValidation()
    cfg.onSocketClosed?.()
    if (disconnected) disconnectedAt ??= Date.now()
    stopHeartbeat()
    clearConnectTimeout()
    if (ws) {
      detachSocket(ws)
      ws.close()
    }
    if (disconnected) cfg.onDisconnect?.()
  }

  const stopCredentialRetry = (info: { fromHttp?: boolean; status?: number; reason?: string }) => {
    credentialStopped = true
    retireSocket(true)
    cfg.onCredentialRejected?.(info)
  }

  const scheduleReconnect = (gen: number) => {
    if (gen !== connectionGeneration || credentialStopped || !isActive() || isPaused()) return
    const maxMs = num("reconnectMaxMs")
    const windowMs = Math.min(reconnectDelay, maxMs)
    const delayMs = Math.floor(Math.random() * windowMs)
    reconnectDelay = Math.min(windowMs * 2, maxMs)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (gen === connectionGeneration && !isPaused()) void connect()
    }, delayMs)
  }

  const recoverTimedOut = (ws: AlookStreamSocketLike, gen: number, immediate = false) => {
    if (!owns(ws, gen)) return
    retireSocket(true)
    if (gen !== connectionGeneration || !isActive()) return
    publishPhase(cfg.isPaused?.() ? "suspended" : "reconnecting")
    if (gen !== connectionGeneration || !isActive()) return
    if (immediate && !credentialStopped && !isPaused()) {
      reconnectDelay = num("reconnectInitMs")
      void connect()
      return
    }
    scheduleReconnect(gen)
  }

  const startHeartbeat = (ws: AlookStreamSocketLike, gen: number) => {
    stopHeartbeat()
    if (isPaused() || !ownsAuth(ws, gen)) return
    lastMessageAt = Date.now()

    pingInterval = setInterval(() => {
      if (isPaused() || !ownsAuth(ws, gen)) return
      const now = Date.now()
      try {
        if (now - lastRoomRenewPingAt >= num("roomRenewIntervalMs")) {
          lastRoomRenewPingAt = now
          ws.send(JSON.stringify({ type: "connection.ping", nonce: crypto.randomUUID() }))
        } else {
          ws.send("ping")
        }
      } catch (err) {
        cfg.onError?.(err, { phase: "send" })
      }
    }, num("heartbeatIntervalMs"))

    livenessInterval = setInterval(() => {
      if (!isPaused() && ownsAuth(ws, gen) && Date.now() - lastMessageAt > num("livenessTimeoutMs")) {
        recoverTimedOut(ws, gen)
      }
    }, num("livenessIntervalMs"))
  }

  const failValidation = (ws: AlookStreamSocketLike, gen: number, nonce: string) => {
    if (!validation || validation.ws !== ws || validation.generation !== gen || validation.nonce !== nonce) return
    if (ws === socket && gen === connectionGeneration) recoverTimedOut(ws, gen, true)
  }

  const validateSocket = (ws: AlookStreamSocketLike, gen: number) => {
    if (isPaused() || !ownsAuth(ws, gen)) return
    if (validation?.ws === ws && validation.generation === gen && ws === socket && gen === connectionGeneration) return
    clearValidation()
    stopHeartbeat()
    const nonce = crypto.randomUUID()
    validation = {
      ws,
      generation: gen,
      nonce,
      timeout: setTimeout(() => failValidation(ws, gen, nonce), num("validationTimeoutMs")),
    }
    try {
      ws.send(JSON.stringify({ type: "connection.ping", nonce }))
    } catch {
      failValidation(ws, gen, nonce)
    }
  }

  const handleTokenFailure = (gen: number, status?: number, err?: unknown) => {
    if (status !== undefined) {
      cfg.onError?.(new Error(`WS token HTTP ${status}`), { phase: "token", status })
      cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "error", errorCode: `http_${status}` })
      if (stopOnCredError() && (status === 401 || status === 403)) stopCredentialRetry({ fromHttp: true, status })
      else scheduleReconnect(gen)
      return
    }
    cfg.onError?.(err, { phase: "token" })
    cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "error", errorCode: "token_fetch_failed" })
    scheduleReconnect(gen)
  }

  const attachSocketHandlers = (
    ws: AlookStreamSocketLike,
    gen: number,
    creds: StreamEngineCredentials,
    requestedContract: CommunityContract,
  ) => {
    let protocolRejection: "reconnect" | "stop" | undefined
    let communityContract: CommunityContract = COMMUNITY_CONTRACT_VERSION
    const queue = createAdmissionQueue(num("maxPendingAdmissions"), () => {
      ws.close(WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED, "Community admission overloaded")
    })

    const rejectContract = (version: unknown) => {
      const peerVersion = parsePeerContractVersion(version)
      protocolRejection = peerVersion !== undefined && peerVersion < COMMUNITY_CONTRACT_VERSION ? "reconnect" : "stop"
      if (peerVersion !== undefined && peerVersion > COMMUNITY_CONTRACT_VERSION) cfg.onContractMismatch?.(peerVersion)
      ws.close()
    }

    ws.onopen = () => {
      if (!owns(ws, gen)) return
      if (isOffline()) {
        ws.close()
        return
      }
      const kind = typeof cfg.clientKind === "function" ? cfg.clientKind() : cfg.clientKind
      try {
        ws.send(JSON.stringify({
          type: "auth",
          token: creds.token,
          communityContract: requestedContract,
          ...(kind ? { clientKind: kind } : {}),
        }))
      } catch {
        ws.close()
      }
    }

    ws.onmessage = (event) => {
      if (!owns(ws, gen) || isOffline()) return
      lastMessageAt = Date.now()
      const parsed = parseStreamFrame(event.data)
      if (parsed.kind === "pong") return
      if (parsed.kind === "drop") {
        cfg.onDroppedFrame?.({ reason: parsed.reason, frame: parsed.frame })
        return
      }
      if (parsed.kind === "auth.error") {
        rejectContract(parsed.communityContract)
        return
      }

      if (parsed.kind === "connection.pong") {
        if (
          isUserWsConnectionPong(parsed.msg)
          && validation?.ws === ws
          && validation.generation === gen
          && validation.nonce === parsed.msg.nonce
          && authenticatedGeneration === gen
        ) {
          const prev = disconnectedAt
          clearValidation()
          publishPhase("authenticated")
          if (isOffline() || !ownsAuth(ws, gen)) return
          const ms = prev === null ? null : Math.max(0, Date.now() - prev)
          if (prev !== null) disconnectedAt = null
          cfg.onValidated?.({ reconnectDurationMs: ms })
          if (!isOffline() && ownsAuth(ws, gen)) startHeartbeat(ws, gen)
        }
        return
      }

      if (parsed.kind === "auth.ok") {
        if (authenticatedGeneration === gen) {
          cfg.onDroppedFrame?.({ reason: "duplicate-auth-ok", frame: parsed.msg })
          return
        }
        const confirmed = parsed.msg.communityContract
        if (confirmed !== COMMUNITY_CONTRACT_VERSION || confirmed !== requestedContract) {
          cfg.onDroppedFrame?.({ reason: "invalid-payload", frame: parsed.msg })
          rejectContract(confirmed)
          return
        }
        communityContract = confirmed
        authenticatedGeneration = gen
        cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "ok" })
        clearConnectTimeout()
        const isReconnect = hasAuthenticatedBefore
        hasAuthenticatedBefore = true
        const reconnectDurationMs = disconnectedAt === null ? 0 : Math.max(0, Date.now() - disconnectedAt)
        disconnectedAt = null
        publishPhase("authenticated")
        if (!ownsAuth(ws, gen) || isOffline()) return
        cfg.onAuthenticated?.({ isReconnect, reconnectDurationMs })
        if (!ownsAuth(ws, gen) || isOffline()) return
        reconnectDelay = num("reconnectInitMs")
        lastRoomRenewPingAt = Date.now()
        startHeartbeat(ws, gen)
        return
      }

      if (authenticatedGeneration !== gen) {
        cfg.onDroppedFrame?.({ reason: "pre-auth-frame", frame: parsed.msg })
        return
      }

      const check = checkCommunityFrame(parsed.msg, event.data as string, communityContract)
      if (!check.ok) {
        cfg.onDroppedFrame?.({
          reason: check.reason,
          frame: parsed.msg,
          ...(check.reason === "oversized" ? { byteCount: check.byteCount } : {}),
        })
        if (check.reason === "invalid-payload") rejectContract(check.mismatchVersion)
        return
      }

      const msg = parsed.msg
      const isRetired = () => !ownsAuth(ws, gen) || isOffline()
      const assertCurrent = () => {
        if (isRetired()) throw new DOMException("Retired WebSocket admission", "AbortError")
      }
      const onListenerErr = (err: unknown, isAsync: boolean) => {
        cfg.onError?.(err, { phase: "listener", async: isAsync, eventType: sanitizeEventType(msg.type), frame: msg })
      }

      if (check.isBatch || queue.size > 0) {
        queue.enqueue(async () => {
          if (!isRetired()) await cfg.onMessage?.(msg, assertCurrent, communityContract)
        }, (err) => onListenerErr(err, true))
        return
      }

      try {
        const res = cfg.onMessage?.(msg, undefined, communityContract)
        if (isPromiseLike(res)) void Promise.resolve(res).catch((err) => onListenerErr(err, true))
      } catch (err) {
        onListenerErr(err, false)
      }
    }

    ws.onerror = noop

    ws.onclose = (event) => {
      if (!owns(ws, gen)) return
      const failedValidation = Boolean(validation?.ws === ws && validation.generation === gen)
      if (failedValidation) clearValidation()

      const wasAuthenticated = authenticatedGeneration === gen
      cfg.onClose?.({ code: event?.code, reason: event?.reason, wasAuthenticated, generation: gen })
      socket = null
      detachSocket(ws)

      if (wasAuthenticated) {
        authenticatedGeneration = null
        cfg.onSocketClosed?.()
        disconnectedAt ??= Date.now()
        cfg.onDisconnect?.()
        if (gen !== connectionGeneration) return
      }

      stopHeartbeat()
      clearConnectTimeout()
      if (!wasAuthenticated) cfg.onPreAuthClose?.({ generation: gen, protocolRejection, code: event?.code })
      const credRejected = !wasAuthenticated
        && stopOnCredError()
        && !protocolRejection
        && event?.code === 1008
        && event.reason === "Unauthorized"
      if (credRejected) {
        if (creds.sessionTag) rejectedSessionTag = creds.sessionTag
        else stopCredentialRetry({ reason: event.reason })
      }

      publishPhase(inactivePhase())
      if (gen !== connectionGeneration) return
      if (protocolRejection === "stop") {
        credentialStopped = true
        return
      }
      if (failedValidation && !isPaused()) {
        reconnectDelay = num("reconnectInitMs")
        void connect()
      } else {
        scheduleReconnect(gen)
      }
    }
  }

  const connect = async () => {
    if (credentialStopped || !isActive()) return
    if (isPaused()) {
      publishPhase(inactivePhase())
      return
    }
    if (pendingToken) return

    const prevGen = connectionGeneration
    publishPhase("reconnecting")
    if (pendingToken || prevGen !== connectionGeneration || isPaused() || !isActive()) return

    const gen = prevGen + 1
    connectionGeneration = gen
    cfg.onConnectAttemptStart?.({ generation: gen, isReconnect: hasAuthenticatedBefore })
    clearReconnectTimer()

    const isStale = () => gen !== connectionGeneration || isOffline() || !isActive()
    let creds = cfg.resolveCredentials?.({ hasAuthenticatedBefore, rejectedSessionTag })

    if (!creds) {
      const controller = new AbortController()
      const attempt = { controller, generation: gen }
      pendingToken = attempt
      let timedOut = false
      tokenTimeout = setTimeout(() => {
        if (pendingToken !== attempt) return
        timedOut = true
        pendingToken = null
        tokenTimeout = null
        controller.abort()
        cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "timeout", errorCode: "token_timeout" })
        scheduleReconnect(gen)
      }, num("tokenTimeoutMs"))

      const refresh = Boolean(rejectedSessionTag) && !refreshUsed
      if (refresh) refreshUsed = true
      const stale = () => pendingToken !== attempt || isStale()

      try {
        const res = await cfg.transport.fetchRaw("/api/ws/token", {
          signal: controller.signal,
          ...(refresh ? { query: { refresh: 1 } } : {}),
        })
        if (stale()) return
        if (!res.ok) {
          handleTokenFailure(gen, res.status)
          return
        }
        const body = await res.json() as StreamEngineCredentials
        if (stale()) return
        if (cfg.acceptCredentials && !cfg.acceptCredentials(body)) {
          cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "error", errorCode: "viewer_mismatch" })
          stopCredentialRetry({ reason: "viewer_mismatch" })
          return
        }
        creds = body
      } catch (err) {
        if (stale() || controller.signal.aborted || timedOut) return
        handleTokenFailure(gen, undefined, err)
        return
      } finally {
        if (pendingToken === attempt) {
          if (tokenTimeout !== null) {
            clearTimeout(tokenTimeout)
            tokenTimeout = null
          }
          pendingToken = null
        }
      }
    }
    if (isStale()) return

    let ws: AlookStreamSocketLike
    try {
      retireSocket(true)
      if (isStale()) return
      const Ctor = resolveWsCtor(cfg.WebSocket)
      wsOpenCode = Ctor.OPEN ?? 1
      wsConnectingCode = Ctor.CONNECTING ?? 0
      const url = cfg.resolveUrl ? cfg.resolveUrl(creds) : deriveDefaultWsUrl(cfg.baseUrl ?? "", creds)
      ws = new Ctor(url)
    } catch (err) {
      if (gen !== connectionGeneration) return
      cfg.onError?.(err, { phase: "socket" })
      cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "error", errorCode: "ws_create_failed" })
      scheduleReconnect(gen)
      return
    }

    socket = ws
    connectStartedAt = Date.now()
    connectTimeout = setTimeout(() => {
      if (!owns(ws, gen)) return
      cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "timeout", errorCode: "connect_timeout" })
      recoverTimedOut(ws, gen)
    }, num("connectTimeoutMs"))

    attachSocketHandlers(ws, gen, creds, cfg.getCommunityContract?.() ?? COMMUNITY_CONTRACT_VERSION)
  }

  const resetCredentials = (options?: { stopped?: boolean; keepRejected?: boolean }) => {
    if (!options?.keepRejected) rejectedSessionTag = null
    refreshUsed = false
    credentialStopped = Boolean(options?.stopped)
  }

  const invalidateAndRetire = (reportDisconnect = true) => {
    invalidateGeneration()
    stopPending()
    clearConnectTimeout()
    retireSocket(reportDisconnect)
  }

  const pause = (options?: {
    retireSocket?: boolean
    markDisconnected?: boolean
    phase?: Exclude<AlookStreamPhase, "authenticated">
  }) => {
    const retire = Boolean(options?.retireSocket)
    const phase = options?.phase ?? inactivePhase()
    if (options?.markDisconnected) {
      stopPending()
      if (socket && ownsAuth(socket, connectionGeneration)) {
        disconnectedAt ??= Date.now()
      } else {
        invalidateGeneration()
        retireSocket(true)
      }
      publishPhase(phase)
      return
    }
    clearValidation()
    stopHeartbeat()
    clearReconnectTimer()
    publishPhase(phase)
    if (!retire && authenticatedGeneration === connectionGeneration && socket?.readyState === wsOpenCode) return
    invalidateGeneration()
    abortPendingToken()
    retireSocket(retire)
  }

  const reconnect = (options?: {
    resetBackoff?: boolean
    keepRejectedCredential?: boolean
    clearCredentialRetry?: boolean
  }) => {
    if (options?.clearCredentialRetry) resetCredentials()
    else if (options?.keepRejectedCredential) resetCredentials({ keepRejected: true })
    if (options?.resetBackoff) reconnectDelay = num("reconnectInitMs")
    const gen = connectionGeneration
    stopPending()
    retireSocket(true)
    if (gen !== connectionGeneration || !isActive()) return
    if (isPaused()) {
      connectionGeneration += 1
      publishPhase(inactivePhase())
      return
    }
    void connect()
  }

  const sendPayload = (data: object | string, requireAuth: boolean): boolean => {
    if (isOffline() || !isActive() || socket?.readyState !== wsOpenCode) return false
    if (requireAuth && authenticatedGeneration !== connectionGeneration) return false
    const payload = typeof data === "string"
      ? data
      : JSON.stringify(isCommunityEventCandidate(data) ? { ...data, schemaVersion: COMMUNITY_CONTRACT_VERSION } : data)
    try {
      socket.send(payload)
      return true
    } catch (err) {
      cfg.onError?.(err, { phase: "send" })
      return false
    }
  }

  return {
    start: () => { void connect() },
    close: () => invalidateAndRetire(false),
    pause,
    reconnect,
    resetAccount: () => {
      resetCredentials()
      hasAuthenticatedBefore = false
      authenticatedGeneration = null
      disconnectedAt = null
      reconnectDelay = num("reconnectInitMs")
    },
    resetCredentials,
    invalidateAndRetire,
    validateConnection: () => {
      if (socket && ownsAuth(socket, connectionGeneration)) validateSocket(socket, connectionGeneration)
    },
    sendPayload,
    publishPhase,
    getPhase: () => lastPhase,
    isAuthenticated: () => Boolean(socket && ownsAuth(socket, connectionGeneration) && !isOffline()),
    getStatus: () => {
      const ws = socket
      const gen = connectionGeneration
      return {
        isAuthenticated: authenticatedGeneration === gen && ws?.readyState === wsOpenCode && isActive() && !isOffline(),
        isValidating: Boolean(validation),
        hasPendingToken: Boolean(pendingToken),
        hasActiveSocket: Boolean(ws),
        isAwaitingAuth: Boolean(
          ws
          && (ws.readyState === wsConnectingCode || ws.readyState === wsOpenCode)
          && authenticatedGeneration !== gen
          && Date.now() - connectStartedAt <= num("connectTimeoutMs"),
        ),
      }
    },
  }
}
