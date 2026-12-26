import { sanitizeClientErrorEndpoint } from "@alook/shared/client-errors"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import {
  AlookApiError,
  AlookCommunityError,
  AlookResourceError,
  AlookSchemaMismatchError,
  AlookUnauthorizedError,
  type CommunityApiErrorPayload,
  getReadableErrorMessage,
  isAbortError,
  isSchemaMismatchError,
  parseCommunityReadError,
} from "./errors"
import { communityReadTarget, type CommunityReadTarget } from "./read-target"

export const SESSION_ACCOUNT_HEADER = "X-Alook-Account-Id"
export const SESSION_ACCOUNT_MISMATCH_HEADER = "X-Alook-Account-Mismatch"
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"

const SERVER_BEHIND_RETRY_BASE_DELAYS_MS = [150, 400, 900] as const
const SERVER_BEHIND_RETRY_MAX_JITTER_MS = 50
const POSITIVE_CONTRACT_INTEGER_RE = /^[1-9]\d*$/

export type AlookQueryParams = Record<string, string | number | boolean | null | undefined>

export type AlookRequestOptions = RequestInit & {
  assertActive?: () => void
  onUnauthorized?: () => Promise<boolean>
  authenticationAccount?: string
  idempotencyKey?: string
  query?: AlookQueryParams
}

export type AlookAuthAdapter = {
  apply(
    headers: Headers,
    init: RequestInit,
    context: {
      path: string
      isCommunityPath: boolean
      accountId?: string
    },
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
  beforeRequest?: (context: {
    path: string
    options: AlookRequestOptions
    target: CommunityReadTarget | null
    qualify: () => void
  }) => Promise<AlookRequestOptions | void> | AlookRequestOptions | void
  afterDecoded?: (context: {
    path: string
    response: Response
    decoded: unknown
    target: CommunityReadTarget | null
    options: AlookRequestOptions
  }) => void
  onUnauthorized?: (context: {
    path: string
    endpoint?: string
    authenticationAccount?: string
    requestOnUnauthorized?: () => Promise<boolean>
  }) => Promise<void> | void
  onSchemaMismatch?: (expectedVersion: number) => Error
  onServerBehind?: (context: { version: number; status: number; endpoint?: string }) => void
  onParseError?: (context: { error: unknown; status: number; endpoint?: string }) => void
  getCommunityReadDecoder?: () => AlookCommunityReadDecoder | null
  assertActive?: () => void
}

export type AlookTransportOptions = {
  baseUrl?: string
  auth?: AlookAuthAdapter
  fetch?: typeof fetch
  hooks?: AlookTransportHooks
}

export type AlookTransport = {
  fetchRaw(path: string, options?: AlookRequestOptions): Promise<Response>
  fetchResponse(path: string, options?: AlookRequestOptions): Promise<Response>
  request<T>(path: string, options?: AlookRequestOptions): Promise<T>
  get<T>(path: string, options?: AlookRequestOptions): Promise<T>
  post<T>(path: string, body?: unknown, options?: AlookRequestOptions): Promise<T>
  put<T>(path: string, body?: unknown, options?: AlookRequestOptions): Promise<T>
  patch<T>(path: string, body?: unknown, options?: AlookRequestOptions): Promise<T>
  delete<T>(path: string, options?: AlookRequestOptions): Promise<T>
}

export function cookieAuth(options?: {
  accountId?: string | (() => string | undefined)
}): AlookAuthAdapter {
  return {
    apply(headers, init, context) {
      init.credentials = init.credentials ?? "include"
      if (!context.isCommunityPath) return
      const resolved = context.accountId
        ?? (typeof options?.accountId === "function" ? options.accountId() : options?.accountId)
      if (resolved) {
        headers.set(SESSION_ACCOUNT_HEADER, resolved)
      }
    },
  }
}

export function tokenAuth(token: string | (() => string)): AlookAuthAdapter {
  return {
    apply(headers) {
      const value = typeof token === "function" ? token() : token
      if (value) {
        headers.set("Authorization", `Bearer ${value}`)
      }
    },
  }
}

export function buildQueryString(params?: AlookQueryParams): string {
  if (!params) return ""
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    search.set(key, String(value))
  }
  return search.toString()
}

export function withQuery(path: string, params?: AlookQueryParams): string {
  const qs = buildQueryString(params)
  if (!qs) return path
  return path.includes("?") ? `${path}&${qs}` : `${path}?${qs}`
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) return ""
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl
}

function serializeRequestBody(body: unknown): BodyInit | undefined {
  if (body === undefined) return undefined
  if (
    typeof body === "string"
    || (typeof FormData !== "undefined" && body instanceof FormData)
    || (typeof Blob !== "undefined" && body instanceof Blob)
    || body instanceof ArrayBuffer
    || ArrayBuffer.isView(body)
    || body instanceof URLSearchParams
  ) {
    return body as BodyInit
  }
  return JSON.stringify(body)
}

