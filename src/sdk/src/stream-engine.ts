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
  reconnectInitMs: 1_000,
  reconnectMaxMs: 30_000,
  heartbeatIntervalMs: 15_000,
  pongTimeoutMs: 5_000,
  livenessIntervalMs: 5_000,
  livenessTimeoutMs: 20_000,
  roomRenewIntervalMs: 10 * 60 * 1_000,
  maxPendingAdmissions: 32,
} as const

export const WEB_WS_DEFAULTS = {
  ...ALOOK_STREAM_DEFAULTS,
  reconnectConnectTimeoutMs: 8_000,
  validationTimeoutMs: 2_500,
  upgradeAuthFallbackMs: 400,
} as const

export type AlookStreamTimings = { -readonly [K in keyof typeof ALOOK_STREAM_DEFAULTS]?: number }
export type WebWsTimings = { -readonly [K in keyof typeof WEB_WS_DEFAULTS]?: number }
export type WebWsPhase = "authenticated" | "reconnecting" | "suspended" | "offline"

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
}

export type StreamEngineErrorContext = AlookStreamErrorContext & {
  async?: boolean
  frame?: Record<string, unknown>
}

export type StreamEngineCredentials = {
  userId: string
  token: string
  wsPort?: number
  sessionTag?: string
}

export type StreamEngineConfig = WebWsTimings & {
  transport: AlookTransport
  baseUrl?: string
  WebSocket?: AlookStreamWebSocketCtor
  getCommunityContract?: () => CommunityContract
  clientKind?: UserWsClientKind | (() => UserWsClientKind)
  resolveCredentials?: (ctx: {
    hasAuthenticatedBefore: boolean
    rejectedSessionTag: string | null
    upgradeAuthUnavailable: boolean
  }) => StreamEngineCredentials | undefined
  acceptCredentials?: (creds: StreamEngineCredentials) => boolean
  resolveUrl?: (creds: StreamEngineCredentials) => string
  isPaused?: () => boolean
  isOffline?: () => boolean
  isActive?: () => boolean
  stopOnCredentialError?: () => boolean
  resolveInactivePhase?: () => Exclude<WebWsPhase, "authenticated">
  onMessage?: (
    msg: Record<string, unknown> & { type: string },
    assertCurrent: (() => void) | undefined,
    communityContract: CommunityContract,
  ) => unknown
  onPhaseChange?: (phase: WebWsPhase) => void
  onAuthenticated?: (info: { isReconnect: boolean; reconnectDurationMs: number }) => void
  onValidated?: (info: { reconnectDurationMs: number | null }) => void
  onDisconnect?: () => void
  onSocketClosed?: () => void
  onClose?: (info: { code?: number; reason?: string; wasAuthenticated: boolean; generation: number }) => void
  onCredentialRejected?: (info: { fromHttp?: boolean; status?: number; reason?: string }) => void
  onContractMismatch?: (peerVersion: number) => void
  onDroppedFrame?: (info: AlookStreamDroppedFrame) => void
  onError?: (error: unknown, context: StreamEngineErrorContext) => void
  onConnectAttemptStart?: (info: { generation: number; isReconnect: boolean; reconnectAttempt: number }) => void
  onConnectAttemptFinish?: (info: {
    generation: number
    outcome: "ok" | "error" | "timeout"
    errorCode?: string
  }) => void
  onConnectAttemptClear?: () => void
  onPreAuthClose?: (info: { generation: number; protocolRejection?: "reconnect" | "stop"; code?: number }) => void
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
const SLEEP_JUMP_GRACE_MS = 5_000
const noop = () => {}

export function deriveDefaultWsUrl(
  baseUrl: string,
  creds: Pick<StreamEngineCredentials, "userId" | "wsPort">,
): string {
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
  const num = <K extends keyof typeof WEB_WS_DEFAULTS>(k: K) => cfg[k] ?? WEB_WS_DEFAULTS[k]
  const timers: Record<
    "reconnect" | "token" | "connect" | "upgradeFallback" | "pong",
    ReturnType<typeof setTimeout> | null
  > = {
    reconnect: null,
    token: null,
    connect: null,
    upgradeFallback: null,
    pong: null,
  }
  const intervals: Record<"ping" | "liveness", ReturnType<typeof setInterval> | null> = {
    ping: null,
    liveness: null,
  }

  let socket: AlookStreamSocketLike | null = null
  let wsOpenCode = 1
  let wsConnectingCode = 0
  let reconnectDelay = num("reconnectInitMs")
  let reconnectAttempt = 0
  let lastPhase: WebWsPhase | null = null
  let pendingToken: { controller: AbortController; generation: number } | null = null
  let connectStartedAt = 0
  let wsOpened = false
  let activeConnectTimeoutMs = num("connectTimeoutMs")
  let hasAuthenticatedBefore = false
  let authenticatedGeneration: number | null = null
  let disconnectedAt: number | null = null
  let lastMessageAt = 0
  let lastRoomRenewPingAt = 0
  let connectionGeneration = 0
  let validation: {
    ws: AlookStreamSocketLike
    generation: number
    nonce: string
    timeout: ReturnType<typeof setTimeout>
  } | null = null
  let rejectedSessionTag: string | null = null
  let upgradeAuthUnavailable = false
  let refreshUsed = false
  let credentialStopped = false

  const isOffline = () => Boolean(cfg.isOffline?.())
  const isPaused = () => Boolean(cfg.isPaused?.() || isOffline())
  const isActive = () => cfg.isActive?.() ?? true
  const stopOnCredError = () => cfg.stopOnCredentialError?.() ?? true
  const inactivePhase = (): Exclude<WebWsPhase, "authenticated"> => (
    cfg.resolveInactivePhase?.() ?? (isOffline() ? "offline" : isPaused() ? "suspended" : "reconnecting")
  )
  const owns = (ws: AlookStreamSocketLike, gen: number) => ws === socket && gen === connectionGeneration && isActive()
  const isGenStale = (gen: number) => gen !== connectionGeneration || isOffline() || !isActive()
  const ownsAuth = (ws: AlookStreamSocketLike, gen: number) => (
    owns(ws, gen) && authenticatedGeneration === gen && ws.readyState === wsOpenCode
  )

  const clearT = (k: keyof typeof timers) => {
    if (timers[k] === null) return
    clearTimeout(timers[k])
    timers[k] = null
  }

  const stopHeartbeat = () => {
    clearT("pong")
    for (const k of ["ping", "liveness"] as const) {
      if (intervals[k] !== null) clearInterval(intervals[k])
      intervals[k] = null
    }
  }

  const clearValidation = () => {
    if (!validation) return
    clearTimeout(validation.timeout)
    validation = null
  }

  const abortPendingToken = () => {
    if (pendingToken) pendingToken.controller.abort()
    pendingToken = null
    clearT("token")
  }

  const clearUpgradeFallback = (gen?: number) => {
    clearT("upgradeFallback")
    if (gen === undefined || pendingToken?.generation === gen) abortPendingToken()
  }

  const stopPending = () => {
    clearValidation()
    stopHeartbeat()
    clearT("reconnect")
    clearUpgradeFallback()
  }

  const invalidateGeneration = () => {
    connectionGeneration += 1
    cfg.onConnectAttemptClear?.()
  }

  const publishPhase = (phase: WebWsPhase) => {
    if (lastPhase === phase) return
    lastPhase = phase
    cfg.onPhaseChange?.(phase)
  }

  const retireSocket = (reportDisconnect: boolean) => {
    const ws = socket
    const disconnected = reportDisconnect && authenticatedGeneration !== null
    socket = null
    wsOpened = false
    authenticatedGeneration = null
    clearValidation()
    stopHeartbeat()
    clearT("connect")
    clearUpgradeFallback(connectionGeneration)
    cfg.onSocketClosed?.()
    if (disconnected) disconnectedAt ??= Date.now()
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
    clearT("reconnect")
    const maxMs = num("reconnectMaxMs")
    const windowMs = Math.min(reconnectDelay, maxMs)
    reconnectDelay = Math.min(windowMs * 2, maxMs)
    timers.reconnect = setTimeout(() => {
      timers.reconnect = null
      if (gen === connectionGeneration && !isPaused()) connect()
    }, Math.floor(Math.random() * windowMs))
  }

  const recoverTimedOut = (ws: AlookStreamSocketLike, gen: number, immediate = false) => {
    if (!owns(ws, gen)) return
    retireSocket(true)
    if (gen !== connectionGeneration || !isActive()) return
    publishPhase(cfg.isPaused?.() ? "suspended" : "reconnecting")
    if (gen !== connectionGeneration || !isActive()) return
    if (immediate && !credentialStopped && !isPaused()) {
      reconnectDelay = num("reconnectInitMs")
      connect()
      return
    }
    scheduleReconnect(gen)
  }

  const armConnectTimer = (
    ws: AlookStreamSocketLike,
    gen: number,
    delayMs: number,
    budgetMs: number,
  ) => {
    clearT("connect")
    activeConnectTimeoutMs = budgetMs
    timers.connect = setTimeout(() => {
      if (!owns(ws, gen)) return
      if (Date.now() - connectStartedAt > budgetMs + SLEEP_JUMP_GRACE_MS) {
        cfg.onConnectAttemptClear?.()
        reconnectAttempt = 0
        recoverTimedOut(ws, gen, true)
        return
      }
      const errorCode = wsOpened ? "auth_timeout" : "connect_timeout"
      cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "timeout", errorCode })
      reconnectAttempt += 1
      recoverTimedOut(ws, gen, false)
    }, delayMs)
  }

  const armPongTimeout = (ws: AlookStreamSocketLike, gen: number) => {
    if (timers.pong !== null) return
    const pongMs = num("pongTimeoutMs")
    if (pongMs <= 0) return
    timers.pong = setTimeout(() => {
      timers.pong = null
      if (!isPaused() && ownsAuth(ws, gen)) recoverTimedOut(ws, gen)
    }, pongMs)
  }

  const startHeartbeat = (ws: AlookStreamSocketLike, gen: number) => {
    stopHeartbeat()
    if (isPaused() || !ownsAuth(ws, gen)) return
    lastMessageAt = Date.now()
    intervals.ping = setInterval(() => {
      if (isPaused() || !ownsAuth(ws, gen)) return
      const now = Date.now()
      try {
        if (now - lastRoomRenewPingAt >= num("roomRenewIntervalMs")) {
          lastRoomRenewPingAt = now
          ws.send(JSON.stringify({ type: "connection.ping", nonce: crypto.randomUUID() }))
        } else {
          ws.send("ping")
        }
        armPongTimeout(ws, gen)
      } catch (err) {
        cfg.onError?.(err, { phase: "send" })
      }
    }, num("heartbeatIntervalMs"))
    intervals.liveness = setInterval(() => {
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

  const handleConnectionPong = (ws: AlookStreamSocketLike, gen: number, msg: Record<string, unknown>) => {
    const matched = isUserWsConnectionPong(msg)
      && validation?.ws === ws
      && validation.generation === gen
      && validation.nonce === msg.nonce
      && authenticatedGeneration === gen
    if (!matched) return
    const prev = disconnectedAt
    clearValidation()
    publishPhase("authenticated")
    if (isOffline() || !ownsAuth(ws, gen)) return
    const ms = prev === null ? null : Math.max(0, Date.now() - prev)
    if (prev !== null) disconnectedAt = null
    cfg.onValidated?.({ reconnectDurationMs: ms })
    if (!isOffline() && ownsAuth(ws, gen)) startHeartbeat(ws, gen)
  }

  const handleAuthOk = (
    ws: AlookStreamSocketLike,
    gen: number,
    msg: Record<string, unknown>,
    requestedContract: CommunityContract,
    rejectContract: (version: unknown) => void,
    authSessionTag?: string,
  ): CommunityContract | null => {
    if (authenticatedGeneration === gen) {
      cfg.onDroppedFrame?.({ reason: "duplicate-auth-ok", frame: msg })
      return null
    }
    const confirmed = msg.communityContract
    if (confirmed !== COMMUNITY_CONTRACT_VERSION || confirmed !== requestedContract) {
      cfg.onDroppedFrame?.({ reason: "invalid-payload", frame: msg })
      rejectContract(confirmed)
      return null
    }
    authenticatedGeneration = gen
    clearUpgradeFallback(gen)
    upgradeAuthUnavailable = false
    if (authSessionTag && rejectedSessionTag === authSessionTag) rejectedSessionTag = null
    cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "ok" })
    clearT("connect")
    const isReconnect = hasAuthenticatedBefore
    hasAuthenticatedBefore = true
    const reconnectDurationMs = disconnectedAt === null ? 0 : Math.max(0, Date.now() - disconnectedAt)
    disconnectedAt = null
    publishPhase("authenticated")
    if (!ownsAuth(ws, gen) || isOffline()) return confirmed
    cfg.onAuthenticated?.({ isReconnect, reconnectDurationMs })
    if (!ownsAuth(ws, gen) || isOffline()) return confirmed
    reconnectDelay = num("reconnectInitMs")
    reconnectAttempt = 0
    lastRoomRenewPingAt = Date.now()
    startHeartbeat(ws, gen)
    return confirmed
  }

  const attachSocketHandlers = (
    ws: AlookStreamSocketLike,
    gen: number,
    creds: StreamEngineCredentials,
    requestedContract: CommunityContract,
  ) => {
    let protocolRejection: "reconnect" | "stop" | undefined
    let communityContract: CommunityContract = COMMUNITY_CONTRACT_VERSION
    let activeSessionTag = creds.sessionTag
    const queue = createAdmissionQueue(num("maxPendingAdmissions"), () => {
      ws.close(WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED, "Community admission overloaded")
    })

    const rejectContract = (version: unknown) => {
      const peerVersion = parsePeerContractVersion(version)
      protocolRejection = peerVersion !== undefined && peerVersion < COMMUNITY_CONTRACT_VERSION ? "reconnect" : "stop"
      if (peerVersion !== undefined && peerVersion > COMMUNITY_CONTRACT_VERSION) cfg.onContractMismatch?.(peerVersion)
      ws.close()
    }

    const sendAuthFrame = (token: string) => {
      const kind = typeof cfg.clientKind === "function" ? cfg.clientKind() : cfg.clientKind
      try {
        ws.send(JSON.stringify({
          type: "auth",
          token,
          communityContract: requestedContract,
          ...(kind ? { clientKind: kind } : {}),
        }))
      } catch {
        ws.close()
      }
    }

    ws.onopen = () => {
      if (!owns(ws, gen)) return
      if (isOffline()) return ws.close()
      wsOpened = true
      const fullConnectMs = num("connectTimeoutMs")
      if (activeConnectTimeoutMs < fullConnectMs && authenticatedGeneration !== gen) {
        const elapsedMs = Math.max(0, Date.now() - connectStartedAt)
        const authFloorMs = Math.min(fullConnectMs, num("reconnectConnectTimeoutMs"))
        const remainingMs = Math.max(authFloorMs, fullConnectMs - elapsedMs)
        armConnectTimer(ws, gen, remainingMs, elapsedMs + remainingMs)
      }
      if (creds.token) return sendAuthFrame(creds.token)
      clearT("upgradeFallback")
      timers.upgradeFallback = setTimeout(() => {
        timers.upgradeFallback = null
        if (!owns(ws, gen) || authenticatedGeneration === gen || isOffline()) return
        upgradeAuthUnavailable = true
        void fetchWsCredentials(gen, (token) => {
          if (!owns(ws, gen) || authenticatedGeneration === gen || ws.readyState !== wsOpenCode) return
          activeSessionTag = undefined
          sendAuthFrame(token)
        })
      }, num("upgradeAuthFallbackMs"))
    }

    ws.onmessage = (event) => {
      if (!owns(ws, gen) || isOffline()) return
      lastMessageAt = Date.now()
      clearT("pong")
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
        handleConnectionPong(ws, gen, parsed.msg)
        return
      }
      if (parsed.kind === "auth.ok") {
        const confirmed = handleAuthOk(ws, gen, parsed.msg, requestedContract, rejectContract, activeSessionTag)
        if (confirmed !== null) communityContract = confirmed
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
      const onErr = (err: unknown, isAsync: boolean) => {
        cfg.onError?.(err, { phase: "listener", async: isAsync, eventType: sanitizeEventType(msg.type), frame: msg })
      }

      if (check.isBatch || queue.size > 0) {
        queue.enqueue(async () => {
          if (!isRetired()) await cfg.onMessage?.(msg, assertCurrent, communityContract)
        }, (err) => onErr(err, true))
        return
      }
      try {
        const res = cfg.onMessage?.(msg, undefined, communityContract)
        if (isPromiseLike(res)) void Promise.resolve(res).catch((err) => onErr(err, true))
      } catch (err) {
        onErr(err, false)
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
      wsOpened = false
      detachSocket(ws)
      stopHeartbeat()
      clearT("connect")
      clearUpgradeFallback(gen)

      if (wasAuthenticated) {
        authenticatedGeneration = null
        cfg.onSocketClosed?.()
        disconnectedAt ??= Date.now()
        cfg.onDisconnect?.()
        if (gen !== connectionGeneration) return
      } else {
        reconnectAttempt += 1
        cfg.onPreAuthClose?.({ generation: gen, protocolRejection, code: event?.code })
        const credRejected = stopOnCredError()
          && !protocolRejection
          && event?.code === 1008
          && event.reason === "Unauthorized"
        if (credRejected) {
          if (activeSessionTag) rejectedSessionTag = activeSessionTag
          else stopCredentialRetry({ reason: event.reason })
        }
      }

      publishPhase(inactivePhase())
      if (gen !== connectionGeneration) return
      if (protocolRejection === "stop") {
        credentialStopped = true
        return
      }
      if (failedValidation && !isPaused()) {
        reconnectDelay = num("reconnectInitMs")
        connect()
      } else {
        scheduleReconnect(gen)
      }
    }
  }

  const openSocket = (gen: number, creds: StreamEngineCredentials) => {
    if (isGenStale(gen)) return
    let ws: AlookStreamSocketLike
    try {
      retireSocket(true)
      if (isGenStale(gen)) return
      const Ctor = resolveWsCtor(cfg.WebSocket)
      wsOpenCode = Ctor.OPEN ?? 1
      wsConnectingCode = Ctor.CONNECTING ?? 0
      ws = new Ctor(cfg.resolveUrl ? cfg.resolveUrl(creds) : deriveDefaultWsUrl(cfg.baseUrl ?? "", creds))
    } catch (err) {
      if (gen !== connectionGeneration) return
      cfg.onError?.(err, { phase: "socket" })
      cfg.onConnectAttemptFinish?.({ generation: gen, outcome: "error", errorCode: "ws_create_failed" })
      reconnectAttempt += 1
      scheduleReconnect(gen)
      return
    }

    const connectMs = num("connectTimeoutMs")
    const isFirstReconnect = hasAuthenticatedBefore && reconnectAttempt === 0
    const effectiveTimeoutMs = isFirstReconnect
      ? Math.min(num("reconnectConnectTimeoutMs"), connectMs)
      : connectMs
    socket = ws
    wsOpened = false
    connectStartedAt = Date.now()
    armConnectTimer(ws, gen, effectiveTimeoutMs, effectiveTimeoutMs)

    attachSocketHandlers(ws, gen, creds, cfg.getCommunityContract?.() ?? COMMUNITY_CONTRACT_VERSION)
  }

  const fetchWsCredentials = async (gen: number, deliverToOpenSocket?: (token: string) => void) => {
    const controller = new AbortController()
    const attempt = { controller, generation: gen }
    pendingToken = attempt
    let timedOut = false
    const failTokenFetch = (outcome: "error" | "timeout", errorCode: string, retry = true) => {
      cfg.onConnectAttemptFinish?.({ generation: gen, outcome, errorCode })
      if (!retry) return
      if (deliverToOpenSocket) retireSocket(true)
      scheduleReconnect(gen)
    }

    timers.token = setTimeout(() => {
      if (pendingToken !== attempt) return
      timedOut = true
      pendingToken = null
      timers.token = null
      controller.abort()
      failTokenFetch("timeout", "token_timeout")
    }, num("tokenTimeoutMs"))

    const refresh = !deliverToOpenSocket && Boolean(rejectedSessionTag) && !refreshUsed
    if (refresh) refreshUsed = true
    const stale = () => pendingToken !== attempt || isGenStale(gen)

    try {
      const res = await cfg.transport.fetchRaw("/api/ws/token", {
        signal: controller.signal,
        ...(refresh ? { query: { refresh: 1 } } : {}),
      })
      if (stale()) return
      if (!res.ok) {
        cfg.onError?.(new Error(`WS token HTTP ${res.status}`), { phase: "token", status: res.status })
        const stop = stopOnCredError() && (res.status === 401 || res.status === 403)
        failTokenFetch("error", `http_${res.status}`, !stop)
        if (stop) stopCredentialRetry({ fromHttp: true, status: res.status })
        return
      }
      const body = await res.json() as StreamEngineCredentials
      if (stale()) return
      if (cfg.acceptCredentials && !cfg.acceptCredentials(body)) {
        failTokenFetch("error", "viewer_mismatch", false)
        stopCredentialRetry({ reason: "viewer_mismatch" })
        return
      }
      clearT("token")
      pendingToken = null
      if (deliverToOpenSocket) deliverToOpenSocket(body.token)
      else openSocket(gen, body)
    } catch (err) {
      if (stale() || controller.signal.aborted || timedOut) return
      cfg.onError?.(err, { phase: "token" })
      failTokenFetch("error", "token_fetch_failed")
    } finally {
      if (pendingToken === attempt) {
        clearT("token")
        pendingToken = null
      }
    }
  }

  const connect = () => {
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
    cfg.onConnectAttemptStart?.({ generation: gen, isReconnect: hasAuthenticatedBefore, reconnectAttempt })
    clearT("reconnect")

    const fast = cfg.resolveCredentials?.({ hasAuthenticatedBefore, rejectedSessionTag, upgradeAuthUnavailable })
    if (fast) openSocket(gen, fast)
    else void fetchWsCredentials(gen)
  }

  const resetCredentials = (options?: { stopped?: boolean; keepRejected?: boolean }) => {
    if (!options?.keepRejected) {
      rejectedSessionTag = null
      upgradeAuthUnavailable = false
    }
    refreshUsed = false
    credentialStopped = Boolean(options?.stopped)
  }

  const invalidateAndRetire = (reportDisconnect = true) => {
    invalidateGeneration()
    stopPending()
    clearT("connect")
    retireSocket(reportDisconnect)
  }

  return {
    start: connect,
    close: () => {
      invalidateAndRetire(false)
      lastPhase = null
    },
    pause: (options?: {
      retireSocket?: boolean
      markDisconnected?: boolean
      phase?: Exclude<WebWsPhase, "authenticated">
    }) => {
      const retire = Boolean(options?.retireSocket)
      const phase = options?.phase ?? inactivePhase()
      if (options?.markDisconnected) {
        stopPending()
        if (socket && ownsAuth(socket, connectionGeneration)) disconnectedAt ??= Date.now()
        else {
          invalidateGeneration()
          retireSocket(true)
        }
        publishPhase(phase)
        return
      }
      clearValidation()
      stopHeartbeat()
      clearT("reconnect")
      publishPhase(phase)
      if (!retire && authenticatedGeneration === connectionGeneration && socket?.readyState === wsOpenCode) return
      invalidateGeneration()
      abortPendingToken()
      retireSocket(retire)
    },
    reconnect: (options?: {
      resetBackoff?: boolean
      keepRejectedCredential?: boolean
      clearCredentialRetry?: boolean
    }) => {
      if (options?.clearCredentialRetry) resetCredentials()
      else if (options?.keepRejectedCredential) resetCredentials({ keepRejected: true })
      if (options?.resetBackoff) {
        reconnectDelay = num("reconnectInitMs")
        reconnectAttempt = 0
      }
      const gen = connectionGeneration
      stopPending()
      retireSocket(true)
      if (gen !== connectionGeneration || !isActive()) return
      if (isPaused()) {
        connectionGeneration += 1
        publishPhase(inactivePhase())
        return
      }
      connect()
    },
    resetAccount: () => {
      resetCredentials()
      hasAuthenticatedBefore = false
      authenticatedGeneration = null
      disconnectedAt = null
      reconnectDelay = num("reconnectInitMs")
      reconnectAttempt = 0
    },
    resetCredentials,
    invalidateAndRetire,
    validateConnection: () => {
      if (socket && ownsAuth(socket, connectionGeneration)) validateSocket(socket, connectionGeneration)
    },
    sendPayload: (data: object | string, requireAuth: boolean): boolean => {
      if (isOffline() || !isActive() || socket?.readyState !== wsOpenCode) return false
      if (requireAuth && authenticatedGeneration !== connectionGeneration) return false
      try {
        const payload = typeof data === "string"
          ? data
          : JSON.stringify(
            isCommunityEventCandidate(data) ? { ...data, schemaVersion: COMMUNITY_CONTRACT_VERSION } : data,
          )
        socket.send(payload)
        return true
      } catch (err) {
        cfg.onError?.(err, { phase: "send" })
        return false
      }
    },
    publishPhase,
    getPhase: () => lastPhase,
    isAuthenticated: () => Boolean(socket && ownsAuth(socket, connectionGeneration) && !isOffline()),
    getStatus: () => {
      const ws = socket
      const gen = connectionGeneration
      return {
        generation: gen,
        isAuthenticated: authenticatedGeneration === gen && ws?.readyState === wsOpenCode && isActive() && !isOffline(),
        isValidating: Boolean(validation),
        hasPendingToken: Boolean(pendingToken),
        hasActiveSocket: Boolean(ws),
        isAwaitingAuth: Boolean(
          ws
          && (ws.readyState === wsConnectingCode || ws.readyState === wsOpenCode)
          && authenticatedGeneration !== gen
          && Date.now() - connectStartedAt <= activeConnectTimeoutMs,
        ),
      }
    },
  }
}
