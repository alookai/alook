import { resolveChannelAssetKey, syncChannelRelease } from "./channels"
import { verifyReleaseHostGitHubOidcToken } from "./github-oidc"
import {
  RELEASE_HOST_MAX_BYTES,
  resolveReleaseHostRoute,
  type ReleaseHostChannelRoute,
  type ReleaseHostImmutableRoute,
} from "./routes"
import {
  cancelResponseBodySafely,
  createFixedLengthWritableStream,
  fetchAllowlistedAsset,
  parseStrictContentLength,
  readBoundedResponseBytes,
  type ReleaseHostFetchFn,
} from "./upstream"

export interface ReleaseHostEnv {
  readonly RELEASES_BUCKET: R2Bucket
}

export interface ReleaseHostRuntimeDeps {
  readonly fetchFn?: ReleaseHostFetchFn
  readonly now?: () => number
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
const CHANNEL_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300"
const BEARER_TOKEN_RE = /^Bearer\s+(\S+)$/i

function baseSecurityHeaders(contentType: string, cacheControl: string): Headers {
  const headers = new Headers()
  headers.set("Content-Type", contentType)
  headers.set("Cache-Control", cacheControl)
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set("Referrer-Policy", "no-referrer")
  return headers
}

function errorResponse(status: number, message: string, extraHeaders?: Record<string, string>): Response {
  const headers = baseSecurityHeaders("text/plain; charset=utf-8", "no-store")
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers.set(name, value)
    }
  }
  return new Response(message, { status, headers })
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = baseSecurityHeaders("application/json; charset=utf-8", "no-store")
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers.set(name, value)
    }
  }
  return new Response(JSON.stringify(body), { status, headers })
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")
  if (!header) {
    return null
  }
  const match = BEARER_TOKEN_RE.exec(header.trim())
  return match ? match[1] : null
}

function isJsonContentType(request: Request): boolean {
  const raw = request.headers.get("content-type")
  if (!raw) {
    return false
  }
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase()
  return mediaType === "application/json"
}

async function readBoundedSyncJsonBody(
  request: Request,
): Promise<
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly status: 400 | 413; readonly error: string }
> {
  const contentLength = parseStrictContentLength(request.headers)
  if (contentLength === "invalid") {
    return { ok: false, status: 400, error: "Invalid Content-Length header" }
  }
  if (contentLength !== null && contentLength > RELEASE_HOST_MAX_BYTES.syncBody) {
    if (request.body) {
      void request.body.cancel().catch(() => undefined)
    }
    return { ok: false, status: 413, error: "Sync payload exceeds maximum size" }
  }
  if (!request.body) {
    return { ok: false, status: 400, error: "Sync payload is required" }
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (!value || value.byteLength === 0) {
        continue
      }
      totalBytes += value.byteLength
      if (totalBytes > RELEASE_HOST_MAX_BYTES.syncBody) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, status: 413, error: "Sync payload exceeds maximum size" }
      }
      chunks.push(value)
    }
  } catch {
    return { ok: false, status: 400, error: "Failed to read sync payload" }
  } finally {
    reader.releaseLock()
  }

  if (totalBytes === 0) {
    return { ok: false, status: 400, error: "Sync payload is required" }
  }

  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(combined)
    return { ok: true, payload: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON payload" }
  }
}

function hasR2Body(object: R2Object | R2ObjectBody): object is R2ObjectBody {
  return "body" in object && object.body !== null && object.body !== undefined
}

