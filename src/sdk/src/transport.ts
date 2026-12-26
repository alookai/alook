import { sanitizeClientErrorEndpoint } from "@alook/shared/client-errors"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import {
  AlookApiError, AlookCommunityError, AlookResourceError, AlookSchemaMismatchError, AlookUnauthorizedError,
  type CommunityApiErrorPayload, getReadableErrorMessage, isAbortError, isSchemaMismatchError, parseCommunityReadError,
} from "./errors"
import { communityReadTarget, type CommunityReadTarget } from "./read-target"

export const SESSION_ACCOUNT_HEADER = "X-Alook-Account-Id"
export const SESSION_ACCOUNT_MISMATCH_HEADER = "X-Alook-Account-Mismatch"
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"
const RETRY_DELAYS_MS = [150, 400, 900] as const
const CANONICAL_HEADERS: Record<string, string> = {
  "content-type": "Content-Type", authorization: "Authorization",
  [COMMUNITY_CONTRACT_HEADER.toLowerCase()]: COMMUNITY_CONTRACT_HEADER,
  [SESSION_ACCOUNT_HEADER.toLowerCase()]: SESSION_ACCOUNT_HEADER,
  [IDEMPOTENCY_KEY_HEADER.toLowerCase()]: IDEMPOTENCY_KEY_HEADER,
}
export type AlookQueryParams = Record<string, string | number | boolean | null | undefined>
export type AlookRequestOptions = RequestInit & {
  assertActive?: () => void; onUnauthorized?: () => Promise<boolean>
  authenticationAccount?: string; idempotencyKey?: string; query?: AlookQueryParams
}
export type AlookAuthAdapter = {
  apply(headers: Headers, init: RequestInit, ctx: { path: string; isCommunityPath: boolean; accountId?: string }): void
}
export type AlookCommunityReadDecoder = (
  path: string, method: string | undefined, response: Response, value: unknown, requestedContract?: number,
) => unknown
export type AlookTransportHooks = {
  beforeRequest?: (ctx: { path: string; options: AlookRequestOptions; target: CommunityReadTarget | null; qualify: () => void }) =>
    Promise<AlookRequestOptions | void> | AlookRequestOptions | void
  afterDecoded?: (ctx: {
    path: string; response: Response; decoded: unknown; target: CommunityReadTarget | null; options: AlookRequestOptions
  }) => void
  onUnauthorized?: (ctx: {
    path: string; endpoint?: string; authenticationAccount?: string; requestOnUnauthorized?: () => Promise<boolean>
  }) => Promise<void> | void
  onSchemaMismatch?: (expectedVersion: number) => Error
  onServerBehind?: (ctx: { version: number; status: number; endpoint?: string }) => void
  onParseError?: (ctx: { error: unknown; status: number; endpoint?: string }) => void
  getCommunityReadDecoder?: () => AlookCommunityReadDecoder | null
  assertActive?: () => void
}
export type AlookTransportOptions = { baseUrl?: string; auth?: AlookAuthAdapter; fetch?: typeof fetch; hooks?: AlookTransportHooks }

