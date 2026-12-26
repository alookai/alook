import { createStore } from "@tanstack/store"
import { COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import {
  assertCommunityContractHeader as assertSdkCommunityContractHeader,
  cookieAuth,
  createAlookTransport,
  type AlookCommunityReadDecoder,
  type AlookRequestOptions,
  type AlookTransportHooks,
} from "@alook/sdk/transport"
import { discoverDocumentUpdate, requestBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { reportClientError } from "@/lib/client-errors"
import { ApiError, isAbortError } from "@/lib/errors"

export type CommunityReadResponseDecoder = AlookCommunityReadDecoder
export type ApiRequestOptions = AlookRequestOptions

let registeredCommunityReadDecoder: CommunityReadResponseDecoder | null = null

export function registerCommunityReadDecoder(decoder: CommunityReadResponseDecoder | null): void {
  registeredCommunityReadDecoder = decoder
}

export const ACCOUNT_DELETED_SIGN_IN_PATH = "/sign-in?account_deleted=1"
const SW_UPDATE_ON_PARSE_ERROR_COOLDOWN_MS = 30_000
let lastSwUpdateOnParseErrorAt = Number.NEGATIVE_INFINITY

function triggerServiceWorkerUpdateBestEffort(): void {
  try {
    const now = Date.now()
    if (now >= lastSwUpdateOnParseErrorAt && now - lastSwUpdateOnParseErrorAt < SW_UPDATE_ON_PARSE_ERROR_COOLDOWN_MS) {
      return
    }
    lastSwUpdateOnParseErrorAt = now
    void discoverDocumentUpdate().catch(() => {})
  } catch {
    // Best-effort recovery only.
  }
}

const MOCK_NETWORK_ENABLED = process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_MOCK_NETWORK === "true"
const MOCK_NETWORK_DELAY_MS = parseInt(process.env.NEXT_PUBLIC_MOCK_NETWORK_DELAY_MS || "300", 10) || 300
let mockNetworkLogged = false

const accountDeletionAuthTransitions = createStore(new Map<string, symbol>())
type AccountDeletionAuthTransition = { key: string; id: symbol }

export function beginAccountDeletionAuthTransition(accountId: string): AccountDeletionAuthTransition {
  if (!accountId) throw new DOMException("Missing deletion account", "AbortError")
  const lease = { key: accountId, id: Symbol() }
  accountDeletionAuthTransitions.setState((state) => new Map(state).set(lease.key, lease.id))
  return lease
}

export function cancelAccountDeletionAuthTransition(lease: AccountDeletionAuthTransition) {
  accountDeletionAuthTransitions.setState((state) => {
    if (state.get(lease.key) !== lease.id) return state
    const next = new Map(state)
    next.delete(lease.key)
    return next
  })
}

export function hasAccountDeletionAuthTransition(accountId?: string | null) {
  return Boolean(accountId && accountDeletionAuthTransitions.get().has(accountId))
}

/**
 * Leave the authenticated app with a full document navigation.
 *
 * API helpers do not have access to the Next router, and a 401 must discard
 * all in-memory authenticated state rather than preserve the current React
 * tree. Use an explicit same-origin absolute URL so this intentional hard
 * navigation is not mistaken for an internal client-side route transition.
 */
export function redirectToSignIn(accountId?: string | null) {
  if (typeof window === "undefined") return
  if (hasAccountDeletionAuthTransition(accountId)) return
  window.location.assign(new URL("/sign-in", window.location.origin))
}

type LocalBridgeContext = {
  machineId: string
  module: typeof import("@/lib/community/notifications/desktop-local-bridge")
}

const localBridgeContexts = new WeakMap<AlookRequestOptions, LocalBridgeContext>()

const webContractHooks: Pick<AlookTransportHooks, "onSchemaMismatch" | "onServerBehind"> = {
  onSchemaMismatch: (version) => requestBusinessSchemaUpdate(version),
  onServerBehind: ({ version, status, endpoint }) => {
    triggerServiceWorkerUpdateBestEffort()
    const err = new Error(`Community server contract v${version} is behind client v${COMMUNITY_CONTRACT_VERSION}`)
    reportClientError(err, {
      kind: "sw_update_failed",
      boundary: "community_contract_header",
      code: "server_behind_client",
      state: {
        expectedSchemaVersion: version,
        httpStatus: status,
        ...(endpoint ? { endpoint } : {}),
      },
    })
  },
}

const webTransportHooks: AlookTransportHooks = {
  ...webContractHooks,
  getCommunityReadDecoder: () => registeredCommunityReadDecoder,
  onParseError: () => {
    triggerServiceWorkerUpdateBestEffort()
  },
  onUnauthorized: async ({ endpoint, authenticationAccount, requestOnUnauthorized }) => {
    if (hasAccountDeletionAuthTransition(authenticationAccount)) {
      throw new ApiError("Unauthorized", 401, undefined, endpoint)
    }
    if (requestOnUnauthorized && !(await requestOnUnauthorized())) {
      throw new DOMException("Retired authentication transition", "AbortError")
    }
    redirectToSignIn(authenticationAccount)
  },
  beforeRequest: ({ options, target, qualify }) => {
    qualify()
    const needsDelay = MOCK_NETWORK_ENABLED
    const needsLocalBridge = target?.resource === "posted"
    if (!needsDelay && !needsLocalBridge) return undefined
    return (async () => {
      if (needsDelay) {
        if (!mockNetworkLogged) {
          console.info(`[Mock Network] Enabled — ${MOCK_NETWORK_DELAY_MS}ms delay on all API requests`)
          mockNetworkLogged = true
        }
        await new Promise((resolve) => setTimeout(resolve, MOCK_NETWORK_DELAY_MS))
      }
      if (!needsLocalBridge) return undefined
      qualify()
      const localBridgeModule = await import("@/lib/community/notifications/desktop-local-bridge")
      qualify()
      const localHeader = localBridgeModule.getLocalBridgeHeader()
      const firstEntry = Object.entries(localHeader)[0]
      if (!firstEntry) return undefined
      const [headerName, machineId] = firstEntry
      const mergedHeaders = new Headers(options.headers)
      if (!mergedHeaders.has(headerName)) {
        mergedHeaders.set(headerName, machineId)
      }
      const nextOptions: AlookRequestOptions = { ...options, headers: mergedHeaders }
      localBridgeContexts.set(nextOptions, { machineId, module: localBridgeModule })
      return nextOptions
    })()
  },
  afterDecoded: ({ response, decoded, options }) => {
    const context = localBridgeContexts.get(options)
    if (!context || response.status !== 201) return
    if (
      decoded
      && typeof decoded === "object"
      && "localWakes" in decoded
      && Array.isArray((decoded as { localWakes?: unknown }).localWakes)
      && (decoded as { localWakes: unknown[] }).localWakes.length > 0
    ) {
      void context.module.pushLocalWakesBestEffort(
        context.machineId,
        (decoded as { localWakes: unknown[] }).localWakes,
      )
    }
  },
}

const webTransport = createAlookTransport({
  baseUrl: "",
  auth: cookieAuth(),
  hooks: webTransportHooks,
})

export function assertCommunityContractHeader(response: Response, path?: string): void {
  assertSdkCommunityContractHeader(response, path, webContractHooks)
}

export function apiFetch<T>(path: string, options?: ApiRequestOptions): Promise<T> {
  return webTransport.request<T>(path, options)
}

export function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback
  if (err instanceof Error && err.message) return err.message
  return fallback
}

// Lazy import — this module is imported by every `src/lib/api/*` consumer
// (including non-community, server-agnostic callers under `src/lib/api.ts`'s
// re-exports), many of which run in plain-node test environments with no
// `document`. `sonner` injects a `<style>` tag at import time, which throws
// outside a real DOM. A top-level `import { toast } from "sonner"` would
// break every one of those call sites just for this optional feature.
export function toastApiError(err: unknown, fallback: string, assertActive?: () => void): void {
  if (isAbortError(err)) return
  void import("sonner")
    .then(({ toast }) => {
      assertActive?.()
      toast.error(getErrorMessage(err, fallback))
    })
    .catch(() => {})
}
