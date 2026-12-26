import { createAlookClient } from "@alook/sdk/client"
import {
  cookieAuth,
  createAlookTransport,
  serializeRequestBody,
  withQuery,
  type AlookRequestOptions,
  type AlookTransport,
} from "@alook/sdk/transport"
import { apiFetch } from "@/lib/api/client"

const rawTransport = createAlookTransport({ baseUrl: "", auth: cookieAuth() })

const invoke = <T>(path: string, options?: AlookRequestOptions): Promise<T> => {
  if (!options?.query) return apiFetch<T>(path, options)
  const { query, ...rest } = options
  return apiFetch<T>(withQuery(path, query), rest)
}

const withMethod = (method: string, body?: unknown, options?: AlookRequestOptions): AlookRequestOptions => ({
  ...options,
  method,
  ...(body !== undefined ? { body: serializeRequestBody(body) } : {}),
})

const webApiTransport: AlookTransport = {
  fetchRaw: (path, options) => rawTransport.fetchRaw(path, options),
  fetchResponse: (path, options) => rawTransport.fetchResponse(path, options),
  request: invoke,
  get: invoke,
  post: (path, body, options) => invoke(path, withMethod("POST", body, options)),
  put: (path, body, options) => invoke(path, withMethod("PUT", body, options)),
  patch: (path, body, options) => invoke(path, withMethod("PATCH", body, options)),
  delete: (path, options) => invoke(path, { ...options, method: "DELETE" }),
}

export const webSdk = createAlookClient({ transport: webApiTransport })
