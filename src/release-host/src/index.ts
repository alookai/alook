import {
  isValidMinisigBytes,
  readSyncedDaemonManifest,
  readVerifiedDaemonTarball,
  resolveChannelAssetKey,
  syncChannelRelease,
} from "./channels"
import { verifyReleaseHostGitHubOidcToken } from "./github-oidc"
import {
  RELEASE_HOST_MAX_BYTES,
  resolveReleaseHostRoute,
  type ReleaseHostChannel,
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
  readonly cache?: Cache | null
}

interface CachedChannelPair {
  readonly manifest: string
  readonly manifestEtag: string | null
  readonly sig: string
  readonly sigEtag: string | null
  readonly expiresAtMs: number
}

interface ScopedEdgeCache {
  readonly cache: Cache
  readonly origin: string
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
const CHANNEL_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300"
const CHANNEL_EDGE_CACHE_TTL_MS = 60_000
const BEARER_TOKEN_RE = /^Bearer\s+(\S+)$/i
const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true })
const UTF8_ENCODER = new TextEncoder()

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname === "127.0.0.1"
    || hostname === "[::1]"
  )
}

export function resolveValidatedCacheOrigin(requestUrl: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(requestUrl)
  } catch {
    return null
  }
  if (parsed.username || parsed.password) return null
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "")
  if (!hostname) return null
  const isHttps = parsed.protocol === "https:"
  const isLocalHttp = parsed.protocol === "http:" && isLoopbackHostname(hostname)
  if (!isHttps && !isLocalHttp) return null
  const port = parsed.port ? `:${parsed.port}` : ""
  return `${parsed.protocol}//${hostname}${port}`
}

const channelPairCacheKey = (cacheOrigin: string, channel: ReleaseHostChannel) =>
  new Request(`${cacheOrigin}/__release_host_edge/channel-pair/${channel}`, { method: "GET" })
const immutableEdgeCacheKey = (cacheOrigin: string, r2Key: string) =>
  new Request(`${cacheOrigin}/__release_host_edge/immutable/${r2Key}`, { method: "GET" })
const remainingChannelTtlSec = (expiresAtMs: number, nowMs: number) =>
  Math.min(60, Math.max(1, Math.floor((expiresAtMs - nowMs) / 1000)))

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

function assetHeaders(contentType: string, cacheControl: string, etag: string | null): Headers {
  const headers = baseSecurityHeaders(contentType, cacheControl)
  headers.set("Accept-Ranges", "bytes")
  if (etag) headers.set("ETag", etag)
  return headers
}

function buildStaticResponse(options: {
  readonly request: Request
  readonly body: Uint8Array | ReadableStream<Uint8Array> | null
  readonly contentLength: number | null
  readonly contentType: string
  readonly cacheControl: string
  readonly etag: string | null
}): Response {
  const { request, body, contentLength, contentType, cacheControl, etag } = options
  const headers = assetHeaders(contentType, cacheControl, etag)
  const cancelStream = () => {
    if (body instanceof ReadableStream) void body.cancel().catch(() => undefined)
  }
  if (etag && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    cancelStream()
    return new Response(null, { status: 304, headers })
  }
  if (contentLength !== null) headers.set("Content-Length", String(contentLength))
  if (request.method === "HEAD") {
    cancelStream()
    return new Response(null, { status: 200, headers })
  }
  return new Response(body, { status: 200, headers })
}

async function matchEdge200(
  request: Request,
  cache: Cache | null,
  key: Request,
): Promise<Response | null> {
  if (!cache || request.headers.has("range")) return null
  let hit: Response | undefined
  try {
    hit = await cache.match(key)
  } catch {
    return null
  }
  if (!hit || hit.status !== 200) {
    if (hit) cancelResponseBodySafely(hit)
    return null
  }
  return hit
}

