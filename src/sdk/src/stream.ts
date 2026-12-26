import {
  COMMUNITY_CONTRACT_VERSION,
  communityBrowserEventBatchType,
  type CommunityContract,
} from "@alook/shared/community-contract"
import {
  COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  isCommunityBrowserEventBatchCandidate,
  isCommunityEventCandidate,
  WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED,
  type CommunityBrowserEventFailureReason,
} from "@alook/shared/community-ws-frame"
import { isUserWsConnectionPong, type UserWsClientKind } from "@alook/shared/user-ws-validation"
import { cookieAuth, createAlookTransport, type AlookTransport } from "./transport"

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

export type AlookStreamPhase = "authenticated" | "reconnecting" | "suspended" | "offline"

export type AlookStreamCredentials = {
  userId: string
  token: string
  wsPort?: number
  credentialId?: string
}

export type AlookStreamMessage = Record<string, unknown> & { type: string }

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

export type AlookStreamCredentialContext = {
  hasAuthenticatedBefore: boolean
  rejectedCredentialId: string | null
}

export type AlookStreamMessageListener = (
  msg: AlookStreamMessage,
  assertCurrent: (() => void) | undefined,
  communityContract: CommunityContract,
) => void | Promise<void>

export type AlookStreamOptions = {
  transport?: AlookTransport
  baseUrl?: string
  WebSocket?: AlookStreamWebSocketCtor
  communityContract?: CommunityContract
  clientKind?: UserWsClientKind | (() => UserWsClientKind)
  resolveCredentials?: (ctx: AlookStreamCredentialContext) => AlookStreamCredentials | undefined
  acceptCredentials?: (creds: AlookStreamCredentials) => boolean
  resolveUrl?: (creds: AlookStreamCredentials) => string
  isPaused?: () => boolean
  isOffline?: () => boolean
  isActive?: () => boolean
  stopOnCredentialError?: () => boolean
  resolveInactivePhase?: () => Exclude<AlookStreamPhase, "authenticated">
  tokenTimeoutMs?: number
  connectTimeoutMs?: number
  validationTimeoutMs?: number
  reconnectInitMs?: number
  reconnectMaxMs?: number
  heartbeatIntervalMs?: number
  livenessIntervalMs?: number
  livenessTimeoutMs?: number
  roomRenewIntervalMs?: number
  maxPendingAdmissions?: number
  onMessage?: AlookStreamMessageListener
  getOnMessage?: () => AlookStreamMessageListener | undefined
  onPhaseChange?: (phase: AlookStreamPhase) => void
  onAuthenticated?: (info: { isReconnect: boolean; reconnectDurationMs: number }) => void
  onValidated?: (info: { reconnectDurationMs: number | null }) => void
  onDisconnect?: () => void
  onClose?: (info: {
    code?: number
    reason?: string
    wasAuthenticated: boolean
    generation: number
    protocolRejection?: "reconnect" | "stop"
  }) => void
  onCredentialRejected?: (info: {
    credentialId?: string
    fromHttp?: boolean
    status?: number
    reason?: string
  }) => void
  onContractMismatch?: (peerVersion: number) => void
  onDroppedFrame?: (info: {
    reason: CommunityBrowserEventFailureReason
    frame?: Record<string, unknown>
    byteCount?: number
  }) => void
  onConnectAttemptStart?: (info: { generation: number; isReconnect: boolean }) => void
  onConnectAttemptFinish?: (info: {
    generation: number
    outcome: "ok" | "error" | "timeout"
    errorCode?: string
  }) => void
  onConnectAttemptClear?: () => void
  onPreAuthClose?: (info: {
    generation: number
    protocolRejection?: "reconnect" | "stop"
    code?: number
  }) => void
}

type PendingValidation = {
  ws: AlookStreamSocketLike
  generation: number
  nonce: string
  timeout: ReturnType<typeof setTimeout>
}

type PendingToken = {
  controller: AbortController
  generation: number
}

const textEncoder = new TextEncoder()
const SAFE_TYPE_RE = /^[a-z0-9_.:-]+$/i
const BATCH_VERSION_RE = /^community:events\.batch\.v(\d+)$/
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer !== null) clearTimeout(timer)
  return null
}

