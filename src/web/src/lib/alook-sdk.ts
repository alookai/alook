import { createAlookClient } from "@alook/sdk/client"
import { bindTransportMethods, cookieAuth, createAlookTransport } from "@alook/sdk/transport"
import { apiFetch } from "@/lib/api/client"

const rawTransport = createAlookTransport({ baseUrl: "", auth: cookieAuth() })

export const webSdk = createAlookClient({
  transport: bindTransportMethods(apiFetch, rawTransport.fetchRaw, { omitDefaultGetMethod: true }),
})