function isLaggingCommunityContract(response: Response): boolean {
  const raw = response.headers.get(COMMUNITY_CONTRACT_HEADER)
  if (!raw || !POSITIVE_CONTRACT_INTEGER_RE.test(raw)) return false
  const version = Number(raw)
  return Number.isSafeInteger(version) && version > 0 && version < COMMUNITY_CONTRACT_VERSION
}

function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Cancelled request", "AbortError"))
  }
  return new Promise<void>((resolve, reject) => {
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
}

async function readEligibleResponseText(response: Response, qualify: () => void): Promise<string> {
  qualify()
  try {
    const text = await response.text()
    qualify()
    return text
  } catch (error) {
    qualify()
    throw error
  }
}

export function assertCommunityContractHeader(
  response: Response,
  path?: string,
  hooks?: Pick<AlookTransportHooks, "onSchemaMismatch" | "onServerBehind">,
): void {
  if (response.headers.get(COMMUNITY_CONTRACT_HEADER) === String(COMMUNITY_CONTRACT_VERSION)) return
  const endpoint = sanitizeClientErrorEndpoint(path || response.url) || undefined
  const version = Number(response.headers.get(COMMUNITY_CONTRACT_HEADER))
  if (Number.isSafeInteger(version) && version > COMMUNITY_CONTRACT_VERSION) {
    throw hooks?.onSchemaMismatch
      ? hooks.onSchemaMismatch(version)
      : new AlookSchemaMismatchError(version)
  }
  if (Number.isSafeInteger(version) && version > 0 && version < COMMUNITY_CONTRACT_VERSION) {
    hooks?.onServerBehind?.({ version, status: response.status, endpoint })
    const err = new Error(`Community server contract v${version} is behind client v${COMMUNITY_CONTRACT_VERSION}`)
    throw new AlookResourceError(err, response.status, endpoint)
  }
  throw new AlookResourceError(
    new Error("Community response protocol confirmation missing"),
    response.status,
    endpoint,
  )
}

export function createAlookTransport(config: AlookTransportOptions = {}): AlookTransport {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  const auth = config.auth
  const hooks = config.hooks

  const resolveFetch = (): typeof fetch => config.fetch ?? globalThis.fetch

  const prepareFetchArgs = (
    rawPath: string,
    options?: AlookRequestOptions,
  ): {
    path: string
    url: string
    isCommunityPath: boolean
    isSafeCommunityRead: boolean
    requestInit: RequestInit
    assertActive?: () => void
    onUnauthorized?: () => Promise<boolean>
    authenticationAccount?: string
  } => {
    const {
      assertActive,
      onUnauthorized,
      authenticationAccount,
      idempotencyKey,
      query,
      ...request
    } = options ?? {}
    const path = withQuery(rawPath, query)
    const isCommunityPath = path.startsWith("/api/community/")
    const normalizedMethod = (request.method ?? "GET").toUpperCase()
    const isSafeCommunityRead = isCommunityPath && (normalizedMethod === "GET" || normalizedMethod === "HEAD")
    const headers = new Headers(request.headers)
    if (isCommunityPath) {
      headers.set(COMMUNITY_CONTRACT_HEADER, String(COMMUNITY_CONTRACT_VERSION))
    }
    if (idempotencyKey && !headers.has(IDEMPOTENCY_KEY_HEADER)) {
      headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey)
    }
    if (!headers.has("Content-Type") && !(typeof FormData !== "undefined" && request.body instanceof FormData)) {
      headers.set("Content-Type", "application/json")
    }
    const requestInit: RequestInit = {
      ...request,
      ...(isCommunityPath ? { cache: "no-store" as const } : {}),
      headers,
    }
    if (auth) {
      auth.apply(headers, requestInit, {
        path,
        isCommunityPath,
        accountId: authenticationAccount,
      })
    } else if (isCommunityPath && authenticationAccount) {
      headers.set(SESSION_ACCOUNT_HEADER, authenticationAccount)
    }
    return {
      path,
      url: baseUrl + path,
      isCommunityPath,
      isSafeCommunityRead,
      requestInit,
      assertActive,
      onUnauthorized,
      authenticationAccount,
    }
  }

  const makeQualify = (options?: AlookRequestOptions) => () => {
    hooks?.assertActive?.()
    options?.assertActive?.()
    if (options?.signal?.aborted) {
      throw new DOMException("Cancelled request", "AbortError")
    }
  }

  const fetchRaw = async (rawPath: string, options?: AlookRequestOptions): Promise<Response> => {
    const qualify = makeQualify(options)
    qualify()
    const prepared = prepareFetchArgs(rawPath, options)
    const rawHeaders: Record<string, string> = {}
    const canonicalHeaderNames: Record<string, string> = {
      "content-type": "Content-Type",
      [COMMUNITY_CONTRACT_HEADER.toLowerCase()]: COMMUNITY_CONTRACT_HEADER,
      [SESSION_ACCOUNT_HEADER.toLowerCase()]: SESSION_ACCOUNT_HEADER,
      [IDEMPOTENCY_KEY_HEADER.toLowerCase()]: IDEMPOTENCY_KEY_HEADER,
      authorization: "Authorization",
    }
    ;(prepared.requestInit.headers as Headers).forEach((value, key) => {
      rawHeaders[canonicalHeaderNames[key.toLowerCase()] ?? key] = value
    })
    const doFetch = resolveFetch()
    const response = await doFetch(prepared.url, { ...prepared.requestInit, headers: rawHeaders })
    qualify()
    return response
  }

  const fetchResponse = async (rawPath: string, options?: AlookRequestOptions): Promise<Response> => {
    const prepared = prepareFetchArgs(rawPath, options)
    const endpoint = sanitizeClientErrorEndpoint(prepared.path) || undefined
    const assertEligible = makeQualify(options)
    assertEligible()

    const doFetch = resolveFetch()
    let res: Response
    for (let attempt = 0; ; attempt += 1) {
      try {
        assertEligible()
        res = await doFetch(prepared.url, prepared.requestInit)
      } catch (err) {
        assertEligible()
        if (err instanceof TypeError) {
          throw new AlookApiError("Unable to connect — check your network", 0, undefined, endpoint)
        }
        throw err
      }

      assertEligible()

      if (res.status === 409 && res.headers.get(SESSION_ACCOUNT_MISMATCH_HEADER) === "1") {
        throw new DOMException("Request account no longer matches session", "AbortError")
      }

      if (res.status === 401) {
        if (hooks?.onUnauthorized) {
          await hooks.onUnauthorized({
            path: prepared.path,
            endpoint,
            authenticationAccount: prepared.authenticationAccount,
            requestOnUnauthorized: prepared.onUnauthorized,
          })
        } else if (prepared.onUnauthorized && !(await prepared.onUnauthorized())) {
          throw new DOMException("Retired authentication transition", "AbortError")
        }
        throw new AlookUnauthorizedError(endpoint)
      }

      if (res.status === 429) {
        break
      }

      const attemptContentType = res.headers.get("Content-Type") ?? ""
      if (
        prepared.isSafeCommunityRead
        && (attemptContentType.includes("json") || res.status === 204)
        && isLaggingCommunityContract(res)
        && attempt < SERVER_BEHIND_RETRY_BASE_DELAYS_MS.length
      ) {
        void res.body?.cancel?.().catch(() => {})
        const baseDelay = SERVER_BEHIND_RETRY_BASE_DELAYS_MS[attempt]!
        const jitter = Math.floor(Math.random() * (SERVER_BEHIND_RETRY_MAX_JITTER_MS + 1))
        assertEligible()
        await sleepAbortable(baseDelay + jitter, prepared.requestInit.signal)
        assertEligible()
        continue
      }

      break
    }

    const contentType = res.headers.get("Content-Type") ?? ""
    if (prepared.isCommunityPath && res.status !== 429 && (contentType.includes("json") || res.status === 204)) {
      assertCommunityContractHeader(res, prepared.path, hooks)
    }

    if (!res.ok) {
      let serverError: string | undefined
      let details: string[] | undefined
      let communityError: CommunityApiErrorPayload | undefined
      const currentCommunityError = prepared.isCommunityPath && contentType.includes("json")
      let text: string | undefined
      try {
        text = await readEligibleResponseText(res, assertEligible)
      } catch (error) {
        assertEligible()
        if (isAbortError(error)) throw error
      }
      if (text !== undefined) {
        try {
          const body: unknown = JSON.parse(text)
          assertEligible()
          if (currentCommunityError) {
            if (
              typeof body === "object"
              && body !== null
              && "contractVersion" in body
              && Number.isSafeInteger(body.contractVersion)
              && Number(body.contractVersion) > COMMUNITY_CONTRACT_VERSION
            ) {
              throw new AlookSchemaMismatchError(Number(body.contractVersion))
            }
            const parsedError = parseCommunityReadError(body, COMMUNITY_CONTRACT_VERSION)
            communityError = parsedError
            serverError = parsedError.message
            details = parsedError.details
          } else if (typeof body === "object" && body !== null) {
            if ("error" in body && typeof body.error === "string") {
              serverError = body.error
            }
            if (
              "details" in body
              && Array.isArray(body.details)
              && body.details.every((detail) => typeof detail === "string")
            ) {
              details = body.details
            }
          }
        } catch (error) {
          assertEligible()
          if (isAbortError(error)) throw error
          if (currentCommunityError && res.status !== 429) {
            if (isSchemaMismatchError(error)) {
              throw hooks?.onSchemaMismatch
                ? hooks.onSchemaMismatch(error.expectedVersion)
                : error
            }
            hooks?.onParseError?.({ error, status: res.status, endpoint })
            throw new AlookResourceError(error, res.status, endpoint)
          }
        }
      }

      assertEligible()

      const responseError = (message: string) => (
        communityError
          ? new AlookCommunityError(communityError, res.status, message, endpoint)
          : new AlookApiError(message, res.status, details, endpoint)
      )
      if (res.status === 429) {
        throw responseError("Please wait a moment before trying again")
      }
      if (res.status >= 500) {
        throw responseError(
          getReadableErrorMessage(serverError, details) || "Something went wrong — please try again",
        )
      }
      throw responseError(getReadableErrorMessage(serverError, details) || "Something went wrong")
    }

    return res
  }

  const request = async <T>(rawPath: string, options?: AlookRequestOptions): Promise<T> => {
    const initialOptions = options ?? {}
    const path = withQuery(rawPath, initialOptions.query)
    const { query: _query, ...optionsWithoutQuery } = initialOptions
    const qualify = makeQualify(optionsWithoutQuery)
    const target = communityReadTarget(path, optionsWithoutQuery.method)
    let requestOptions: AlookRequestOptions = optionsWithoutQuery
    if (hooks?.beforeRequest) {
      const updated = hooks.beforeRequest({
        path,
        options: optionsWithoutQuery,
        target,
        qualify,
      })
      const resolved: AlookRequestOptions | void =
        updated && typeof (updated as PromiseLike<AlookRequestOptions | void>).then === "function"
          ? await (updated as PromiseLike<AlookRequestOptions | void>)
          : (updated as AlookRequestOptions | void)
      if (resolved) {
        requestOptions = resolved
      }
    }
    const res = await fetchResponse(path, requestOptions)
    if (res.status === 204) {
      qualify()
      return undefined as T
    }
    const text = await readEligibleResponseText(res, qualify)
    try {
      const body: unknown = JSON.parse(text)
      qualify()
      let decoded: unknown = body
      if (target) {
        const registeredDecoder = hooks?.getCommunityReadDecoder?.() ?? null
        if (registeredDecoder) {
          decoded = registeredDecoder(path, requestOptions.method, res, body, COMMUNITY_CONTRACT_VERSION)
        } else {
          const { decodeCommunityReadResponse } = await import("./read-response")
          qualify()
          decoded = decodeCommunityReadResponse(path, requestOptions.method, res, body, COMMUNITY_CONTRACT_VERSION)
        }
      }
      hooks?.afterDecoded?.({
        path,
        response: res,
        decoded,
        target,
        options: requestOptions,
      })
      return decoded as T
    } catch (error) {
      qualify()
      if (isAbortError(error)) throw error
      if (path.startsWith("/api/community/")) {
        if (isSchemaMismatchError(error)) {
          throw hooks?.onSchemaMismatch
            ? hooks.onSchemaMismatch(error.expectedVersion)
            : error
        }
        const endpoint = sanitizeClientErrorEndpoint(path) || undefined
        hooks?.onParseError?.({ error, status: res.status, endpoint })
        throw new AlookResourceError(error, res.status, endpoint)
      }
      throw error
    }
  }

  return {
    fetchRaw,
    fetchResponse,
    request,
    get: <T>(path: string, options?: AlookRequestOptions) =>
      request<T>(path, { ...options, method: "GET" }),
    post: <T>(path: string, body?: unknown, options?: AlookRequestOptions) =>
      request<T>(path, {
        ...options,
        method: "POST",
        ...(body !== undefined ? { body: serializeRequestBody(body) } : {}),
      }),
    put: <T>(path: string, body?: unknown, options?: AlookRequestOptions) =>
      request<T>(path, {
        ...options,
        method: "PUT",
        ...(body !== undefined ? { body: serializeRequestBody(body) } : {}),
      }),
    patch: <T>(path: string, body?: unknown, options?: AlookRequestOptions) =>
      request<T>(path, {
        ...options,
        method: "PATCH",
        ...(body !== undefined ? { body: serializeRequestBody(body) } : {}),
      }),
    delete: <T>(path: string, options?: AlookRequestOptions) =>
      request<T>(path, { ...options, method: "DELETE" }),
  }
}