export const cookieAuth = (options?: { accountId?: string | (() => string | undefined) }): AlookAuthAdapter => ({
  apply(headers, init, ctx) {
    init.credentials = init.credentials ?? "include"
    if (!ctx.isCommunityPath) return
    const id = ctx.accountId ?? (typeof options?.accountId === "function" ? options.accountId() : options?.accountId)
    if (id) headers.set(SESSION_ACCOUNT_HEADER, id)
  },
})
export const tokenAuth = (token: string | (() => string)): AlookAuthAdapter => ({
  apply(headers) {
    const value = typeof token === "function" ? token() : token
    if (value) headers.set("Authorization", `Bearer ${value}`)
  },
})
export const withQuery = (path: string, params?: AlookQueryParams): string => {
  if (!params) return path
  const search = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) search.set(k, String(v))
  const qs = search.toString()
  return qs ? `${path}${path.includes("?") ? "&" : "?"}${qs}` : path
}
export function serializeRequestBody(body: unknown): BodyInit | undefined {
  if (body === undefined) return undefined
  if (
    typeof body === "string" || (typeof FormData !== "undefined" && body instanceof FormData)
    || (typeof Blob !== "undefined" && body instanceof Blob) || body instanceof ArrayBuffer
    || ArrayBuffer.isView(body) || body instanceof URLSearchParams
  ) return body as BodyInit
  return JSON.stringify(body)
}
const isLagging = (res: Response): boolean => {
  const raw = res.headers.get(COMMUNITY_CONTRACT_HEADER)
  const v = raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : 0
  return Number.isSafeInteger(v) && v > 0 && v < COMMUNITY_CONTRACT_VERSION
}
const sleepAbortable = (ms: number, signal?: AbortSignal | null): Promise<void> =>
  signal?.aborted ? Promise.reject(new DOMException("Cancelled request", "AbortError")) : new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException("Cancelled request", "AbortError"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
async function readText(res: Response, qualify: () => void): Promise<string> {
  qualify()
  const text = await res.text().catch((err) => {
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
    const err = new Error(`Community server contract v${version} is behind client v${COMMUNITY_CONTRACT_VERSION}`)
    throw new AlookResourceError(err, response.status, endpoint)
  }
  throw new AlookResourceError(new Error("Community response protocol confirmation missing"), response.status, endpoint)
}
function throwDecodeError(err: unknown, status: number, endpoint: string | undefined, hooks?: AlookTransportHooks): never {
  if (isSchemaMismatchError(err)) throw hooks?.onSchemaMismatch ? hooks.onSchemaMismatch(err.expectedVersion) : err
  hooks?.onParseError?.({ error: err, status, endpoint })
  throw new AlookResourceError(err, status, endpoint)
}
function parseErrorPayload(
  text: string, isCommunityJson: boolean, status: number, endpoint: string | undefined, hooks?: AlookTransportHooks,
): { serverError?: string; details?: string[]; communityError?: CommunityApiErrorPayload } {
  try {
    const body: unknown = JSON.parse(text)
    if (isCommunityJson) {
      const cv = typeof body === "object" && body !== null && "contractVersion" in body ? body.contractVersion : undefined
      if (Number.isSafeInteger(cv) && Number(cv) > COMMUNITY_CONTRACT_VERSION) throw new AlookSchemaMismatchError(Number(cv))
      const communityError = parseCommunityReadError(body, COMMUNITY_CONTRACT_VERSION)
      return { communityError, serverError: communityError.message, details: communityError.details }
    }
    if (typeof body !== "object" || body === null) return {}
    const serverError = "error" in body && typeof body.error === "string" ? body.error : undefined
    const details = "details" in body && Array.isArray(body.details) && body.details.every((d) => typeof d === "string")
      ? body.details : undefined
    return { serverError, details }
  } catch (err) {
    if (isAbortError(err)) throw err
    if (isCommunityJson && status !== 429) throwDecodeError(err, status, endpoint, hooks)
    return {}
  }
}

export function createAlookTransport(config: AlookTransportOptions = {}) {
  const baseUrl = config.baseUrl ? config.baseUrl.replace(/\/$/, "") : ""
  const { auth, hooks } = config
  const doFetch = () => config.fetch ?? globalThis.fetch
  const makeQualify = (options?: AlookRequestOptions) => () => {
    hooks?.assertActive?.()
    options?.assertActive?.()
    if (options?.signal?.aborted) throw new DOMException("Cancelled request", "AbortError")
  }
  const prepare = (rawPath: string, options?: AlookRequestOptions) => {
    const { assertActive, onUnauthorized, authenticationAccount, idempotencyKey, query, ...req } = options ?? {}
    const path = withQuery(rawPath, query)
    const isCommunityPath = path.startsWith("/api/community/")
    const method = (req.method ?? "GET").toUpperCase()
    const headers = new Headers(req.headers)
    if (isCommunityPath) headers.set(COMMUNITY_CONTRACT_HEADER, String(COMMUNITY_CONTRACT_VERSION))
    if (idempotencyKey && !headers.has(IDEMPOTENCY_KEY_HEADER)) headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey)
    if (!headers.has("Content-Type") && !(typeof FormData !== "undefined" && req.body instanceof FormData)) {
      headers.set("Content-Type", "application/json")
    }
    const init: RequestInit = { ...req, ...(isCommunityPath ? { cache: "no-store" as const } : {}), headers }
    if (auth) auth.apply(headers, init, { path, isCommunityPath, accountId: authenticationAccount })
    else if (isCommunityPath && authenticationAccount) headers.set(SESSION_ACCOUNT_HEADER, authenticationAccount)
    return {
      path, url: baseUrl + path, isCommunityPath, isSafeRead: isCommunityPath && (method === "GET" || method === "HEAD"),
      init, assertActive, onUnauthorized, authenticationAccount,
    }
  }
  const fetchRaw = async (rawPath: string, options?: AlookRequestOptions): Promise<Response> => {
    makeQualify(options)()
    const p = prepare(rawPath, options)
    const headers: Record<string, string> = {}
    ;(p.init.headers as Headers).forEach((v, k) => { headers[CANONICAL_HEADERS[k.toLowerCase()] ?? k] = v })
    return doFetch()(p.url, { ...p.init, headers })
  }
  const fetchResponse = async (rawPath: string, options?: AlookRequestOptions): Promise<Response> => {
    const p = prepare(rawPath, options)
    const endpoint = sanitizeClientErrorEndpoint(p.path) || undefined
    const qualify = makeQualify(options)
    qualify()
    let res!: Response
    for (let attempt = 0; ; attempt += 1) {
      res = await doFetch()(p.url, p.init).catch((err) => {
        qualify()
        if (err instanceof TypeError) throw new AlookApiError("Unable to connect — check your network", 0, undefined, endpoint)
        throw err
      })
      qualify()
      if (res.status === 409 && res.headers.get(SESSION_ACCOUNT_MISMATCH_HEADER) === "1") {
        throw new DOMException("Request account no longer matches session", "AbortError")
      }
      if (res.status === 401) {
        if (hooks?.onUnauthorized) {
          await hooks.onUnauthorized({
            path: p.path, endpoint, authenticationAccount: p.authenticationAccount, requestOnUnauthorized: p.onUnauthorized,
          })
        } else if (p.onUnauthorized && !(await p.onUnauthorized())) {
          throw new DOMException("Retired authentication transition", "AbortError")
        }
        throw new AlookUnauthorizedError(endpoint)
      }
      const ct = res.headers.get("Content-Type") ?? ""
      if (res.status !== 429 && p.isSafeRead && (ct.includes("json") || res.status === 204)
        && isLagging(res) && attempt < RETRY_DELAYS_MS.length) {
        void res.body?.cancel?.().catch(() => {})
        qualify()
        await sleepAbortable(RETRY_DELAYS_MS[attempt]! + Math.floor(Math.random() * 51), p.init.signal)
        qualify()
        continue
      }
      break
    }
    const ct = res.headers.get("Content-Type") ?? ""
    if (p.isCommunityPath && res.status !== 429 && (ct.includes("json") || res.status === 204)) {
      assertCommunityContractHeader(res, p.path, hooks)
    }
    if (res.ok) return res
    const text = await readText(res, qualify).catch((err) => {
      qualify()
      if (isAbortError(err)) throw err
      return undefined
    })
    const parsed = text !== undefined ? parseErrorPayload(text, p.isCommunityPath && ct.includes("json"), res.status, endpoint, hooks) : {}
    qualify()
    const makeErr = (msg: string) => parsed.communityError
      ? new AlookCommunityError(parsed.communityError, res.status, msg, endpoint)
      : new AlookApiError(msg, res.status, parsed.details, endpoint)
    if (res.status === 429) throw makeErr("Please wait a moment before trying again")
    const readable = getReadableErrorMessage(parsed.serverError, parsed.details)
    throw makeErr(readable || (res.status >= 500 ? "Something went wrong — please try again" : "Something went wrong"))
  }
  const request = async <T>(rawPath: string, options?: AlookRequestOptions): Promise<T> => {
    const { query, ...rest } = options ?? {}
    const path = withQuery(rawPath, query)
    const qualify = makeQualify(rest)
    const target = communityReadTarget(path, rest.method)
    let reqOpts: AlookRequestOptions = rest
    if (hooks?.beforeRequest) {
      const updated = hooks.beforeRequest({ path, options: rest, target, qualify })
      const resolved: AlookRequestOptions | void =
        updated && typeof (updated as PromiseLike<AlookRequestOptions | void>).then === "function"
          ? await (updated as PromiseLike<AlookRequestOptions | void>)
          : (updated as AlookRequestOptions | void)
      if (resolved) reqOpts = resolved
    }
    const res = await fetchResponse(path, reqOpts)
    if (res.status === 204) {
      qualify()
      return undefined as T
    }
    const text = await readText(res, qualify)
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
      if (path.startsWith("/api/community/")) throwDecodeError(err, res.status, sanitizeClientErrorEndpoint(path) || undefined, hooks)
      throw err
    }
  }
  const withBody = (method: string, body: unknown, options?: AlookRequestOptions): AlookRequestOptions => ({
    ...options, method, ...(body !== undefined ? { body: serializeRequestBody(body) } : {}),
  })
  return {
    fetchRaw, fetchResponse, request,
    get: <T>(path: string, options?: AlookRequestOptions) => request<T>(path, { ...options, method: "GET" }),
    post: <T>(path: string, body?: unknown, options?: AlookRequestOptions) => request<T>(path, withBody("POST", body, options)),
    put: <T>(path: string, body?: unknown, options?: AlookRequestOptions) => request<T>(path, withBody("PUT", body, options)),
    patch: <T>(path: string, body?: unknown, options?: AlookRequestOptions) => request<T>(path, withBody("PATCH", body, options)),
    delete: <T>(path: string, options?: AlookRequestOptions) => request<T>(path, { ...options, method: "DELETE" }),
  }
}
export type AlookTransport = ReturnType<typeof createAlookTransport>
