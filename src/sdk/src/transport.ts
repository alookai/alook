import { sanitizeClientErrorEndpoint } from "@alook/shared/client-errors"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import {
  AlookApiError, AlookCommunityError, AlookResourceError, AlookSchemaMismatchError, AlookUnauthorizedError,
  classifyApiError, type ApiErrorParams, type CommunityApiErrorPayload, isAbortError, isSchemaMismatchError,
  parseCommunityReadError, parseRetryAfterSec, sanitizeApiErrorParams, sanitizeTraceId,
} from "./errors"
import { communityReadTarget, type CommunityReadTarget } from "./read-target"

export const SESSION_ACCOUNT_HEADER = "X-Alook-Account-Id"
export const SESSION_ACCOUNT_MISMATCH_HEADER = "X-Alook-Account-Mismatch"
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

const RETRY_DELAYS_MS = [150, 400, 900] as const
const MAX_TIMEOUT_RETRIES = 1
const CANONICAL_HEADERS: Record<string, string> = {
  "content-type": "Content-Type",
  authorization: "Authorization",
  [COMMUNITY_CONTRACT_HEADER.toLowerCase()]: COMMUNITY_CONTRACT_HEADER,
  [SESSION_ACCOUNT_HEADER.toLowerCase()]: SESSION_ACCOUNT_HEADER,
  [IDEMPOTENCY_KEY_HEADER.toLowerCase()]: IDEMPOTENCY_KEY_HEADER,
}

export type AlookQueryParams = Record<string, string | number | boolean | null | undefined>

export type AlookUploadProgressHooks = {
  onProgress?: (loaded: number, total?: number) => void
  onUploadComplete?: () => void
}

export type AlookRequestOptions = RequestInit & {
  assertActive?: () => void
  onUnauthorized?: () => Promise<boolean>
  authenticationAccount?: string
  idempotencyKey?: string
  query?: AlookQueryParams
  timeoutMs?: number | null
  uploadProgress?: AlookUploadProgressHooks
  retryOnTransportError?: boolean
}

export type AlookAuthAdapter = {
  apply(
    headers: Headers,
    init: RequestInit & { credentials?: "include" | "omit" | "same-origin" },
    ctx: { path: string; isCommunityPath: boolean; accountId?: string },
  ): void
}

export type AlookCommunityReadDecoder = (
  path: string,
  method: string | undefined,
  response: Response,
  value: unknown,
  requestedContract?: number,
) => unknown

export type AlookTransportHooks = {
  beforeRequest?: (ctx: {
    path: string
    options: AlookRequestOptions
    target: CommunityReadTarget | null
    qualify: () => void
  }) => Promise<AlookRequestOptions | void> | AlookRequestOptions | void
  afterDecoded?: (ctx: {
    path: string
    response: Response
    decoded: unknown
    target: CommunityReadTarget | null
    options: AlookRequestOptions
  }) => void
  onUnauthorized?: (ctx: {
    path: string
    endpoint?: string
    authenticationAccount?: string
    requestOnUnauthorized?: () => Promise<boolean>
    traceId?: string
    isJson?: boolean
  }) => Promise<void> | void
  onRequestError?: (error: AlookApiError, context: { method: string; path: string }) => void
  onSchemaMismatch?: (expectedVersion: number) => Error
  onServerBehind?: (ctx: { version: number; status: number; endpoint?: string }) => void
  onParseError?: (ctx: { error: unknown; status: number; endpoint?: string }) => void
  getCommunityReadDecoder?: () => AlookCommunityReadDecoder | null
}

export type AlookTransportOptions = {
  baseUrl?: string
  auth?: AlookAuthAdapter
  fetch?: typeof fetch
  hooks?: AlookTransportHooks
}

