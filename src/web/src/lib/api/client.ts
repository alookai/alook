import { createStore } from "@tanstack/store"
import { sanitizeClientErrorEndpoint } from "@alook/shared/client-errors"
import { COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import {
  assertCommunityContractHeader as assertSdkCommunityContractHeader, cookieAuth, createAlookTransport,
  type AlookCommunityReadDecoder, type AlookRequestOptions, type AlookTransportHooks,
} from "@alook/sdk/transport"
import { discoverDocumentUpdate, requestBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { reportClientError } from "@/lib/client-errors"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import { triggerActiveUserWsNetworkProbe } from "@/lib/ws-network-probe-bridge"
import { isOwnerSignCancelled, needsLazyOwnerSigning, stripOwnerSignContext } from "@/lib/owner-auth/sign-context"
import {
  ApiError, formatApiError, getErrorMessage, isAbortError, UnauthorizedError,
  type FeatureErrorMap, type FormattedApiError,
} from "@/lib/errors"

export type CommunityReadResponseDecoder = AlookCommunityReadDecoder
export type ApiRequestOptions = AlookRequestOptions
export const ACCOUNT_DELETED_SIGN_IN_PATH = "/sign-in?account_deleted=1"

let registeredDecoder: CommunityReadResponseDecoder | null = null
export const registerCommunityReadDecoder = (decoder: CommunityReadResponseDecoder | null): void => {
  registeredDecoder = decoder
}

let lastSwUpdateAt = Number.NEGATIVE_INFINITY
function triggerServiceWorkerUpdateBestEffort(): void {
  try {
    const now = Date.now()
    if (now >= lastSwUpdateAt && now - lastSwUpdateAt < 30_000) return
    lastSwUpdateAt = now
    void discoverDocumentUpdate().catch(() => {})
  } catch { /* best-effort */ }
}

const MOCK_NET = process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_MOCK_NETWORK === "true"
const MOCK_DELAY_MS = parseInt(process.env.NEXT_PUBLIC_MOCK_NETWORK_DELAY_MS || "300", 10) || 300
let mockNetworkLogged = false

const deletionTransitions = createStore(new Map<string, symbol>())
type DeletionTransition = { key: string; id: symbol }

export function beginAccountDeletionAuthTransition(accountId: string): DeletionTransition {
  if (!accountId) throw new DOMException("Missing deletion account", "AbortError")
  const lease = { key: accountId, id: Symbol() }
  deletionTransitions.setState((state) => new Map(state).set(lease.key, lease.id))
  return lease
}

export function cancelAccountDeletionAuthTransition(lease: DeletionTransition) {
  deletionTransitions.setState((state) => {
    if (state.get(lease.key) !== lease.id) return state
    const next = new Map(state)
    next.delete(lease.key)
    return next
  })
}

export const hasAccountDeletionAuthTransition = (accountId?: string | null) =>
  Boolean(accountId && deletionTransitions.get().has(accountId))

export function redirectToSignIn(accountId?: string | null) {
  if (typeof window === "undefined" || hasAccountDeletionAuthTransition(accountId)) return
  window.location.assign(new URL("/sign-in", window.location.origin))
}

type LocalBridgeCtx = { machineId: string; module: typeof import("@/lib/community/notifications/desktop-local-bridge") }
const localBridgeContexts = new WeakMap<AlookRequestOptions, LocalBridgeCtx>()

const webContractHooks: Pick<AlookTransportHooks, "onSchemaMismatch" | "onServerBehind"> = {
  onSchemaMismatch: (version) => requestBusinessSchemaUpdate(version),
  onServerBehind: ({ version, status, endpoint }) => {
    triggerServiceWorkerUpdateBestEffort()
    const err = new Error(`Community server contract v${version} is behind client v${COMMUNITY_CONTRACT_VERSION}`)
    reportClientError(err, {
      kind: "sw_update_failed",
      boundary: "community_contract_header",
      code: "server_behind_client",
      state: { expectedSchemaVersion: version, httpStatus: status, ...(endpoint ? { endpoint } : {}) },
    })
  },
}

const ROUTINE_API_ERROR_STATUSES = new Set([400, 401, 404, 409, 410, 422])
const CLIENT_ERROR_DIGEST_RE = /^[A-Za-z0-9_-]{1,64}$/
const API_ERROR_DEDUPE_TTL_MS = 30_000
const API_ERROR_DEDUPE_MAX_ENTRIES = 64
const CRITICAL_FUNNEL_ANY_METHOD_RES = [
  /^\/api\/community\/machines\/pair(?:\/|$)/,
  /^\/api\/community\/machines\/[^/]+\/reconnect(?:\/|$)/,
  /^\/api\/community\/billing(?:\/|$)/,
  /^\/api\/community\/users\/me\/account-deletion(?:\/|$)/,
  /^\/api\/community\/me\/delete-account(?:\/|$)/,
] as const
const CRITICAL_FUNNEL_POST_RES = [
  /^\/api\/community\/servers\/[^/]+\/invites$/,
  /^\/api\/community\/invites\/[^/]+\/join$/,
  /^\/api\/community\/bots$/,
  /^\/api\/community\/servers$/,
  /^\/api\/community\/channels$/,
] as const

const apiErrorDedupeMap = new Map<string, number>()

function normalizeApiPathname(rawPath: string): string {
  const trimmed = rawPath.trim()
  const withoutOrigin = /^https?:\/\//i.test(trimmed)
    ? trimmed.replace(/^https?:\/\/[^/?#]*/i, "")
    : trimmed
  const clean = (withoutOrigin.split(/[?#]/, 1)[0] ?? "").replace(/\/+$/, "")
  return clean || "/"
}

function isTelemetrySelfPath(pathname: string): boolean {
  return (
    pathname === "/api/client-errors"
    || pathname.startsWith("/api/client-errors/")
    || pathname === "/api/analytics"
    || pathname.startsWith("/api/analytics/")
  )
}

function isCriticalApiFunnel(method: string, pathname: string): boolean {
  if (CRITICAL_FUNNEL_ANY_METHOD_RES.some((re) => re.test(pathname))) return true
  return method === "POST" && CRITICAL_FUNNEL_POST_RES.some((re) => re.test(pathname))
}

function resolveApiErrorTelemetryCode(error: ApiError, isCriticalFunnel: boolean): string | null {
  if (ROUTINE_API_ERROR_STATUSES.has(error.status)) return null
  if (error.status === 403 && !error.isJson) return "non_json_403"
  if (error.status >= 500 && error.status <= 599) return `http_${error.status}`
  if (!isCriticalFunnel) return null
  if (error.kind === "timeout") return "timeout"
  if (error.kind === "network") return "network_error"
  if (error.status === 429) return "rate_limited"
  if (error.status === 403) return "permission_denied"
  return null
}

function shouldDedupeApiError(key: string, now: number): boolean {
  const prev = apiErrorDedupeMap.get(key)
  if (prev !== undefined && now >= prev && now - prev < API_ERROR_DEDUPE_TTL_MS) {
    return true
  }
  apiErrorDedupeMap.delete(key)
  apiErrorDedupeMap.set(key, now)
  if (apiErrorDedupeMap.size > API_ERROR_DEDUPE_MAX_ENTRIES) {
    for (const oldest of apiErrorDedupeMap.keys()) {
      apiErrorDedupeMap.delete(oldest)
      break
    }
  }
  return false
}

export function resetApiErrorTelemetryForTests(): void {
  apiErrorDedupeMap.clear()
}

export function reportApiRequestFailure(
  error: ApiError,
  context: { method: string; path: string },
): boolean {
  const pathname = normalizeApiPathname(context.path)
  if (isTelemetrySelfPath(pathname)) return false
  const isCriticalFunnel = isCriticalApiFunnel(context.method.toUpperCase(), pathname)
  const code = resolveApiErrorTelemetryCode(error, isCriticalFunnel)
  if (!code) return false

  const boundary = isCriticalFunnel ? "api_critical_funnel" : "api_client"
  const endpoint = sanitizeClientErrorEndpoint(pathname)
    || sanitizeClientErrorEndpoint(error.endpoint)
    || undefined
  const dedupeKey = `${boundary}|${endpoint ?? ""}|${error.status}|${error.isJson ? 1 : 0}|${code}`
  if (shouldDedupeApiError(dedupeKey, Date.now())) return false

  const safeDigest = error.traceId && CLIENT_ERROR_DIGEST_RE.test(error.traceId)
    ? error.traceId
    : undefined

  return reportClientError(error, {
    kind: "api_request_failed",
    boundary,
    code,
    noStack: true,
    state: {
      httpStatus: error.status,
      ...(endpoint ? { endpoint } : {}),
      isJson: error.isJson,
      ...(safeDigest ? { digest: safeDigest } : {}),
    },
  })
}

const webTransport = createAlookTransport({
  baseUrl: "",
  auth: cookieAuth(),
  hooks: {
    ...webContractHooks,
    getCommunityReadDecoder: () => registeredDecoder,
    onParseError: () => triggerServiceWorkerUpdateBestEffort(),
    onRequestError: (error, context) => {
      reportApiRequestFailure(error, context)
      const method = context.method.toUpperCase()
      const pathname = normalizeApiPathname(context.path)
      if (
        error.status === 0
        && method !== "GET"
        && method !== "HEAD"
        && method !== "OPTIONS"
        && !isTelemetrySelfPath(pathname)
      ) {
        triggerActiveUserWsNetworkProbe("mutation_timeout")
      }
    },

    onUnauthorized: async ({ endpoint, authenticationAccount, requestOnUnauthorized, traceId, isJson }) => {
      if (hasAccountDeletionAuthTransition(authenticationAccount)) {
        throw new UnauthorizedError(endpoint, { traceId, isJson })
      }
      if (requestOnUnauthorized && !(await requestOnUnauthorized())) {
        throw new DOMException("Retired authentication transition", "AbortError")
      }
      redirectToSignIn(authenticationAccount)
    },

    beforeRequest: ({ path, options, target, qualify }) => {
      qualify()
      const needsBridge = target?.resource === "posted"
      const method = (options.method ?? "GET").toUpperCase()
      const pathname = normalizeApiPathname(path)
      const isMutation = method !== "GET" && method !== "HEAD" && method !== "OPTIONS"
      const ownerAccount = typeof options.authenticationAccount === "string" ? options.authenticationAccount : undefined
      const needsOwnerAuth = isMutation && needsLazyOwnerSigning(method, pathname, options, ownerAccount)
      if (!MOCK_NET && !needsBridge && !needsOwnerAuth) {
        return stripOwnerSignContext(options) !== options ? stripOwnerSignContext(options) : undefined
      }
      return (async () => {
        if (MOCK_NET) {
          if (!mockNetworkLogged) {
            console.info(`[Mock Network] Enabled — ${MOCK_DELAY_MS}ms delay on all API requests`)
            mockNetworkLogged = true
          }
          await new Promise((resolve) => setTimeout(resolve, MOCK_DELAY_MS))
        }

        let current: AlookRequestOptions = options
        let changed = false

        if (needsOwnerAuth) {
          qualify()
          const signer = await import("@/lib/owner-auth/owner-signer")
          qualify()
          const probeProtection = () =>
            webTransport.request<{ inventory?: { rootKeyId?: string | null } }>(
              "/api/community/owner-security/inventory",
              {
                ...(options.authenticationAccount
                  ? { authenticationAccount: options.authenticationAccount }
                  : {}),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.onUnauthorized ? { onUnauthorized: options.onUnauthorized } : {}),
                ...(options.assertActive ? { assertActive: options.assertActive } : {}),
              },
            )
          const signed = await signer.prepareSignedHttpRequest(path, current, qualify, probeProtection)
          if (signed) {
            current = signed
            changed = true
          }
        } else {
          const stripped = stripOwnerSignContext(current)
          if (stripped !== current) {
            current = stripped
            changed = true
          }
        }

        if (needsBridge) {
          qualify()
          const mod = await import("@/lib/community/notifications/desktop-local-bridge")
          qualify()
          const entry = Object.entries(mod.getLocalBridgeHeader())[0]
          if (entry) {
            const [headerName, machineId] = entry
            const headers = new Headers(current.headers)
            if (!headers.has(headerName)) headers.set(headerName, machineId)
            current = { ...current, headers }
            localBridgeContexts.set(current, { machineId, module: mod })
            changed = true
          }
        }

        return changed ? current : undefined
      })()
    },

    afterDecoded: ({ response, decoded, options }) => {
      const ctx = localBridgeContexts.get(options)
      if (!ctx || response.status !== 201 || !decoded || typeof decoded !== "object") return
      if (!("localWakes" in decoded)) return
      const wakes = (decoded as { localWakes?: unknown }).localWakes
      if (Array.isArray(wakes) && wakes.length > 0) void ctx.module.pushLocalWakesBestEffort(ctx.machineId, wakes)
    },
  },
})

export const assertCommunityContractHeader = (response: Response, path?: string): void =>
  assertSdkCommunityContractHeader(response, path, webContractHooks)

export const apiFetch = <T>(path: string, options?: ApiRequestOptions): Promise<T> =>
  webTransport.request<T>(path, options)

export { formatApiError, getErrorMessage, isOwnerSignCancelled, type FeatureErrorMap, type FormattedApiError }

export type ToastApiErrorOptions = {
  assertActive?: () => void
  map?: FeatureErrorMap
}

export function toastApiError(
  err: unknown,
  fallback: string,
  assertActiveOrOpts?: (() => void) | ToastApiErrorOptions,
): void {
  if (isAbortError(err) || isOwnerSignCancelled(err)) return
  if (err && typeof err === "object" && (err as { code?: unknown }).code === "OWNER_AUTH_REQUIRED") return
  const assertActive = typeof assertActiveOrOpts === "function"
    ? assertActiveOrOpts
    : assertActiveOrOpts?.assertActive
  const map = typeof assertActiveOrOpts === "function"
    ? undefined
    : assertActiveOrOpts?.map
  triggerMobileHaptic("error")
  void import("sonner")
    .then(({ toast }) => {
      assertActive?.()
      toast.error(getErrorMessage(err, fallback, map))
    })
    .catch(() => {})
}
