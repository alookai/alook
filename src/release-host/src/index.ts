import { resolveChannelAssetKey } from "./channels"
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
const STALE_FALLBACK_CACHE_CONTROL = "public, max-age=30"

function baseSecurityHeaders(contentType: string, cacheControl: string): Headers {
  const headers = new Headers()
  headers.set("Content-Type", contentType)
  headers.set("Cache-Control", cacheControl)
  headers.set("X-Content-Type-Options", "nosniff")
  return headers
}

function errorResponse(status: number, message: string, extraHeaders?: Record<string, string>): Response {
  const headers = baseSecurityHeaders("text/plain; charset=utf-8", "no-store")
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value)
    }
  }
  return new Response(message, { status, headers })
}

function normalizeEtagValue(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed
}

function matchesIfNoneMatch(ifNoneMatchHeader: string | null, etag: string): boolean {
  if (!ifNoneMatchHeader) {
    return false
  }
  const normalizedTarget = normalizeEtagValue(etag)
  for (const candidate of ifNoneMatchHeader.split(",")) {
    const trimmed = candidate.trim()
    if (trimmed === "*" || normalizeEtagValue(trimmed) === normalizedTarget) {
      return true
    }
  }
  return false
}

function formatContentRange(object: R2Object): { contentRange: string; contentLength: number } | null {
  const range = object.range
  if (!range) {
    return null
  }
  if ("offset" in range && typeof range.offset === "number") {
    const start = range.offset
    const length = range.length ?? Math.max(0, object.size - start)
    if (length <= 0 || start >= object.size) {
      return null
    }
    const end = Math.min(object.size - 1, start + length - 1)
    return {
      contentRange: `bytes ${start}-${end}/${object.size}`,
      contentLength: end - start + 1,
    }
  }
  if ("suffix" in range && typeof range.suffix === "number") {
    const length = Math.min(object.size, range.suffix)
    if (length <= 0) {
      return null
    }
    const start = object.size - length
    const end = object.size - 1
    return {
      contentRange: `bytes ${start}-${end}/${object.size}`,
      contentLength: length,
    }
  }
  return null
}

function hasR2Body(object: R2Object | R2ObjectBody): object is R2ObjectBody {
  return "body" in object && object.body !== undefined
}

async function serveR2Object(options: {
  readonly request: Request
  readonly bucket: R2Bucket
  readonly key: string
  readonly contentType: string
  readonly cacheControl: string
  readonly staleFallback?: boolean
}): Promise<Response | null> {
  const { request, bucket, key, contentType, cacheControl, staleFallback } = options
  const isHead = request.method === "HEAD"
  const ifNoneMatch = request.headers.get("if-none-match")
  const hasRange = !isHead && request.headers.has("range")

  if (isHead) {
    const head = await bucket.head(key)
    if (!head) {
      return null
    }
    const headers = baseSecurityHeaders(contentType, cacheControl)
    headers.set("ETag", head.httpEtag)
    headers.set("Accept-Ranges", "bytes")
    headers.set("Content-Length", String(head.size))
    if (staleFallback) {
      headers.set("X-Release-Host-Fallback", "stale-r2")
    }
    if (matchesIfNoneMatch(ifNoneMatch, head.httpEtag)) {
      return new Response(null, { status: 304, headers })
    }
    return new Response(null, { status: 200, headers })
  }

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
  if (staleFallback) {
    headers.set("X-Release-Host-Fallback", "stale-r2")
  }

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

async function handleChannelRequest(options: {
  readonly request: Request
  readonly env: ReleaseHostEnv
  readonly route: ReleaseHostChannelRoute
  readonly fetchFn: ReleaseHostFetchFn
  readonly nowMs: number
}): Promise<Response> {
  const resolution = await resolveChannelAssetKey({
    bucket: options.env.RELEASES_BUCKET,
    route: options.route,
    fetchFn: options.fetchFn,
    nowMs: options.nowMs,
  })
  if (!resolution.ok) {
    return errorResponse(resolution.status, resolution.message)
  }
  const cacheControl = resolution.staleFallback
    ? STALE_FALLBACK_CACHE_CONTROL
    : CHANNEL_CACHE_CONTROL
  const response = await serveR2Object({
    request: options.request,
    bucket: options.env.RELEASES_BUCKET,
    key: resolution.r2Key,
    contentType: options.route.contentType,
    cacheControl,
    staleFallback: resolution.staleFallback,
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
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" })
  }

  const route = resolveReleaseHostRoute(request.url)
  if (route.kind === "rejected") {
    return errorResponse(route.status, route.message)
  }

  if (route.kind === "health") {
    const headers = baseSecurityHeaders("text/plain; charset=utf-8", "no-store")
    return new Response(request.method === "HEAD" ? null : "ok", { status: 200, headers })
  }

  const fetchFn = deps.fetchFn ?? globalThis.fetch.bind(globalThis)
  const nowMs = (deps.now ?? Date.now)()

  if (route.kind === "channel") {
    return handleChannelRequest({ request, env, route, fetchFn, nowMs })
  }

  return handleImmutableRequest({ request, env, ctx, route, fetchFn })
}

export default {
  fetch(request: Request, env: ReleaseHostEnv, ctx: ExecutionContext): Promise<Response> {
    return handleReleaseHostRequest(request, env, ctx)
  },
} satisfies ExportedHandler<ReleaseHostEnv>