export const cookieAuth = (options?: { accountId?: string | (() => string | undefined) }): AlookAuthAdapter => ({
  apply(headers, init, ctx) {
    init.credentials = init.credentials ?? "include"
    headers.delete("Authorization")
    if (!ctx.isCommunityPath) return
    const fallback = typeof options?.accountId === "function" ? options.accountId() : options?.accountId
    const id = ctx.accountId ?? fallback
    if (id) headers.set(SESSION_ACCOUNT_HEADER, id)
  },
})

export const tokenAuth = (token: string | (() => string)): AlookAuthAdapter => ({
  apply(headers, init) {
    init.credentials = init.credentials ?? "omit"
    headers.delete(SESSION_ACCOUNT_HEADER)
    const value = (typeof token === "function" ? token() : token).trim()
    if (value) headers.set("Authorization", `Bearer ${value}`)
    else headers.delete("Authorization")
  },
})

const withQuery = (path: string, params?: AlookQueryParams): string => {
  if (!params) return path
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) search.set(k, String(v))
  const qs = search.toString()
  return qs ? `${path}${path.includes("?") ? "&" : "?"}${qs}` : path
}

const isNonJsonBody = (body: unknown): body is BodyInit =>
  (typeof FormData !== "undefined" && body instanceof FormData)
  || (typeof Blob !== "undefined" && body instanceof Blob)
  || (typeof ReadableStream !== "undefined" && body instanceof ReadableStream)
  || body instanceof ArrayBuffer
  || ArrayBuffer.isView(body)
  || body instanceof URLSearchParams

const serializeBody = (body: unknown): BodyInit | undefined =>
  body === undefined ? undefined : typeof body === "string" || isNonJsonBody(body) ? body : JSON.stringify(body)

export function bindTransportMethods(
  request: <T>(path: string, options?: AlookRequestOptions) => Promise<T>,
  fetchRaw: (path: string, options?: AlookRequestOptions) => Promise<Response>,
  config?: { omitDefaultGetMethod?: boolean; baseUrl?: string },
) {
  const invoke = <T>(path: string, opts?: AlookRequestOptions): Promise<T> => {
    if (!opts?.query) return request<T>(path, opts)
    const { query, ...rest } = opts
    return request<T>(withQuery(path, query), rest)
  }
  const send = <T>(method: string, path: string, body?: unknown, opts?: AlookRequestOptions) =>
    invoke<T>(path, { ...opts, method, ...(body !== undefined ? { body: serializeBody(body) } : {}) })
  const get = <T>(path: string, opts?: AlookRequestOptions): Promise<T> => {
    if (!config?.omitDefaultGetMethod) return invoke<T>(path, { ...opts, method: "GET" })
    if (opts === undefined) return invoke<T>(path, undefined)
    return invoke<T>(path, opts.method !== undefined ? { ...opts, method: "GET" } : opts)
  }
  return {
    baseUrl: config?.baseUrl ?? "",
    fetchRaw,
    request: invoke,
    get,
    post: <T>(path: string, body?: unknown, opts?: AlookRequestOptions) => send<T>("POST", path, body, opts),
    put: <T>(path: string, body?: unknown, opts?: AlookRequestOptions) => send<T>("PUT", path, body, opts),
    patch: <T>(path: string, body?: unknown, opts?: AlookRequestOptions) => send<T>("PATCH", path, body, opts),
    delete: <T>(path: string, opts?: AlookRequestOptions) => invoke<T>(path, { ...opts, method: "DELETE" }),
  }
}

export type AlookTransport = ReturnType<typeof bindTransportMethods>

const abortErr = (msg = "Cancelled request") => new DOMException(msg, "AbortError")
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null

class AttemptTimeoutError extends Error {
  constructor() {
    super("Request timed out")
    this.name = "AttemptTimeoutError"
  }
}

type AttemptTimeout = {
  signal: AbortSignal | undefined
  isTimedOut: () => boolean
  race: <T>(promise: Promise<T>) => Promise<T>
  cleanup: () => void
}