function normalizeEtag(etag: string): string {
  return etag.trim().replace(/^W\//, "")
}

function matchesIfNoneMatch(ifNoneMatch: string | null, currentEtag: string): boolean {
  if (!ifNoneMatch) {
    return false
  }
  const trimmed = ifNoneMatch.trim()
  if (trimmed === "*") {
    return true
  }
  const normalizedTarget = normalizeEtag(currentEtag)
  return trimmed
    .split(",")
    .map((candidate) => normalizeEtag(candidate))
    .includes(normalizedTarget)
}

function formatContentRange(object: R2ObjectBody): { contentRange: string; contentLength: number } | null {
  const range = object.range
  if (!range || object.size <= 0) {
    return null
  }
  let offset: number
  let length: number
  if ("suffix" in range && typeof range.suffix === "number") {
    length = Math.min(range.suffix, object.size)
    offset = object.size - length
  } else if ("offset" in range) {
    offset = range.offset ?? 0
    length = range.length ?? Math.max(0, object.size - offset)
  } else {
    return null
  }
  if (length <= 0 || offset < 0 || offset >= object.size) {
    return null
  }
  const end = Math.min(object.size - 1, offset + length - 1)
  return {
    contentRange: `bytes ${offset}-${end}/${object.size}`,
    contentLength: end - offset + 1,
  }
}

async function serveR2Object(options: {
  readonly request: Request
  readonly bucket: R2Bucket
  readonly key: string
  readonly contentType: string
  readonly cacheControl: string
}): Promise<Response | null> {
  const { request, bucket, key, contentType, cacheControl } = options
  const ifNoneMatch = request.headers.get("if-none-match")

  if (request.method === "HEAD") {
    const head = await bucket.head(key)
    if (!head) {
      return null
    }
    const headers = baseSecurityHeaders(contentType, cacheControl)
    headers.set("ETag", head.httpEtag)
    headers.set("Accept-Ranges", "bytes")
    if (matchesIfNoneMatch(ifNoneMatch, head.httpEtag)) {
      return new Response(null, { status: 304, headers })
    }
    headers.set("Content-Length", String(head.size))
    return new Response(null, { status: 200, headers })
  }

  const hasRange = request.headers.has("range")
  const getOptions: R2GetOptions = {}
  if (hasRange) {
    getOptions.range = request.headers
  }
  if (ifNoneMatch) {
    getOptions.onlyIf = request.headers
  }

  const object = await bucket.get(key, getOptions)
  if (!object) {
    return null
  }

  const headers = baseSecurityHeaders(contentType, cacheControl)
  headers.set("ETag", object.httpEtag)
  headers.set("Accept-Ranges", "bytes")

  if (!hasR2Body(object) || matchesIfNoneMatch(ifNoneMatch, object.httpEtag)) {
    if (hasR2Body(object)) {
      void object.body.cancel().catch(() => undefined)
    }
    return new Response(null, { status: 304, headers })
  }

  if (hasRange) {
    const formatted = formatContentRange(object)
    if (formatted) {
      headers.set("Content-Range", formatted.contentRange)
      headers.set("Content-Length", String(formatted.contentLength))
      return new Response(object.body, { status: 206, headers })
    }
  }

  headers.set("Content-Length", String(object.size))
  return new Response(object.body, { status: 200, headers })
}

async function handleSyncRequest(options: {
  readonly request: Request
  readonly env: ReleaseHostEnv
  readonly fetchFn: ReleaseHostFetchFn
  readonly nowMs: number
}): Promise<Response> {
  const token = extractBearerToken(options.request)
  if (!token) {
    return jsonResponse(
      401,
      { error: "Missing or invalid Authorization header" },
      { "WWW-Authenticate": "Bearer" },
    )
  }

  const auth = await verifyReleaseHostGitHubOidcToken(token, {
    fetchFn: options.fetchFn,
    nowMs: options.nowMs,
  })
  if (!auth.ok) {
    return jsonResponse(
      auth.status,
      { error: auth.error },
      auth.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined,
    )
  }

  if (!isJsonContentType(options.request)) {
    if (options.request.body) {
      void options.request.body.cancel().catch(() => undefined)
    }
    return jsonResponse(415, { error: "Content-Type must be application/json" })
  }

  const body = await readBoundedSyncJsonBody(options.request)
  if (!body.ok) {
    return jsonResponse(body.status, { error: body.error })
  }

  const sync = await syncChannelRelease({
    bucket: options.env.RELEASES_BUCKET,
    payload: body.payload,
    fetchFn: options.fetchFn,
    nowMs: options.nowMs,
  })
  if (!sync.ok) {
    return jsonResponse(sync.status, { error: sync.message })
  }

  return jsonResponse(200, {
    ok: true,
    channel: sync.channel,
    tag: sync.tag,
    manifestKey: sync.manifestKey,
    sigKey: sync.sigKey,
    syncedAtMs: sync.syncedAtMs,
  })
}

async function handleChannelRequest(options: {
  readonly request: Request
  readonly env: ReleaseHostEnv
  readonly route: ReleaseHostChannelRoute
}): Promise<Response> {
  const resolution = await resolveChannelAssetKey({
    bucket: options.env.RELEASES_BUCKET,
    route: options.route,
  })
  if (!resolution.ok) {
    return errorResponse(resolution.status, resolution.message)
  }
  const response = await serveR2Object({
    request: options.request,
    bucket: options.env.RELEASES_BUCKET,
    key: resolution.r2Key,
    contentType: options.route.contentType,
    cacheControl: CHANNEL_CACHE_CONTROL,
  })
  if (!response) {
    return errorResponse(503, "Release manifest temporarily unavailable")
  }
  return response
}

async function handleImmutableRequest(options: {
  readonly request: Request
  readonly env: ReleaseHostEnv
  readonly ctx: Pick<ExecutionContext, "waitUntil">
  readonly route: ReleaseHostImmutableRoute
  readonly fetchFn: ReleaseHostFetchFn
}): Promise<Response> {
  const { request, env, ctx, route, fetchFn } = options
  const cached = await serveR2Object({
    request,
    bucket: env.RELEASES_BUCKET,
    key: route.r2Key,
    contentType: route.contentType,
    cacheControl: IMMUTABLE_CACHE_CONTROL,
  })
  if (cached) {
    return cached
  }

  const isHead = request.method === "HEAD"
  const upstream = await fetchAllowlistedAsset({
    url: route.upstreamUrl,
    method: isHead ? "HEAD" : "GET",
    upstreamKind: route.upstreamKind,
    maxBytes: route.maxBytes,
    fetchFn,
  })
  if (!upstream.ok) {
    return errorResponse(upstream.status, upstream.status === 404 ? "Not found" : "Upstream fetch failed")
  }

  if (isHead) {
    cancelResponseBodySafely(upstream.response)
    const headers = baseSecurityHeaders(route.contentType, IMMUTABLE_CACHE_CONTROL)
    headers.set("Accept-Ranges", "bytes")
    if (upstream.contentLength !== null) {
      headers.set("Content-Length", String(upstream.contentLength))
    }
    const upstreamEtag = upstream.response.headers.get("etag")
    if (upstreamEtag) {
      headers.set("ETag", upstreamEtag)
    }
    return new Response(null, { status: 200, headers })
  }

  // Buffer and verify small assets atomically before returning.
  if (route.maxBytes <= RELEASE_HOST_MAX_BYTES.bufferedCacheThreshold) {
    const read = await readBoundedResponseBytes(
      upstream.response,
      route.maxBytes,
      upstream.contentLength,
    )
    if (!read.ok) {
      return errorResponse(502, "Upstream response invalid")
    }
    await env.RELEASES_BUCKET.put(route.r2Key, read.bytes, {
      httpMetadata: { contentType: route.contentType },
    })
    const headers = baseSecurityHeaders(route.contentType, IMMUTABLE_CACHE_CONTROL)
    headers.set("Accept-Ranges", "bytes")
    headers.set("Content-Length", String(read.bytes.byteLength))
    return new Response(read.bytes, { status: 200, headers })
  }

  // Large immutable assets require a known bounded Content-Length so we can stream
  // through FixedLengthStream into R2 without buffering 50 MB into Worker RAM.
  if (
    upstream.contentLength === null
    || upstream.contentLength === 0
    || !upstream.response.body
  ) {
    cancelResponseBodySafely(upstream.response)
    return errorResponse(502, "Upstream response missing valid Content-Length")
  }

  const [clientStream, r2Source] = upstream.response.body.tee()
  const fixedStream = createFixedLengthWritableStream(upstream.contentLength)
  const pipePromise = r2Source.pipeTo(fixedStream.writable).catch(() => undefined)
  const putPromise = env.RELEASES_BUCKET.put(route.r2Key, fixedStream.readable, {
    httpMetadata: { contentType: route.contentType },
  }).catch(() => undefined)
  ctx.waitUntil(Promise.all([pipePromise, putPromise]))

  const headers = baseSecurityHeaders(route.contentType, IMMUTABLE_CACHE_CONTROL)
  headers.set("Accept-Ranges", "bytes")
  headers.set("Content-Length", String(upstream.contentLength))
  return new Response(clientStream, { status: 200, headers })
}

export async function handleReleaseHostRequest(
  request: Request,
  env: ReleaseHostEnv,
  ctx: Pick<ExecutionContext, "waitUntil">,
  deps: ReleaseHostRuntimeDeps = {},
): Promise<Response> {
  const route = resolveReleaseHostRoute(request.url)
  const fetchFn = deps.fetchFn ?? globalThis.fetch.bind(globalThis)
  const nowMs = (deps.now ?? Date.now)()

  if (route.kind === "sync") {
    if (request.method !== "POST") {
      return errorResponse(405, "Method Not Allowed", { Allow: "POST" })
    }
    return handleSyncRequest({ request, env, fetchFn, nowMs })
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" })
  }

  if (route.kind === "rejected") {
    return errorResponse(route.status, route.message)
  }

  if (route.kind === "health") {
    const headers = baseSecurityHeaders("text/plain; charset=utf-8", "no-store")
    return new Response(request.method === "HEAD" ? null : "ok", { status: 200, headers })
  }

  if (route.kind === "channel") {
    return handleChannelRequest({ request, env, route })
  }

  return handleImmutableRequest({ request, env, ctx, route, fetchFn })
}

export default {
  fetch(request: Request, env: ReleaseHostEnv, ctx: ExecutionContext): Promise<Response> {
    return handleReleaseHostRequest(request, env, ctx)
  },
} satisfies ExportedHandler<ReleaseHostEnv>
