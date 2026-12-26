import { createAlookClient } from "@alook/sdk/client"
import {
  cookieAuth,
  createAlookTransport,
  withQuery,
  type AlookRequestOptions,
  type AlookTransport,
} from "@alook/sdk/transport"
import { apiFetch } from "@/lib/api/client"

const rawTransport = createAlookTransport({
  baseUrl: "",
  auth: cookieAuth(),
})

function serializeBody(body: unknown): BodyInit | undefined {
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

function invokeApiFetch<T>(path: string, options?: AlookRequestOptions): Promise<T> {
  if (!options?.query) {
    return apiFetch<T>(path, options)
  }
  const { query, ...rest } = options
  return apiFetch<T>(withQuery(path, query), rest)
}

const webApiTransport: AlookTransport = {
  fetchRaw: (path, options) => rawTransport.fetchRaw(path, options),
  fetchResponse: (path, options) => rawTransport.fetchResponse(path, options),
  request: <T>(path: string, options?: AlookRequestOptions) => invokeApiFetch<T>(path, options),
  get: <T>(path: string, options?: AlookRequestOptions) => invokeApiFetch<T>(path, options),
  post: <T>(path: string, body?: unknown, options?: AlookRequestOptions) =>
    invokeApiFetch<T>(path, {
      ...options,
      method: "POST",
      ...(body !== undefined ? { body: serializeBody(body) } : {}),
    }),
  put: <T>(path: string, body?: unknown, options?: AlookRequestOptions) =>
    invokeApiFetch<T>(path, {
      ...options,
      method: "PUT",
      ...(body !== undefined ? { body: serializeBody(body) } : {}),
    }),
  patch: <T>(path: string, body?: unknown, options?: AlookRequestOptions) =>
    invokeApiFetch<T>(path, {
      ...options,
      method: "PATCH",
      ...(body !== undefined ? { body: serializeBody(body) } : {}),
    }),
  delete: <T>(path: string, options?: AlookRequestOptions) =>
    invokeApiFetch<T>(path, { ...options, method: "DELETE" }),
}

export const webSdk = createAlookClient({
  transport: webApiTransport,
})