function resolveRequestTimeoutMs(body: unknown, timeoutMs?: number | null): number | null {
  if (timeoutMs === null || timeoutMs === 0) return null
  if (typeof timeoutMs === "number") {
    return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : null
  }
  return isNonJsonBody(body) ? null : DEFAULT_REQUEST_TIMEOUT_MS
}

function createAttemptTimeout(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number | null,
): AttemptTimeout {
  if (timeoutMs === null) {
    return {
      signal: callerSignal ?? undefined,
      isTimedOut: () => false,
      race: <T>(promise: Promise<T>) => promise,
      cleanup: () => {},
    }
  }

  const controller = new AbortController()
  let timedOut = false
  let rejectTimeout: ((err: AttemptTimeoutError) => void) | null = null
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject
  })
  void timeoutPromise.catch(() => {})

  const onCallerAbort = () => {
    clearTimeout(timer)
    controller.abort(callerSignal?.reason)
  }

  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason)
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new DOMException("Request timed out", "TimeoutError"))
    rejectTimeout?.(new AttemptTimeoutError())
  }, timeoutMs)

  const cleanup = () => {
    clearTimeout(timer)
    callerSignal?.removeEventListener("abort", onCallerAbort)
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut && !callerSignal?.aborted,
    race: <T>(promise: Promise<T>): Promise<T> => {
      void promise.catch(() => {})
      return Promise.race([promise, timeoutPromise])
    },
    cleanup,
  }
}

const isLagging = (res: Response): boolean => {
  const raw = res.headers.get(COMMUNITY_CONTRACT_HEADER)
  const v = raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : 0
  return Number.isSafeInteger(v) && v > 0 && v < COMMUNITY_CONTRACT_VERSION
}

const sleepAbortable = (ms: number, signal?: AbortSignal | null): Promise<void> =>
  signal?.aborted
    ? Promise.reject(abortErr())
    : new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer)
        reject(abortErr())
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort)
        resolve()
      }, ms)
      signal?.addEventListener("abort", onAbort, { once: true })
    })

async function readText(res: Response, qualify: () => void, attempt?: AttemptTimeout): Promise<string> {
  qualify()
  const readPromise = res.text()
  const text = await (attempt ? attempt.race(readPromise) : readPromise).catch((err) => {
    qualify()
    throw err
  })
  qualify()
  return text
}

export function assertCommunityContractHeader(
  response: Response, path?: string, hooks?: Pick<AlookTransportHooks, "onSchemaMismatch" | "onServerBehind">,
): void {
  if (response.headers.get(COMMUNITY_CONTRACT_HEADER) === String(COMMUNITY_CONTRACT_VERSION)) return
  const endpoint = sanitizeClientErrorEndpoint(path || response.url) || undefined
  const version = Number(response.headers.get(COMMUNITY_CONTRACT_HEADER))
  if (Number.isSafeInteger(version) && version > COMMUNITY_CONTRACT_VERSION) {
    throw hooks?.onSchemaMismatch ? hooks.onSchemaMismatch(version) : new AlookSchemaMismatchError(version)
  }
  if (Number.isSafeInteger(version) && version > 0 && version < COMMUNITY_CONTRACT_VERSION) {
    hooks?.onServerBehind?.({ version, status: response.status, endpoint })
    const msg = `Community server contract v${version} is behind client v${COMMUNITY_CONTRACT_VERSION}`
    throw new AlookResourceError(new Error(msg), response.status, endpoint)
  }
  const msg = "Community response protocol confirmation missing"
  throw new AlookResourceError(new Error(msg), response.status, endpoint)
}

function throwDecodeError(
  err: unknown, status: number, endpoint: string | undefined, hooks?: AlookTransportHooks,
): never {
  if (isSchemaMismatchError(err)) throw hooks?.onSchemaMismatch ? hooks.onSchemaMismatch(err.expectedVersion) : err
  hooks?.onParseError?.({ error: err, status, endpoint })
  throw new AlookResourceError(err, status, endpoint)
}