function isValidCachedChannelPair(raw: unknown): raw is CachedChannelPair {
  if (!raw || typeof raw !== "object") return false
  const obj = raw as Record<string, unknown>
  return (
    typeof obj.manifest === "string"
    && typeof obj.sig === "string"
    && (obj.manifestEtag === null || typeof obj.manifestEtag === "string")
    && (obj.sigEtag === null || typeof obj.sigEtag === "string")
    && typeof obj.expiresAtMs === "number"
    && Number.isFinite(obj.expiresAtMs)
  )
}

function serveChannelPairResponse(
  request: Request,
  route: ReleaseHostChannelRoute,
  pair: CachedChannelPair,
  nowMs: number,
): Response {
  const bytes = UTF8_ENCODER.encode(route.part === "manifest" ? pair.manifest : pair.sig)
  return buildStaticResponse({
    request,
    body: bytes,
    contentLength: bytes.byteLength,
    contentType: route.contentType,
    cacheControl: `public, max-age=${remainingChannelTtlSec(pair.expiresAtMs, nowMs)}, stale-while-revalidate=300`,
    etag: route.part === "manifest" ? pair.manifestEtag : pair.sigEtag,
  })
}

async function tryServeChannelPairFromEdgeCache(
  request: Request,
  edgeCache: ScopedEdgeCache | null,
  route: ReleaseHostChannelRoute,
  nowMs: number,
): Promise<Response | null> {
  if (!edgeCache) return null
  const hit = await matchEdge200(
    request,
    edgeCache.cache,
    channelPairCacheKey(edgeCache.origin, route.channel),
  )
  if (!hit) return null
  try {
    const parsed: unknown = await hit.json()
    if (!isValidCachedChannelPair(parsed) || nowMs >= parsed.expiresAtMs) return null
    return serveChannelPairResponse(request, route, parsed, nowMs)
  } catch {
    return null
  }
}