function clearIntervalTimer(timer: ReturnType<typeof setInterval> | null): null {
  if (timer !== null) clearInterval(timer)
  return null
}

function deriveDefaultWsUrl(baseUrl: string | undefined, creds: AlookStreamCredentials): string {
  if (!baseUrl) throw new Error("AlookStream requires baseUrl or resolveUrl")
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

function isCredentialClose(event?: { code?: number; reason?: string }): boolean {
  return event?.code === 1008 && event.reason === "Unauthorized"
}

export function createAlookStream(initialOptions: AlookStreamOptions = {}) {
  let opts: AlookStreamOptions = { ...initialOptions }
  const transport = opts.transport ?? createAlookTransport({ baseUrl: opts.baseUrl ?? "", auth: cookieAuth() })
  const cfg = <K extends keyof typeof ALOOK_STREAM_DEFAULTS>(key: K) => opts[key] ?? ALOOK_STREAM_DEFAULTS[key]

  let socket: AlookStreamSocketLike | null = null
  let wsOpenCode = 1
  let wsConnectingCode = 0
  let reconnectDelay = cfg("reconnectInitMs")
  let lastPhase: AlookStreamPhase | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pendingToken: PendingToken | null = null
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
  let connectionValidation: PendingValidation | null = null
  let rejectedCredentialId: string | null = null
  let refreshUsed = false
  let credentialStopped = false

  const typeListeners = new Map<string, Set<AlookStreamMessageListener>>()
  const anyListeners = new Set<AlookStreamMessageListener>()

  const isOffline = () => Boolean(opts.isOffline?.())
  const isPaused = () => Boolean(opts.isPaused?.() || isOffline())
  const isActive = () => opts.isActive?.() ?? true
  const stopOnCredError = () => opts.stopOnCredentialError?.() ?? true
  const inactivePhase = (): Exclude<AlookStreamPhase, "authenticated"> => (
    opts.resolveInactivePhase?.() ?? (isOffline() ? "offline" : isPaused() ? "suspended" : "reconnecting")
  )

  const invalidateGeneration = () => {
    connectionGeneration += 1
    opts.onConnectAttemptClear?.()
  }

  const publishPhase = (phase: AlookStreamPhase) => {
    if (lastPhase === phase) return
    lastPhase = phase
    opts.onPhaseChange?.(phase)
  }

  const ownsConnection = (ws: AlookStreamSocketLike, generation: number) => (
    ws === socket && generation === connectionGeneration && isActive()
  )

  const ownsAuthenticated = (ws: AlookStreamSocketLike, generation: number) => (
    ownsConnection(ws, generation) && authenticatedGeneration === generation && ws.readyState === wsOpenCode
  )

  const clearValidation = () => {
    const pending = connectionValidation
    connectionValidation = null
    if (pending) clearTimeout(pending.timeout)
  }

  const abortPendingToken = () => {
    const attempt = pendingToken
    pendingToken = null
    if (attempt) attempt.controller.abort()
    tokenTimeout = clearTimer(tokenTimeout)
  }

  const stopHeartbeat = () => {
    pingInterval = clearIntervalTimer(pingInterval)
    livenessInterval = clearIntervalTimer(livenessInterval)
  }

  const stopPending = () => {
    clearValidation()
    stopHeartbeat()
    reconnectTimer = clearTimer(reconnectTimer)
    abortPendingToken()
  }

  const retireSocket = (reportDisconnect: boolean) => {
    const ws = socket
    const disconnected = reportDisconnect && authenticatedGeneration !== null
    socket = null
    clearValidation()
    if (disconnected) {
      authenticatedGeneration = null
      disconnectedAt ??= Date.now()
    }
    stopHeartbeat()
    connectTimeout = clearTimer(connectTimeout)
    ws?.close()
    if (disconnected) opts.onDisconnect?.()
  }

  const stopCredentialRetry = (info: { fromHttp?: boolean; status?: number; reason?: string }) => {
    credentialStopped = true
    retireSocket(true)
    opts.onCredentialRejected?.(info)
  }

  const scheduleReconnect = (generation: number) => {
    if (generation !== connectionGeneration || credentialStopped || !isActive() || isPaused()) return
    const maxMs = cfg("reconnectMaxMs")
    const windowMs = Math.min(reconnectDelay, maxMs)
    const delayMs = Math.floor(Math.random() * windowMs)
    reconnectDelay = Math.min(windowMs * 2, maxMs)

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (generation !== connectionGeneration || isPaused()) return
      void connect()
    }, delayMs)
  }

  const recoverTimedOut = (ws: AlookStreamSocketLike, generation: number, immediate = false) => {
    if (!ownsConnection(ws, generation)) return
    retireSocket(true)
    if (generation !== connectionGeneration || !isActive()) return
    publishPhase(opts.isPaused?.() ? "suspended" : "reconnecting")
    if (generation !== connectionGeneration || !isActive()) return
    if (immediate && !credentialStopped && !isPaused()) {
      reconnectDelay = cfg("reconnectInitMs")
      void connect()
      return
    }
    scheduleReconnect(generation)
  }

  const startHeartbeat = (ws: AlookStreamSocketLike, generation: number) => {
    stopHeartbeat()
    if (isPaused() || !ownsAuthenticated(ws, generation)) return
    lastMessageAt = Date.now()

    pingInterval = setInterval(() => {
      if (isPaused() || !ownsAuthenticated(ws, generation)) return
      const now = Date.now()
      if (now - lastRoomRenewPingAt >= cfg("roomRenewIntervalMs")) {
        lastRoomRenewPingAt = now
        ws.send(JSON.stringify({ type: "connection.ping", nonce: crypto.randomUUID() }))
      } else {
        ws.send("ping")
      }
    }, cfg("heartbeatIntervalMs"))

    livenessInterval = setInterval(() => {
      if (!isPaused() && ownsAuthenticated(ws, generation) && Date.now() - lastMessageAt > cfg("livenessTimeoutMs")) {
        recoverTimedOut(ws, generation)
      }
    }, cfg("livenessIntervalMs"))
  }

  const failValidation = (ws: AlookStreamSocketLike, generation: number, nonce: string) => {
    const pending = connectionValidation
    if (
      !pending
      || pending.ws !== ws
      || pending.generation !== generation
      || pending.nonce !== nonce
      || ws !== socket
      || generation !== connectionGeneration
    ) return
    recoverTimedOut(ws, generation, true)
  }

  const validateSocket = (ws: AlookStreamSocketLike, generation: number) => {
    if (isPaused() || !ownsAuthenticated(ws, generation)) return
    const cur = connectionValidation
    if (cur?.ws === ws && cur.generation === generation && ws === socket && generation === connectionGeneration) {
      return
    }
    clearValidation()
    stopHeartbeat()
    const nonce = crypto.randomUUID()
    connectionValidation = {
      ws,
      generation,
      nonce,
      timeout: setTimeout(() => failValidation(ws, generation, nonce), cfg("validationTimeoutMs")),
    }
    try {
      ws.send(JSON.stringify({ type: "connection.ping", nonce }))
    } catch {
      failValidation(ws, generation, nonce)
    }
  }

  const resolveWsCtor = (): AlookStreamWebSocketCtor => {
    const ctor = opts.WebSocket ?? (globalThis as { WebSocket?: AlookStreamWebSocketCtor }).WebSocket
    if (!ctor) throw new Error("WebSocket implementation is unavailable")
    return ctor
  }

  const dispatchListeners = (
    msg: AlookStreamMessage,
    assertCurrent: (() => void) | undefined,
    contract: CommunityContract,
  ) => {
    const run = (set?: Set<AlookStreamMessageListener>) => {
      if (!set) return
      for (const listener of [...set]) {
        const res = listener(msg, assertCurrent, contract)
        if (res) void res.catch(() => opts.onDroppedFrame?.({ reason: "invalid-payload", frame: msg }))
      }
    }
    run(typeListeners.get(msg.type))
    run(anyListeners)
  }

  const connect = async () => {
    if (credentialStopped || !isActive()) return
    if (isPaused()) {
      publishPhase(inactivePhase())
      return
    }
    if (pendingToken) return

    const previousGeneration = connectionGeneration
    publishPhase("reconnecting")
    if (pendingToken || previousGeneration !== connectionGeneration || isPaused() || !isActive()) return

    const generation = previousGeneration + 1
    connectionGeneration = generation
    opts.onConnectAttemptStart?.({ generation, isReconnect: hasAuthenticatedBefore })
    reconnectTimer = clearTimer(reconnectTimer)

    const isStale = () => generation !== connectionGeneration || isOffline() || !isActive()
    const fastCreds = opts.resolveCredentials?.({ hasAuthenticatedBefore, rejectedCredentialId })
    let creds: AlookStreamCredentials

    if (fastCreds) {
      creds = fastCreds
    } else {
      const controller = new AbortController()
      const attempt: PendingToken = { controller, generation }
      pendingToken = attempt
      let timedOut = false
      tokenTimeout = setTimeout(() => {
        if (pendingToken !== attempt) return
        timedOut = true
        pendingToken = null
        tokenTimeout = null
        controller.abort()
        opts.onConnectAttemptFinish?.({ generation, outcome: "timeout", errorCode: "token_timeout" })
        scheduleReconnect(generation)
      }, cfg("tokenTimeoutMs"))

      const refresh = Boolean(rejectedCredentialId) && !refreshUsed
      if (refresh) refreshUsed = true
      const isStaleAttempt = () => pendingToken !== attempt || isStale()

      try {
        const res = await transport.fetchRaw("/api/ws/token", {
          signal: controller.signal,
          ...(refresh ? { query: { refresh: 1 } } : {}),
        })
        if (isStaleAttempt()) return
        if (!res.ok) {
          console.warn("[ws] token fetch failed:", res.status)
          opts.onConnectAttemptFinish?.({ generation, outcome: "error", errorCode: `http_${res.status}` })
          if (stopOnCredError() && (res.status === 401 || res.status === 403)) {
            stopCredentialRetry({ fromHttp: true, status: res.status })
          } else {
            scheduleReconnect(generation)
          }
          return
        }
        const body = await res.json() as AlookStreamCredentials
        if (isStaleAttempt()) return
        if (opts.acceptCredentials && !opts.acceptCredentials(body)) {
          opts.onConnectAttemptFinish?.({ generation, outcome: "error", errorCode: "viewer_mismatch" })
          stopCredentialRetry({ reason: "viewer_mismatch" })
          return
        }
        creds = body
      } catch (err) {
        if (isStaleAttempt()) return
        if (controller.signal.aborted || timedOut) return
        console.warn("[ws] token fetch error:", err)
        opts.onConnectAttemptFinish?.({ generation, outcome: "error", errorCode: "token_fetch_failed" })
        scheduleReconnect(generation)
        return
      } finally {
        if (pendingToken === attempt) {
          tokenTimeout = clearTimer(tokenTimeout)
          pendingToken = null
        }
      }
    }

    if (isStale()) return

    let protocolRejection: "reconnect" | "stop" | undefined
    let communityContract: CommunityContract = COMMUNITY_CONTRACT_VERSION
    const requestedContract = opts.communityContract ?? COMMUNITY_CONTRACT_VERSION
    let communityAdmission = Promise.resolve()
    let pendingAdmissions = 0
    let ws: AlookStreamSocketLike

    try {
      if (isStale()) return
      retireSocket(true)
      if (isStale()) return
      const Ctor = resolveWsCtor()
      wsOpenCode = Ctor.OPEN ?? 1
      wsConnectingCode = Ctor.CONNECTING ?? 0
      const url = opts.resolveUrl ? opts.resolveUrl(creds) : deriveDefaultWsUrl(opts.baseUrl, creds)
      ws = new Ctor(url)
    } catch (err) {
      if (generation !== connectionGeneration) return
      console.warn("[ws] WebSocket creation failed:", err)
      opts.onConnectAttemptFinish?.({ generation, outcome: "error", errorCode: "ws_create_failed" })
      scheduleReconnect(generation)
      return
    }

    socket = ws
    connectStartedAt = Date.now()
    connectTimeout = setTimeout(() => {
      if (!ownsConnection(ws, generation)) return
      opts.onConnectAttemptFinish?.({ generation, outcome: "timeout", errorCode: "connect_timeout" })
      recoverTimedOut(ws, generation)
    }, cfg("connectTimeoutMs"))

    const rejectContract = (version: unknown) => {
      const peerVersion = typeof version === "number" && Number.isSafeInteger(version) && version > 0
        ? version
        : undefined
      protocolRejection = peerVersion !== undefined && peerVersion < COMMUNITY_CONTRACT_VERSION ? "reconnect" : "stop"
      if (peerVersion !== undefined && peerVersion > COMMUNITY_CONTRACT_VERSION) {
        opts.onContractMismatch?.(peerVersion)
      }
      ws.close()
    }

    ws.onopen = () => {
      if (!ownsConnection(ws, generation)) return
      if (isOffline()) {
        ws.close()
        return
      }
      const kind = typeof opts.clientKind === "function" ? opts.clientKind() : opts.clientKind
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
      if (!ownsConnection(ws, generation) || isOffline()) return
      lastMessageAt = Date.now()
      if (typeof event.data !== "string") {
        opts.onDroppedFrame?.({ reason: "invalid-json" })
        return
      }
      if (event.data === "pong") return

      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        opts.onDroppedFrame?.({ reason: "invalid-json" })
        return
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        opts.onDroppedFrame?.({ reason: "non-object" })
        return
      }

      const msg = parsed as Record<string, unknown>
      if (msg.type === "auth.error") {
        rejectContract(msg.communityContract)
        return
      }
      if (typeof msg.type !== "string" || msg.type.length === 0) {
        opts.onDroppedFrame?.({ reason: "missing-type", frame: msg })
        return
      }

      if (msg.type === "connection.pong") {
        const pending = connectionValidation
        if (
          isUserWsConnectionPong(msg)
          && pending?.ws === ws
          && pending.generation === generation
          && pending.nonce === msg.nonce
          && authenticatedGeneration === generation
        ) {
          const prevDisconnectedAt = disconnectedAt
          clearValidation()
          publishPhase("authenticated")
          if (isOffline() || !ownsAuthenticated(ws, generation)) return
          const reconnectDurationMs = prevDisconnectedAt === null
            ? null
            : Math.max(0, Date.now() - prevDisconnectedAt)
          if (prevDisconnectedAt !== null) disconnectedAt = null
          opts.onValidated?.({ reconnectDurationMs })
          if (isOffline() || !ownsAuthenticated(ws, generation)) return
          startHeartbeat(ws, generation)
        }
        return
      }

      if (msg.type === "auth.ok") {
        if (authenticatedGeneration === generation) {
          opts.onDroppedFrame?.({ reason: "duplicate-auth-ok", frame: msg })
          return
        }
        const confirmed = msg.communityContract
        if (confirmed !== COMMUNITY_CONTRACT_VERSION || confirmed !== requestedContract) {
          opts.onDroppedFrame?.({ reason: "invalid-payload", frame: msg })
          rejectContract(confirmed)
          return
        }
        communityContract = confirmed
        authenticatedGeneration = generation
        opts.onConnectAttemptFinish?.({ generation, outcome: "ok" })
        connectTimeout = clearTimer(connectTimeout)
        const isReconnect = hasAuthenticatedBefore
        hasAuthenticatedBefore = true
        const reconnectDurationMs = disconnectedAt === null ? 0 : Math.max(0, Date.now() - disconnectedAt)
        disconnectedAt = null
        publishPhase("authenticated")
        if (!ownsAuthenticated(ws, generation) || isOffline()) return
        opts.onAuthenticated?.({ isReconnect, reconnectDurationMs })
        if (!ownsAuthenticated(ws, generation) || isOffline()) return
        reconnectDelay = cfg("reconnectInitMs")
        lastRoomRenewPingAt = Date.now()
        startHeartbeat(ws, generation)
        return
      }

      if (authenticatedGeneration !== generation) {
        opts.onDroppedFrame?.({ reason: "pre-auth-frame", frame: msg })
        return
      }

      const isCommunityBatch = isCommunityBrowserEventBatchCandidate(msg)
      if (isCommunityEventCandidate(msg) || isCommunityBatch) {
        const maxBytes = isCommunityBatch ? COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES : COMMUNITY_BROWSER_EVENT_MAX_BYTES
        const byteCount = event.data.length * 3 <= maxBytes
          ? event.data.length
          : textEncoder.encode(event.data).byteLength
        if (byteCount > maxBytes) {
          opts.onDroppedFrame?.({ reason: "oversized", frame: msg, byteCount })
          return
        }
      }

      if (
        (isCommunityBatch && msg.type !== communityBrowserEventBatchType(communityContract))
        || (isCommunityEventCandidate(msg) && !isCommunityBatch && msg.schemaVersion !== communityContract)
      ) {
        opts.onDroppedFrame?.({ reason: "invalid-payload", frame: msg })
        const rawVersion = isCommunityBatch
          ? (Number(BATCH_VERSION_RE.exec(msg.type)?.[1]) || msg.schemaVersion)
          : msg.schemaVersion
        rejectContract(rawVersion)
        return
      }

      const typed = msg as AlookStreamMessage
      const currentCallback = () => opts.getOnMessage?.() ?? opts.onMessage
      const callback = currentCallback()
      const isRetired = () => (
        !ownsAuthenticated(ws, generation) || isOffline() || callback !== currentCallback()
      )
      const assertCurrent = () => {
        if (isRetired()) throw new DOMException("Retired WebSocket admission", "AbortError")
      }

      if (isCommunityBatch || pendingAdmissions > 0) {
        if (pendingAdmissions >= cfg("maxPendingAdmissions")) {
          ws.close(WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED, "Community admission overloaded")
          return
        }
        pendingAdmissions += 1
        communityAdmission = communityAdmission.then(async () => {
          if (isRetired()) return
          await callback?.(typed, assertCurrent, communityContract)
          if (!isRetired()) dispatchListeners(typed, assertCurrent, communityContract)
        }).catch(() => {
          opts.onDroppedFrame?.({ reason: "invalid-payload", frame: msg })
        }).finally(() => {
          pendingAdmissions -= 1
        })
        return
      }

      try {
        const res = callback?.(typed, undefined, communityContract)
        if (res) void res.catch(() => opts.onDroppedFrame?.({ reason: "invalid-payload", frame: msg }))
        dispatchListeners(typed, undefined, communityContract)
      } catch {
        console.warn("[ws] message callback threw", {
          type: SAFE_TYPE_RE.test(typed.type) && typed.type.length <= 96 ? typed.type : "unknown",
        })
      }
    }

    ws.onerror = () => {}

    ws.onclose = (event) => {
      if (!ownsConnection(ws, generation)) return
      const validation = connectionValidation
      const failedValidation = Boolean(validation?.ws === ws && validation.generation === generation)
      if (failedValidation) clearValidation()

      const wasAuthenticated = authenticatedGeneration === generation
      opts.onClose?.({
        code: event?.code,
        reason: event?.reason,
        wasAuthenticated,
        generation,
        protocolRejection,
      })

      socket = null
      if (wasAuthenticated) {
        authenticatedGeneration = null
        disconnectedAt ??= Date.now()
        opts.onDisconnect?.()
        if (generation !== connectionGeneration) return
      }

      stopHeartbeat()
      connectTimeout = clearTimer(connectTimeout)
      if (!wasAuthenticated) {
        opts.onPreAuthClose?.({ generation, protocolRejection, code: event?.code })
      }
      if (!wasAuthenticated && stopOnCredError() && !protocolRejection && isCredentialClose(event)) {
        if (creds.credentialId) rejectedCredentialId = creds.credentialId
        else stopCredentialRetry({ reason: event?.reason })
      }

      publishPhase(inactivePhase())
      if (generation !== connectionGeneration) return
      if (protocolRejection === "stop") {
        credentialStopped = true
        return
      }
      if (failedValidation && !isPaused()) {
        reconnectDelay = cfg("reconnectInitMs")
        void connect()
      } else {
        scheduleReconnect(generation)
      }
    }
  }

  const resetCredentialState = (options?: { stopped?: boolean; keepRejected?: boolean }) => {
    if (!options?.keepRejected) rejectedCredentialId = null
    refreshUsed = false
    credentialStopped = Boolean(options?.stopped)
  }

  const pause = (pauseOptions?: {
    retireSocket?: boolean
    markDisconnected?: boolean
    phase?: Exclude<AlookStreamPhase, "authenticated">
  }) => {
    const retire = Boolean(pauseOptions?.retireSocket)
    const phase = pauseOptions?.phase ?? inactivePhase()
    if (pauseOptions?.markDisconnected) {
      stopPending()
      if (socket && ownsAuthenticated(socket, connectionGeneration)) {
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
    reconnectTimer = clearTimer(reconnectTimer)
    publishPhase(phase)
    if (!retire && authenticatedGeneration === connectionGeneration && socket?.readyState === wsOpenCode) return
    invalidateGeneration()
    abortPendingToken()
    retireSocket(retire)
  }

  const reconnect = (reconnectOptions?: {
    resetBackoff?: boolean
    keepRejectedCredential?: boolean
    clearCredentialRetry?: boolean
  }) => {
    if (reconnectOptions?.clearCredentialRetry) resetCredentialState()
    else if (reconnectOptions?.keepRejectedCredential) resetCredentialState({ keepRejected: true })
    if (reconnectOptions?.resetBackoff) reconnectDelay = cfg("reconnectInitMs")
    stopPending()
    retireSocket(true)
    if (isPaused()) {
      connectionGeneration += 1
      publishPhase(inactivePhase())
      return
    }
    void connect()
  }

  const invalidateAndRetire = (reportDisconnect = true) => {
    invalidateGeneration()
    stopPending()
    connectTimeout = clearTimer(connectTimeout)
    retireSocket(reportDisconnect)
  }

  const reset = () => {
    resetCredentialState()
    hasAuthenticatedBefore = false
    authenticatedGeneration = null
    disconnectedAt = null
    reconnectDelay = cfg("reconnectInitMs")
  }

  const send = (data: object | string): boolean => {
    if (isOffline() || !isActive() || socket?.readyState !== wsOpenCode) return false
    const payload = typeof data === "string"
      ? data
      : JSON.stringify(isCommunityEventCandidate(data) ? { ...data, schemaVersion: COMMUNITY_CONTRACT_VERSION } : data)
    socket.send(payload)
    return true
  }

  const validateConnection = () => {
    if (socket && ownsAuthenticated(socket, connectionGeneration)) {
      validateSocket(socket, connectionGeneration)
    }
  }

  const isAuthenticated = () => Boolean(socket && ownsAuthenticated(socket, connectionGeneration) && !isOffline())

  const getStatus = () => {
    const ws = socket
    const generation = connectionGeneration
    const authenticated = authenticatedGeneration === generation && ws?.readyState === wsOpenCode
    const isAwaitingAuth = Boolean(
      ws
      && (ws.readyState === wsConnectingCode || ws.readyState === wsOpenCode)
      && authenticatedGeneration !== generation
      && Date.now() - connectStartedAt <= cfg("connectTimeoutMs"),
    )
    return {
      phase: lastPhase,
      isAuthenticated: authenticated && isActive() && !isOffline(),
      isValidating: Boolean(connectionValidation),
      hasPendingToken: Boolean(pendingToken),
      hasActiveSocket: Boolean(ws),
      isAwaitingAuth,
      generation,
    }
  }

  const on = (type: string, listener: AlookStreamMessageListener) => {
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

  const onAny = (listener: AlookStreamMessageListener) => {
    anyListeners.add(listener)
    return () => { anyListeners.delete(listener) }
  }

  return {
    start: () => { void connect() },
    close: () => invalidateAndRetire(false),
    pause,
    reconnect,
    reset,
    resetCredentialState,
    validateConnection,
    send,
    on,
    onAny,
    isAuthenticated,
    getPhase: () => lastPhase,
    getStatus,
    setOptions: (patch: Partial<AlookStreamOptions>) => { opts = { ...opts, ...patch } },
    invalidateAndRetire,
    publishPhase,
  }
}

export type AlookStream = ReturnType<typeof createAlookStream>