function parseErrorPayload(
  text: string, isCommunityJson: boolean, status: number, endpoint: string | undefined, hooks?: AlookTransportHooks,
): {
  parsedJson: boolean
  serverError?: string
  domainCode?: string
  serverCode?: string
  params?: ApiErrorParams
  details?: string[]
  communityError?: CommunityApiErrorPayload
} {
  try {
    const body: unknown = JSON.parse(text)
    if (isCommunityJson) {
      const cv = isObj(body) ? body.contractVersion : undefined
      if (Number.isSafeInteger(cv) && Number(cv) > COMMUNITY_CONTRACT_VERSION) {
        throw new AlookSchemaMismatchError(Number(cv))
      }
      const communityError = parseCommunityReadError(body, COMMUNITY_CONTRACT_VERSION)
      return {
        parsedJson: true,
        communityError,
        serverError: communityError.message,
        domainCode: communityError.domainCode,
        serverCode: communityError.domainCode,
        params: communityError.params,
        details: communityError.details,
      }
    }
    if (!isObj(body)) return { parsedJson: true }
    const serverError = typeof body.error === "string" ? body.error : undefined
    const serverCode = typeof body.code === "string" ? body.code : undefined
    const params = sanitizeApiErrorParams(body.params)
    const raw = body.details
    const details = Array.isArray(raw) && raw.every((d) => typeof d === "string") ? raw : undefined
    return { parsedJson: true, serverError, domainCode: serverCode, serverCode, params, details }
  } catch (err) {
    if (isAbortError(err)) throw err
    if (isCommunityJson && status !== 429) throwDecodeError(err, status, endpoint, hooks)
    return { parsedJson: false }
  }
}

function parseXhrHeaders(raw: string): Headers {
  const headers = new Headers()
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(":")
    if (idx <= 0) continue
    const name = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    if (name) headers.append(name, value)
  }
  return headers
}

interface XhrProgressEventLike {
  loaded: number
  total: number
  lengthComputable: boolean
}

interface XhrUploadLike {
  onprogress: ((event: XhrProgressEventLike) => void) | null
  onload: (() => void) | null
}

interface XhrLike {
  withCredentials: boolean
  status: number
  statusText: string
  responseText: string
  upload: XhrUploadLike
  onload: (() => void) | null
  onerror: (() => void) | null
  onabort: (() => void) | null
  open(method: string, url: string, async: boolean): void
  setRequestHeader(name: string, value: string): void
  getAllResponseHeaders(): string
  send(body: FormData): void
  abort(): void
}

type XhrConstructor = new () => XhrLike

function getXhrConstructor(): XhrConstructor | undefined {
  const ctor = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest
  return typeof ctor === "function" ? (ctor as XhrConstructor) : undefined
}

function sendFormDataWithXhr(
  XhrCtor: XhrConstructor,
  url: string,
  init: RequestInit,
  progress: AlookUploadProgressHooks,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal
    if (signal?.aborted) {
      reject(signal.reason ?? abortErr())
      return
    }
    const xhr = new XhrCtor()
    let settled = false
    const finish = (cb: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener("abort", onAbort)
      cb()
    }
    const onAbort = () => {
      finish(() => {
        xhr.abort()
        reject(signal?.reason ?? abortErr())
      })
    }
    signal?.addEventListener("abort", onAbort, { once: true })

    xhr.open((init.method ?? "POST").toUpperCase(), url, true)
    xhr.withCredentials = (init as { credentials?: string }).credentials === "include"
    new Headers(init.headers).forEach((value, key) => {
      if (key.toLowerCase() === "content-type") return
      xhr.setRequestHeader(key, value)
    })
    xhr.upload.onprogress = (event: XhrProgressEventLike) => {
      if (settled) return
      progress.onProgress?.(event.loaded, event.lengthComputable ? event.total : undefined)
    }
    xhr.upload.onload = () => {
      if (settled) return
      progress.onUploadComplete?.()
    }
    xhr.onload = () => {
      finish(() => {
        const status = xhr.status
        if (status < 200 || status > 599) {
          reject(new TypeError("Network request failed"))
          return
        }
        const headers = parseXhrHeaders(xhr.getAllResponseHeaders())
        const body = status === 204 || status === 205 || status === 304 ? null : xhr.responseText
        try {
          resolve(new Response(body, { status, statusText: xhr.statusText, headers }))
        } catch {
          reject(new TypeError("Network request failed"))
        }
      })
    }
    xhr.onerror = () => finish(() => reject(new TypeError("Network request failed")))
    xhr.onabort = () => finish(() => reject(signal?.reason ?? abortErr()))
    xhr.send(init.body as FormData)
  })
}

