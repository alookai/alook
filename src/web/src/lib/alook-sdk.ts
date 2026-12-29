import { createAlookClient } from "@alook/sdk/client"
import { bindTransportMethods, cookieAuth, createAlookTransport, type AlookRequestOptions } from "@alook/sdk/transport"
import { apiFetch } from "@/lib/api/client"

const rawTransport = createAlookTransport({ baseUrl: "", auth: cookieAuth() })
const rawFor = (fetchImpl?: typeof fetch) =>
  fetchImpl ? createAlookTransport({ baseUrl: "", auth: cookieAuth(), fetch: fetchImpl }) : rawTransport
const lazyApiFetch = <T>(path: string, options?: AlookRequestOptions) => apiFetch<T>(path, options)

export const webSdk = createAlookClient({
  transport: bindTransportMethods(lazyApiFetch, rawTransport.fetchRaw, { omitDefaultGetMethod: true }),
})

const DEVICES = "/api/community/notifications/devices"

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
  postFunnelEvents: (event?: string, opts?: AlookRequestOptions) =>
    rawTransport.fetchRaw("/api/community/analytics/funnel-events", {
      ...opts,
      ...(event ? { query: { event } } : {}),
      method: "POST",
    }),
  fetchShareImageAvatar: (identityId: string, fetchImpl?: typeof fetch, opts?: AlookRequestOptions) =>
    rawFor(fetchImpl).fetchRaw(`/api/community/share-image/avatar/${encodeURIComponent(identityId)}`, opts),
  submitUserFeedback: (payload: { text: string }, opts?: AlookRequestOptions) =>
    lazyApiFetch<{ kind: "user_feedback"; createdAt: string }>("/api/community/platform/user-feedback", {
      ...opts,
      method: "POST",
      body: JSON.stringify(payload),
    }),
}
