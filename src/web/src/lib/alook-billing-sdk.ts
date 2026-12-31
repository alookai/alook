import { createBillingDomain } from "@alook/sdk/internal/billing"
import {
  bindTransportMethods,
  cookieAuth,
  createAlookTransport,
  type AlookRequestOptions,
} from "@alook/sdk/transport"
import { apiFetch } from "@/lib/api/client"

const rawTransport = createAlookTransport({ baseUrl: "", auth: cookieAuth() })
const lazyApiFetch = <T>(path: string, options?: AlookRequestOptions) => apiFetch<T>(path, options)

export const webBillingSdk = createBillingDomain(
  bindTransportMethods(lazyApiFetch, rawTransport.fetchRaw, { omitDefaultGetMethod: true }),
)