export function createAlookTransport(config: AlookTransportOptions = {}): AlookTransport {
  const baseUrl = config.baseUrl ? config.baseUrl.replace(/\/$/, "") : ""
  const { auth, hooks } = config
  const doFetch = () => config.fetch ?? globalThis.fetch
  const makeQualify = (options?: AlookRequestOptions) => () => {
    options?.assertActive?.()
    if (options?.signal?.aborted) throw abortErr()
  }

  const prepare = (rawPath: string, options?: AlookRequestOptions, defaultJsonContentType = true) => {
    const {
      assertActive: _a,
      onUnauthorized,
      authenticationAccount,
      idempotencyKey,
      query,
      timeoutMs,
      uploadProgress,
      retryOnTransportError,
      ...req
    } = options ?? {}
    const path = withQuery(rawPath, query)
    const isCommunityPath = path.startsWith("/api/community/")
    const method = (req.method ?? "GET").toUpperCase()
    const headers = new Headers(req.headers)
    if (isCommunityPath) headers.set(COMMUNITY_CONTRACT_HEADER, String(COMMUNITY_CONTRACT_VERSION))
    if (idempotencyKey && !headers.has(IDEMPOTENCY_KEY_HEADER)) headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey)
    const needsJsonType = defaultJsonContentType || req.body !== undefined
    if (!headers.has("Content-Type") && !isNonJsonBody(req.body) && needsJsonType) {
      headers.set("Content-Type", "application/json")
    }
    const init: RequestInit = { ...req, ...(isCommunityPath ? { cache: "no-store" as const } : {}), headers }
    if (auth) auth.apply(headers, init, { path, isCommunityPath, accountId: authenticationAccount })
    else if (isCommunityPath && authenticationAccount) headers.set(SESSION_ACCOUNT_HEADER, authenticationAccount)
    const isSafeRead = isCommunityPath && (method === "GET" || method === "HEAD")
    const effectiveTimeoutMs = resolveRequestTimeoutMs(req.body, timeoutMs)
    return {
      path,
      method,
      url: baseUrl + path,
      isCommunityPath,
      isSafeRead,
      headers,
      init,
      onUnauthorized,
      authenticationAccount,
      effectiveTimeoutMs,
      uploadProgress,
      retryOnTransportError: Boolean(retryOnTransportError),
    }
  }

  const fetchRaw = async (rawPath: string, options?: AlookRequestOptions): Promise<Response> => {
    makeQualify(options)()
    const p = prepare(rawPath, options, false)
    const headers: Record<string, string> = {}
    p.headers.forEach((v, k) => {
      headers[CANONICAL_HEADERS[k.toLowerCase()] ?? k] = v
    })
    return doFetch()(p.url, { ...p.init, headers })
  }

  const fetchResponseAndBody = async (
    rawPath: string,
    options?: AlookRequestOptions,
  ): Promise<{ res: Response; text?: string }> => {
    const p = prepare(rawPath, options)
    const endpoint = sanitizeClientErrorEndpoint(p.path) || undefined
    const qualify = makeQualify(options)
    qualify()
    const throwRequestError = (err: AlookApiError): never => {
      hooks?.onRequestError?.(err, { method: p.method, path: p.path })
      throw err
    }

    let laggingAttempt = 0
    let transportRetryAttempt = 0
    for (;;) {
      const attempt = createAttemptTimeout(p.init.signal, p.effectiveTimeoutMs)
      const attemptInit = attempt.signal === p.init.signal ? p.init : { ...p.init, signal: attempt.signal }
      let shouldRetryAfterTransportError = false
      let shouldRetryLagging = false
      let retryDelayMs = 0
      const canRetryTimeout = p.isSafeRead || p.retryOnTransportError
      const scheduleTransportRetry = (): boolean => {
        if (transportRetryAttempt >= MAX_TIMEOUT_RETRIES) return false
        transportRetryAttempt += 1
        retryDelayMs = RETRY_DELAYS_MS[0] + Math.floor(Math.random() * 51)
        shouldRetryAfterTransportError = true
        return true
      }
      const handleTimeout = (allowRetry: boolean) => {
        if (allowRetry && canRetryTimeout && scheduleTransportRetry()) {
          return
        }
        const classified = classifyApiError({ status: 0, isJson: false, isTimeout: true })
        throwRequestError(new AlookApiError(classified.message, 0, undefined, endpoint, classified.meta))
      }
      try {
        let res: Response | undefined
        try {
          qualify()
          const activeFetch = globalThis.fetch
          const isMockedFetch = typeof activeFetch === "function"
            && ("mock" in activeFetch || "_isMockFunction" in activeFetch)
          const xhrCtor = p.uploadProgress
            && p.init.body instanceof FormData
            && !config.fetch
            && !isMockedFetch
            ? getXhrConstructor()
            : undefined
          const fetchPromise = xhrCtor
            ? sendFormDataWithXhr(xhrCtor, p.url, attemptInit, p.uploadProgress!)
            : doFetch()(p.url, attemptInit)
          void fetchPromise.then((lateRes) => {
            if (attempt.isTimedOut()) void lateRes.body?.cancel?.().catch(() => {})
          }, () => {})
          res = await attempt.race(fetchPromise)
        } catch (err) {
          qualify()
          if (err instanceof AttemptTimeoutError || attempt.isTimedOut()) {
            handleTimeout(true)
          } else if (err instanceof TypeError) {
            if (p.retryOnTransportError && scheduleTransportRetry()) {
              // Retry once on idempotent transport/network error (deferring onRequestError).
            } else {
              const classified = classifyApiError({ status: 0, isJson: false })
              throwRequestError(new AlookApiError(classified.message, 0, undefined, endpoint, classified.meta))
            }
          } else {
            throw err
          }
        }
        if (res !== undefined) {
          qualify()

          const ct = res.headers.get("Content-Type") ?? ""
          const traceId = sanitizeTraceId(res.headers.get("x-request-id") ?? res.headers.get("cf-ray"))

          if (res.status === 409 && res.headers.get(SESSION_ACCOUNT_MISMATCH_HEADER) === "1") {
            throw abortErr("Request account no longer matches session")
          }
          if (res.status === 401) {
            const isJson = ct.includes("json")
            if (hooks?.onUnauthorized) {
              await hooks.onUnauthorized({
                path: p.path,
                endpoint,
                authenticationAccount: p.authenticationAccount,
                requestOnUnauthorized: p.onUnauthorized,
                traceId,
                isJson,
              })
            } else if (p.onUnauthorized && !(await p.onUnauthorized())) {
              throw abortErr("Retired authentication transition")
            }
            throwRequestError(new AlookUnauthorizedError(endpoint, { isJson, traceId }))
          }

          const canRetry = res.status !== 429 && p.isSafeRead && (ct.includes("json") || res.status === 204)
          if (canRetry && isLagging(res) && laggingAttempt < RETRY_DELAYS_MS.length) {
            void res.body?.cancel?.().catch(() => {})
            retryDelayMs = RETRY_DELAYS_MS[laggingAttempt]! + Math.floor(Math.random() * 51)
            laggingAttempt += 1
            shouldRetryLagging = true
          } else {
            if (p.isCommunityPath && res.status !== 429 && (ct.includes("json") || res.status === 204)) {
              assertCommunityContractHeader(res, p.path, hooks)
            }
            if (res.ok) {
              if (res.status === 204) return { res }
              try {
                const text = await readText(res, qualify, attempt)
                return { res, text }
              } catch (err) {
                qualify()
                if (err instanceof AttemptTimeoutError || attempt.isTimedOut()) {
                  void res.body?.cancel?.().catch(() => {})
                  handleTimeout(true)
                } else {
                  throw err
                }
              }
            } else {
              const text = await readText(res, qualify, attempt).catch((err) => {
                qualify()
                if (err instanceof AttemptTimeoutError || attempt.isTimedOut()) {
                  void res.body?.cancel?.().catch(() => {})
                  handleTimeout(false)
                }
                if (isAbortError(err)) throw err
                return undefined
              })
              const parsed = text !== undefined
                ? parseErrorPayload(text, p.isCommunityPath && ct.includes("json"), res.status, endpoint, hooks)
                : { parsedJson: false }
              qualify()

              const retryAfterSec = res.status === 429 || res.status === 503
                ? parseRetryAfterSec(res.headers.get("retry-after"))
                : undefined
              const classified = classifyApiError({
                status: res.status,
                isJson: ct.includes("json") && parsed.parsedJson,
                serverError: parsed.serverError,
                domainCode: parsed.domainCode,
                serverCode: parsed.serverCode,
                communityCode: parsed.communityError?.code,
                params: parsed.params,
                details: parsed.details,
                traceId,
                retryAfterSec,
              })
              const err = parsed.communityError
                ? new AlookCommunityError(
                  parsed.communityError,
                  res.status,
                  classified.message,
                  endpoint,
                  classified.meta,
                )
                : new AlookApiError(classified.message, res.status, parsed.details, endpoint, classified.meta)
              throwRequestError(err)
            }
          }
        }
      } finally {
        attempt.cleanup()
      }

      if (shouldRetryLagging || shouldRetryAfterTransportError) {
        qualify()
        await sleepAbortable(retryDelayMs, p.init.signal)
        qualify()
      }
    }
  }

  const request = async <T>(path: string, options?: AlookRequestOptions): Promise<T> => {
    const rest = options ?? {}
    const qualify = makeQualify(rest)
    const target = communityReadTarget(path, rest.method)
    let reqOpts: AlookRequestOptions = rest

    if (hooks?.beforeRequest) {
      const updated = hooks.beforeRequest({ path, options: rest, target, qualify })
      const resolved = updated && "then" in updated ? await updated : updated
      if (resolved) reqOpts = resolved
    }

    const { res, text } = await fetchResponseAndBody(path, reqOpts)
    if (res.status === 204 || text === undefined) {
      qualify()
      return undefined as T
    }

    try {
      const body: unknown = JSON.parse(text)
      qualify()

      let decoded: unknown = body
      if (target) {
        const custom = hooks?.getCommunityReadDecoder?.()
        const decode = custom ?? (await import("./read-response")).decodeCommunityReadResponse
        if (!custom) qualify()
        decoded = decode(path, reqOpts.method, res, body, COMMUNITY_CONTRACT_VERSION)
      }

      hooks?.afterDecoded?.({ path, response: res, decoded, target, options: reqOpts })
      return decoded as T
    } catch (err) {
      qualify()
      if (isAbortError(err)) throw err
      if (path.startsWith("/api/community/")) {
        throwDecodeError(err, res.status, sanitizeClientErrorEndpoint(path) || undefined, hooks)
      }
      throw err
    }
  }

  return bindTransportMethods(request, fetchRaw, { baseUrl })
}
