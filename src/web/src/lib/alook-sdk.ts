import type { UserFeedbackReply } from "@alook/shared"
import { createAlookClient } from "@alook/sdk/client"
import {
  bindTransportMethods,
  cookieAuth,
  createAlookTransport,
  type AlookRequestOptions,
  type AlookTransportHooks,
} from "@alook/sdk/transport"
import { apiFetch } from "@/lib/api/client"
import { OwnerEgressDeniedError, normalizeOwnerAuthPath } from "@/lib/owner-auth/sign-context"

const RAW_BLOCKED_PATTERNS: readonly [readonly string[], RegExp][] = [
  [["POST"], /^\/api\/community\/channels\/[^/]+\/messages$/],
  [["POST"], /^\/api\/community\/messages\/forward$/],
  [["PUT"], /^\/api\/community\/owner-security\/inventory$/],
  [["POST"], /^\/api\/community\/bots\/[^/]+\/(?:pii|local-triggers|diagnostics|webhooks)$/],
  [["POST"], /^\/api\/community\/bots\/[^/]+\/webhooks\/[^/]+\/(?:allow-sender|im-qr)$/],
  [["POST"], /^\/api\/community\/bots\/[^/]+\/triggers\/[^/]+\/email\/connect$/],
  [["POST"], /^\/api\/community\/bots\/[^/]+\/email-approvals\/[^/]+\/decide$/],
  [["POST"], /^\/api\/community\/machines\/[^/]+\/(?:accounts|update|runtimes\/[^/]+\/update)$/],
  [["DELETE"], /^\/api\/community\/machines\/[^/]+$/],
  [["POST"], /^\/api\/community\/bots$/],
  [["PATCH", "DELETE"], /^\/api\/community\/bots\/[^/]+(?:\/(?:active|webhooks\/[^/]+))?$/],
  [["PATCH"], /^\/api\/community\/bots\/(?:creation|trigger)-requests\/[^/]+$/],
]

export function assertRawTransportAllowed(method: string, rawPath: string): void {
  const upper = method.toUpperCase()
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") return
  const pathname = normalizeOwnerAuthPath(rawPath)
  for (const [methods, re] of RAW_BLOCKED_PATTERNS) {
    if (methods.includes(upper) && re.test(pathname)) {
      throw new OwnerEgressDeniedError(
        "RAW_TRANSPORT_SIGNING_BYPASS",
        `Signed mutation must use apiFetch: ${upper} ${pathname}`,
      )
    }
  }
}

const rawEgressHooks: AlookTransportHooks = {
  beforeRequest: ({ path, options }) => {
    assertRawTransportAllowed(options.method ?? "GET", path)
    return undefined
  },
}

const rawTransport = createAlookTransport({ baseUrl: "", auth: cookieAuth(), hooks: rawEgressHooks })
const rawFor = (fetchImpl?: typeof fetch) =>
  fetchImpl
    ? createAlookTransport({ baseUrl: "", auth: cookieAuth(), fetch: fetchImpl, hooks: rawEgressHooks })
    : rawTransport
const lazyApiFetch = <T>(path: string, options?: AlookRequestOptions) => apiFetch<T>(path, options)

export const webSdk = createAlookClient({
  transport: bindTransportMethods(lazyApiFetch, rawTransport.fetchRaw, { omitDefaultGetMethod: true }),
})

const DEVICES = "/api/community/notifications/devices"
const LIVE_ACTIVITY_TOKEN = "/api/community/notifications/live-activity-token"

export const webInternalTransport = {
  registerPushDevice: (payload: Record<string, unknown>, fetchImpl?: typeof fetch, opts?: AlookRequestOptions) =>
    rawFor(fetchImpl).fetchRaw(DEVICES, { ...opts, method: "POST", body: JSON.stringify(payload) }),
  unregisterPushDevice: (
    installationId: string,
    proof?: Record<string, unknown>,
    fetchImpl?: typeof fetch,
    opts?: AlookRequestOptions,
  ) => rawFor(fetchImpl).fetchRaw(`${DEVICES}/${encodeURIComponent(installationId)}`, {
    ...opts,
    method: "DELETE",
    ...(proof ? { body: JSON.stringify(proof) } : {}),
  }),
  registerLiveActivityToken: (
    payload: { installationId: string; kind: "start" | "update"; token: string | null },
    fetchImpl?: typeof fetch,
    opts?: AlookRequestOptions,
  ) => rawFor(fetchImpl).fetchRaw(LIVE_ACTIVITY_TOKEN, {
    ...opts,
    method: "POST",
    body: JSON.stringify(payload),
  }),
  postFunnelEvents: (event?: string, opts?: AlookRequestOptions) =>
    rawTransport.fetchRaw("/api/community/analytics/funnel-events", {
      ...opts,
      ...(event ? { query: { event } } : {}),
      method: "POST",
    }),
  fetchShareImageAvatar: (identityId: string, fetchImpl?: typeof fetch, opts?: AlookRequestOptions) =>
    rawFor(fetchImpl).fetchRaw(`/api/community/share-image/avatar/${encodeURIComponent(identityId)}`, opts),
  fetchLiveStatusAvatar: (avatarPath: string, fetchImpl?: typeof fetch, opts?: AlookRequestOptions) =>
    rawFor(fetchImpl).fetchRaw(avatarPath, opts),
  submitUserFeedback: (payload: { text: string }, opts?: AlookRequestOptions) =>
    lazyApiFetch<{ kind: "user_feedback"; createdAt: string }>("/api/community/platform/user-feedback", {
      ...opts,
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getLatestUserFeedbackReply: (opts?: AlookRequestOptions) =>
    lazyApiFetch<{ reply: UserFeedbackReply | null }>("/api/community/platform/user-feedback/latest-reply", opts),
  updateUserFeedbackReplyState: (
    payload: { id: string; action: "read" | "dismiss" },
    opts?: AlookRequestOptions,
  ) =>
    lazyApiFetch<{ ok: true; updated: boolean }>("/api/community/platform/user-feedback/reply-state", {
      ...opts,
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getOwnerSecurityInventory: <T = unknown>(opts?: AlookRequestOptions) =>
    lazyApiFetch<T>("/api/community/owner-security/inventory", opts),
  putOwnerSecurityInventory: <T = unknown>(payload: Record<string, unknown>, opts?: AlookRequestOptions) =>
    lazyApiFetch<T>("/api/community/owner-security/inventory", {
      ...opts,
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  clearOwnerSecurityBlocks: <T = unknown>(opts?: AlookRequestOptions) =>
    lazyApiFetch<T>("/api/community/owner-security/blocks/clear", {
      ...opts,
      method: "POST",
    }),
  getFeatureSpotlightState: <T = unknown>(opts?: AlookRequestOptions) =>
    lazyApiFetch<T>("/api/community/users/me/spotlights", opts),
  dismissFeatureSpotlight: <T = unknown>(
    spotlightId: string,
    payload: { action: string },
    opts?: AlookRequestOptions,
  ) =>
    lazyApiFetch<T>(`/api/community/users/me/spotlights/${encodeURIComponent(spotlightId)}/dismiss`, {
      ...opts,
      method: "POST",
      body: JSON.stringify(payload),
    }),
  fetchPageAssetRaw: (url: string, opts?: AlookRequestOptions) =>
    rawTransport.fetchRaw(url, opts),
  savePageAssetRaw: (url: string, body: FormData, opts?: AlookRequestOptions) =>
    rawTransport.fetchRaw(url, { ...opts, method: "POST", body }),
}