function putChannelPairInEdgeCache(
  edgeCache: ScopedEdgeCache | null,
  channel: ReleaseHostChannel,
  pair: CachedChannelPair,
  nowMs: number,
): Promise<void> {
  if (!edgeCache) return Promise.resolve()
  const edgeResponse = new Response(JSON.stringify(pair), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${remainingChannelTtlSec(pair.expiresAtMs, nowMs)}`,
    },
  })
  return edgeCache.cache
    .put(channelPairCacheKey(edgeCache.origin, channel), edgeResponse)
    .catch(() => undefined)
}

function storeImmutableInEdgeCache(
  request: Request,
  edgeCache: ScopedEdgeCache | null,
  r2Key: string,
  response: Response,
  ctx: Pick<ExecutionContext, "waitUntil">,
): void {
  if (!edgeCache || request.method !== "GET" || request.headers.has("range") || response.status !== 200) return
  const contentLength = Number(response.headers.get("content-length"))
  if (
    !Number.isFinite(contentLength)
    || contentLength <= 0
    || contentLength > RELEASE_HOST_MAX_BYTES.bufferedCacheThreshold
  ) {
    return
  }
  let cloned: Response
  try {
    cloned = response.clone()
  } catch {
    return
  }
  const cacheKey = immutableEdgeCacheKey(edgeCache.origin, r2Key)
  ctx.waitUntil(edgeCache.cache.put(cacheKey, cloned).catch(() => cancelResponseBodySafely(cloned)))
}

async function serveR2Object(options: {
  readonly request: Request
  readonly bucket: R2Bucket
  readonly key: string
  readonly contentType: string
  readonly cacheControl: string
}): Promise<Response | null> {
  const { request, bucket, key, contentType, cacheControl } = options
  if (request.method === "HEAD") {
    const head = await bucket.head(key)
    if (!head) return null
    return buildStaticResponse({
      request,
      body: null,
      contentLength: head.size,
      contentType,
      cacheControl,
      etag: head.httpEtag,
    })
  }

  const ifNoneMatch = request.headers.get("if-none-match")
  const hasRange = request.headers.has("range")
  const getOptions: R2GetOptions = {}
  if (hasRange) getOptions.range = request.headers
  if (ifNoneMatch) getOptions.onlyIf = request.headers

  const object = await bucket.get(key, getOptions)
  if (!object) return null

  const etag = object.httpEtag
  if (!hasR2Body(object) || matchesIfNoneMatch(ifNoneMatch, etag)) {
    if (hasR2Body(object)) void object.body.cancel().catch(() => undefined)
    return new Response(null, { status: 304, headers: assetHeaders(contentType, cacheControl, etag) })
  }

  if (hasRange) {
    const formatted = formatContentRange(object)
    if (formatted) {
      const headers = assetHeaders(contentType, cacheControl, etag)
      headers.set("Content-Range", formatted.contentRange)
      headers.set("Content-Length", String(formatted.contentLength))
      return new Response(object.body, { status: 206, headers })
    }
  }

  return buildStaticResponse({
    request,
    body: object.body,
    contentLength: object.size,
    contentType,
    cacheControl,
    etag,
  })
}

async function handleSyncRequest(options: {
  readonly request: Request
  readonly env: ReleaseHostEnv
  readonly fetchFn: ReleaseHostFetchFn
  readonly nowMs: number
  readonly edgeCache: ScopedEdgeCache | null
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

  await putChannelPairInEdgeCache(
    options.edgeCache,
    sync.channel,
    {
      manifest: UTF8_DECODER.decode(sync.manifestBytes),
      manifestEtag: sync.manifestEtag,
      sig: UTF8_DECODER.decode(sync.sigBytes),
      sigEtag: sync.sigEtag,
      expiresAtMs: options.nowMs + CHANNEL_EDGE_CACHE_TTL_MS,
    },
    options.nowMs,
  )
  if (options.edgeCache) {
    const { cache, origin } = options.edgeCache
    const staleKeys = [sync.manifestKey, sync.sigKey, sync.tarballKey, sync.tarballSigKey]
    await Promise.all(
      staleKeys.map((key) => cache.delete(immutableEdgeCacheKey(origin, key)).catch(() => false)),
    )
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
  readonly ctx: Pick<ExecutionContext, "waitUntil">
  readonly route: ReleaseHostChannelRoute
  readonly nowMs: number
  readonly edgeCache: ScopedEdgeCache | null
}): Promise<Response> {
  const { request, env, ctx, route, nowMs, edgeCache } = options
  const edgeHit = await tryServeChannelPairFromEdgeCache(request, edgeCache, route, nowMs)
  if (edgeHit) return edgeHit

  const resolution = await resolveChannelAssetKey({
    bucket: env.RELEASES_BUCKET,
    route,
  })
  if (!resolution.ok) {
    return errorResponse(resolution.status, resolution.message)
  }

  if (edgeCache && !request.headers.has("range")) {
    const [manifestObj, sigObj] = await Promise.all([
      env.RELEASES_BUCKET.get(resolution.manifestKey),
      env.RELEASES_BUCKET.get(resolution.sigKey),
    ])
    if (manifestObj && sigObj && hasR2Body(manifestObj) && hasR2Body(sigObj)) {
      const [manifestBuf, sigBuf] = await Promise.all([manifestObj.arrayBuffer(), sigObj.arrayBuffer()])
      const pair: CachedChannelPair = {
        manifest: UTF8_DECODER.decode(manifestBuf),
        manifestEtag: manifestObj.httpEtag,
        sig: UTF8_DECODER.decode(sigBuf),
        sigEtag: sigObj.httpEtag,
        expiresAtMs: nowMs + CHANNEL_EDGE_CACHE_TTL_MS,
      }
      ctx.waitUntil(putChannelPairInEdgeCache(edgeCache, route.channel, pair, nowMs))
      return serveChannelPairResponse(request, route, pair, nowMs)
    }
    if (manifestObj && hasR2Body(manifestObj)) void manifestObj.body.cancel().catch(() => undefined)
    if (sigObj && hasR2Body(sigObj)) void sigObj.body.cancel().catch(() => undefined)
    return errorResponse(503, "Release manifest temporarily unavailable")
  }

  const response = await serveR2Object({
    request,
    bucket: env.RELEASES_BUCKET,
    key: resolution.r2Key,
    contentType: route.contentType,
    cacheControl: CHANNEL_CACHE_CONTROL,
  })
  if (!response) {
    return errorResponse(503, "Release manifest temporarily unavailable")
  }
  return response
}

async function persistAndServeImmutableBytes(options: {
  readonly request: Request
  readonly env: ReleaseHostEnv
  readonly ctx: Pick<ExecutionContext, "waitUntil">
  readonly route: ReleaseHostImmutableRoute
  readonly bytes: Uint8Array
  readonly edgeCache: ScopedEdgeCache | null
}): Promise<Response> {
  const { request, env, ctx, route, bytes, edgeCache } = options
  const putObj = await env.RELEASES_BUCKET.put(route.r2Key, bytes, {
    httpMetadata: { contentType: route.contentType },
  })
  if (request.headers.has("range")) {
    const ranged = await serveR2Object({
      request,
      bucket: env.RELEASES_BUCKET,
      key: route.r2Key,
      contentType: route.contentType,
      cacheControl: IMMUTABLE_CACHE_CONTROL,
    })
    if (ranged) return ranged
  }
  const response = buildStaticResponse({
    request,
    body: bytes,
    contentLength: bytes.byteLength,
    contentType: route.contentType,
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    etag: putObj?.httpEtag ?? null,
  })
  storeImmutableInEdgeCache(request, edgeCache, route.r2Key, response, ctx)
  return response
}

async function handleImmutableRequest(options: {
  readonly request: Request
  readonly env: ReleaseHostEnv
  readonly ctx: Pick<ExecutionContext, "waitUntil">
  readonly route: ReleaseHostImmutableRoute
  readonly fetchFn: ReleaseHostFetchFn
  readonly edgeCache: ScopedEdgeCache | null
}): Promise<Response> {
  const { request, env, ctx, route, fetchFn, edgeCache } = options
  const edgeHit = edgeCache
    ? await matchEdge200(request, edgeCache.cache, immutableEdgeCacheKey(edgeCache.origin, route.r2Key))
    : null
  if (edgeHit) {
    const rawLen = edgeHit.headers.get("content-length")
    const parsedLen = rawLen !== null ? Number(rawLen) : Number.NaN
    return buildStaticResponse({
      request,
      body: edgeHit.body,
      contentLength: Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null,
      contentType: route.contentType,
      cacheControl: IMMUTABLE_CACHE_CONTROL,
      etag: edgeHit.headers.get("etag"),
    })
  }

  const cached = await serveR2Object({
    request,
    bucket: env.RELEASES_BUCKET,
    key: route.r2Key,
    contentType: route.contentType,
    cacheControl: IMMUTABLE_CACHE_CONTROL,
  })
  if (cached) {
    storeImmutableInEdgeCache(request, edgeCache, route.r2Key, cached, ctx)
    return cached
  }

  const daemonRelease = route.daemonRelease
  const syncedDaemon = daemonRelease?.assetKind === "tarball"
    ? await readSyncedDaemonManifest(env.RELEASES_BUCKET, daemonRelease.channel, daemonRelease.tag)
    : null
  const isHead = request.method === "HEAD"
  const upstream = await fetchAllowlistedAsset({
    url: route.upstreamUrl,
    method: isHead ? "HEAD" : "GET",
    upstreamKind: route.upstreamKind,
    maxBytes: syncedDaemon ? syncedDaemon.sizeBytes : route.maxBytes,
    fetchFn,
  })
  if (!upstream.ok) {
    return errorResponse(upstream.status, upstream.status === 404 ? "Not found" : "Upstream fetch failed")
  }

  if (isHead) {
    cancelResponseBodySafely(upstream.response)
    if (syncedDaemon && upstream.contentLength !== null && upstream.contentLength !== syncedDaemon.sizeBytes) {
      return errorResponse(502, "Upstream daemon tarball size mismatch")
    }
    return buildStaticResponse({
      request,
      body: null,
      contentLength: upstream.contentLength,
      contentType: route.contentType,
      cacheControl: daemonRelease ? "no-store" : IMMUTABLE_CACHE_CONTROL,
      etag: upstream.response.headers.get("etag"),
    })
  }

  // Only pin daemon tarballs into R2/immutable CDN when verified against a synced R2 manifest.
  if (syncedDaemon) {
    const verified = await readVerifiedDaemonTarball(upstream.response, upstream.contentLength, syncedDaemon)
    if (!verified.ok) return errorResponse(502, verified.message)
    return persistAndServeImmutableBytes({ request, env, ctx, route, bytes: verified.bytes, edgeCache })
  }

  // Buffer small assets atomically; never pin unverified daemon assets to R2/immutable CDN.
  if (route.maxBytes <= RELEASE_HOST_MAX_BYTES.bufferedCacheThreshold) {
    const read = await readBoundedResponseBytes(
      upstream.response,
      route.maxBytes,
      upstream.contentLength,
    )
    if (!read.ok) {
      return errorResponse(502, "Upstream response invalid")
    }
    if (daemonRelease) {
      if (daemonRelease.assetKind === "tarball-sig") {
        const expectedFile = `alook-daemon-${daemonRelease.version}.tar.gz`
        if (!isValidMinisigBytes(read.bytes, { file: expectedFile, version: daemonRelease.version })) {
          return errorResponse(502, "Upstream daemon signature invalid")
        }
      }
      return buildStaticResponse({
        request,
        body: read.bytes,
        contentLength: read.bytes.byteLength,
        contentType: route.contentType,
        cacheControl: "no-store",
        etag: null,
      })
    }
    return persistAndServeImmutableBytes({ request, env, ctx, route, bytes: read.bytes, edgeCache })
  }

  if (
    upstream.contentLength === null
    || upstream.contentLength === 0
    || !upstream.response.body
  ) {
    cancelResponseBodySafely(upstream.response)
    return errorResponse(502, "Upstream response missing valid Content-Length")
  }

  // Unsynced daemon tarballs pass through with no-store instead of pinning into R2/immutable CDN.
  if (daemonRelease) {
    const headers = baseSecurityHeaders(route.contentType, "no-store")
    headers.set("Content-Length", String(upstream.contentLength))
    return new Response(upstream.response.body, { status: 200, headers })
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
  const rawCache = deps.cache !== undefined
    ? deps.cache
    : ((globalThis as { caches?: { default?: Cache } }).caches?.default ?? null)
  const cacheOrigin = rawCache ? resolveValidatedCacheOrigin(request.url) : null
  const edgeCache: ScopedEdgeCache | null = rawCache && cacheOrigin
    ? { cache: rawCache, origin: cacheOrigin }
    : null

  if (route.kind === "sync") {
    if (request.method !== "POST") {
      return errorResponse(405, "Method Not Allowed", { Allow: "POST" })
    }
    return handleSyncRequest({ request, env, fetchFn, nowMs, edgeCache })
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
    return handleChannelRequest({ request, env, ctx, route, nowMs, edgeCache })
  }

  return handleImmutableRequest({ request, env, ctx, route, fetchFn, edgeCache })
}

export default {
  fetch(request: Request, env: ReleaseHostEnv, ctx: ExecutionContext): Promise<Response> {
    return handleReleaseHostRequest(request, env, ctx)
  },
} satisfies ExportedHandler<ReleaseHostEnv>
