import { createAlookClient } from "@alook/sdk/client"
import { bindTransportMethods, cookieAuth, createAlookTransport, type AlookRequestOptions } from "@alook/sdk/transport"
import { apiFetch } from "@/lib/api/client"

const rawTransport = createAlookTransport({ baseUrl: "", auth: cookieAuth() })
const lazyApiFetch = <T>(path: string, options?: AlookRequestOptions) => apiFetch<T>(path, options)

export const webSdk = createAlookClient({
  transport: bindTransportMethods(lazyApiFetch, rawTransport.fetchRaw, { omitDefaultGetMethod: true }),
})
