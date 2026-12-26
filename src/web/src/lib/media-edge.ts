import { MAX_ATTACHMENT_SIZE_BYTES } from "@alook/shared/constants/community"
import { mediaEdgeCacheNamespace, verifyMediaEdgePathname, type VerifyMediaEdgeResult } from "@alook/shared/media-edge-token"
import {
  matchesHttpIfNoneMatch, matchesHttpIfRangeEtag, normalizeMediaContentType,
  parseMediaByteRange, SAFE_THUMBNAIL_MEDIA_EDGE_TYPES,
} from "@alook/shared/media-edge-url"

export type MediaEdgeEnv = { COMMUNITY_MEDIA?: R2Bucket, MEDIA_SIGNING_SECRET?: string }
export type MediaEdgeDeps = { cache?: Cache | null, nowSec?: () => number }
type VerifiedEdgeToken = Extract<VerifyMediaEdgeResult, { ok: true }>

const POP_CACHE_CONTROL = "public, max-age=604800, immutable"
const TEE_CACHE_MAX_BYTES = 4 * 1024 * 1024
const CLIENT_CSP = "sandbox; default-src 'none'; media-src 'self'; img-src 'self'"
const SEC_HDRS = { "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin", "Referrer-Policy": "no-referrer" }
const inFlightEdgeFills = new Set<string>()
const noStoreError = (status: number, extra?: Record<string, string>): Response =>
  new Response(null, { status, headers: { "Cache-Control": "no-store", ...SEC_HDRS, ...extra } })
const cancelR2 = (o: R2Object | R2ObjectBody): Promise<void> | undefined =>
  ("body" in o ? o.body?.cancel().catch(() => undefined) : undefined)

function clientHeaders(
  remainingSec: number, etag: string | null, cacheState: "hit" | "miss",
  body?: { contentType: string, contentLength: number | null, contentRange: string | null },
): Headers {
  return new Headers({
    "Cache-Control": `private, max-age=${remainingSec}, immutable`,
    "Server-Timing": `edge-cache;desc=${cacheState}`,
    ...SEC_HDRS, ...(etag ? { ETag: etag } : {}),
    ...(body ? {
      "Content-Type": body.contentType, "Content-Disposition": "inline",
      "Content-Security-Policy": CLIENT_CSP, "Accept-Ranges": "bytes",
      ...(body.contentLength != null ? { "Content-Length": String(body.contentLength) } : {}),
      ...(body.contentRange ? { "Content-Range": body.contentRange } : {}),
    } : {}),
  })
}

const popCacheHeaders = (contentType: string, size: number, etag: string | null): Headers => new Headers({
  "Content-Type": contentType, "Content-Length": String(size), "Accept-Ranges": "bytes",
  "Cache-Control": POP_CACHE_CONTROL, ...(etag ? { ETag: etag } : {}),
})
const notModified = (remainingSec: number, etag: string | null, cacheState: "hit" | "miss"): Response =>
  new Response(null, { status: 304, headers: clientHeaders(remainingSec, etag, cacheState) })
const resolveServedMime = (verified: VerifiedEdgeToken, rawMime: string | null | undefined): string => {
  const norm = normalizeMediaContentType(rawMime)
  return verified.kind === "thumb" && SAFE_THUMBNAIL_MEDIA_EDGE_TYPES.has(norm) ? norm : verified.contentType
}

function scheduleBackgroundFill(
  bucket: R2Bucket, cache: Cache, cacheKey: Request, verified: VerifiedEdgeToken,
  contentType: string, ctx: Pick<ExecutionContext, "waitUntil">,
): void {
  if (inFlightEdgeFills.has(verified.r2Key)) return
  inFlightEdgeFills.add(verified.r2Key)
  ctx.waitUntil((async () => {
    try {
      const full = await bucket.get(verified.r2Key)
      if (!full?.body) return
      if (full.size <= 0 || full.size > MAX_ATTACHMENT_SIZE_BYTES) {
        await full.body.cancel().catch(() => undefined)
        return
      }
      const ct = resolveServedMime(verified, full.httpMetadata?.contentType ?? contentType)
      const edgeRes = new Response(full.body, { status: 200, headers: popCacheHeaders(ct, full.size, full.httpEtag ?? null) })
      await cache.put(cacheKey, edgeRes).catch(async () => { await edgeRes.body?.cancel().catch(() => undefined) })
    } catch {
      // Best-effort PoP cache warming must never fail the live request.
    } finally {
      inFlightEdgeFills.delete(verified.r2Key)
    }
  })())
}

export async function handleMediaEdgeRequest(
  request: Request, env: MediaEdgeEnv, ctx?: Pick<ExecutionContext, "waitUntil">, deps: MediaEdgeDeps = {},
): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method !== "GET" && method !== "HEAD") return noStoreError(405, { Allow: "GET, HEAD" })
  if (!env.COMMUNITY_MEDIA || !env.MEDIA_SIGNING_SECRET) return noStoreError(404)

  const reqUrl = new URL(request.url)
  const nowSec = (deps.nowSec ?? (() => Math.floor(Date.now() / 1000)))()
  // Always verify HMAC, expiry, r2Key prefix, and inline MIME BEFORE touching caches.default.
  const verified = verifyMediaEdgePathname(reqUrl.pathname, env.MEDIA_SIGNING_SECRET, nowSec)
  if (!verified.ok) return noStoreError(verified.status)

  const isHead = method === "HEAD"
  const rangeHeader = request.headers.get("range")
  const ifNoneMatch = request.headers.get("if-none-match")
  const ifRange = rangeHeader ? request.headers.get("if-range") : null
  const cache = deps.cache !== undefined ? deps.cache : ((globalThis as { caches?: { default?: Cache } }).caches?.default ?? null)
  const canonicalUrl = `${reqUrl.origin}/__media-edge-cache/v1/${mediaEdgeCacheNamespace(env.MEDIA_SIGNING_SECRET)}/${verified.r2Key}`

  if (cache) {
    const matchHeaders = new Headers()
    const cacheRange = ifRange?.trim().startsWith("W/") ? null : rangeHeader
    if (cacheRange) matchHeaders.set("Range", cacheRange)
    if (ifNoneMatch) matchHeaders.set("If-None-Match", ifNoneMatch)
    let hit = await cache.match(new Request(canonicalUrl, { method: "GET", headers: matchHeaders })).catch(() => undefined)
    if (hit && hit.status === 206 && ifRange && !matchesHttpIfRangeEtag(ifRange, hit.headers.get("etag"))) {
      await hit.body?.cancel().catch(() => undefined)
      hit = await cache.match(new Request(canonicalUrl, { method: "GET" })).catch(() => undefined)
    }
    if (hit) {
      const hitEtag = hit.headers.get("etag")
      if (hit.status === 304 || matchesHttpIfNoneMatch(ifNoneMatch, hitEtag)) {
        await hit.body?.cancel().catch(() => undefined)
        return notModified(verified.remainingSec, hitEtag, "hit")
      }
      const allowFullOnIfRangeMismatch = hit.status === 200 && Boolean(ifRange && !matchesHttpIfRangeEtag(ifRange, hitEtag))
      if (hit.status === 206 || (hit.status === 200 && (!cacheRange || allowFullOnIfRangeMismatch))) {
        const lenRaw = hit.headers.get("content-length")
        const len = lenRaw !== null && Number.isFinite(Number(lenRaw)) ? Number(lenRaw) : null
        const headers = clientHeaders(verified.remainingSec, hitEtag, "hit", {
          contentType: resolveServedMime(verified, hit.headers.get("content-type")),
          contentLength: len,
          contentRange: hit.status === 206 ? hit.headers.get("content-range") : null,
        })
        if (isHead) {
          await hit.body?.cancel().catch(() => undefined)
          return new Response(null, { status: hit.status, headers })
        }
        return new Response(hit.body, { status: hit.status, headers })
      }
      await hit.body?.cancel().catch(() => undefined)
    }
  }
  let knownSize = verified.size
  let headObj: R2Object | null = null
  if (rangeHeader && (knownSize === null || !Number.isSafeInteger(knownSize) || knownSize <= 0)) {
    headObj = await env.COMMUNITY_MEDIA.head(verified.r2Key)
    if (!headObj) return noStoreError(404)
    knownSize = headObj.size
  }
  const effectiveRange = ifRange?.trim().startsWith("W/") ? null : rangeHeader
  const parsedRange = effectiveRange && knownSize !== null ? parseMediaByteRange(effectiveRange, knownSize) : null
  if (effectiveRange && !parsedRange) {
    return noStoreError(416, { "Accept-Ranges": "bytes", "Content-Range": `bytes */${knownSize ?? 0}` })
  }
  let obj: R2Object | R2ObjectBody | null = isHead
    ? (headObj ?? await env.COMMUNITY_MEDIA.head(verified.r2Key))
    : parsedRange
      ? await env.COMMUNITY_MEDIA.get(verified.r2Key, { range: { offset: parsedRange.offset, length: parsedRange.length } })
      : await env.COMMUNITY_MEDIA.get(verified.r2Key)
  if (!obj) return noStoreError(404)
  if (matchesHttpIfNoneMatch(ifNoneMatch, obj.httpEtag ?? null)) {
    await cancelR2(obj)
    return notModified(verified.remainingSec, obj.httpEtag ?? null, "miss")
  }
  let activeRange = parsedRange
  if (parsedRange && ifRange && !matchesHttpIfRangeEtag(ifRange, obj.httpEtag ?? null)) {
    activeRange = null
    if (!isHead) {
      await cancelR2(obj)
      obj = await env.COMMUNITY_MEDIA.get(verified.r2Key)
      if (!obj) return noStoreError(404)
    }
  }
  const totalSize = knownSize && knownSize > 0 ? knownSize : obj.size
  const resolvedCt = resolveServedMime(verified, obj.httpMetadata?.contentType)
  const headers = clientHeaders(verified.remainingSec, obj.httpEtag ?? null, "miss", {
    contentType: resolvedCt, contentLength: activeRange ? activeRange.length : totalSize,
    contentRange: activeRange ? `bytes ${activeRange.offset}-${activeRange.end}/${totalSize}` : null,
  })
  const status = activeRange ? 206 : 200
  if (isHead || !("body" in obj)) return new Response(null, { status, headers })
  if (cache && ctx && totalSize > 0 && totalSize <= MAX_ATTACHMENT_SIZE_BYTES) {
    const cacheKey = new Request(canonicalUrl, { method: "GET" })
    if (status === 200 && totalSize <= TEE_CACHE_MAX_BYTES && !inFlightEdgeFills.has(verified.r2Key)) {
      const [clientBody, cacheBody] = obj.body.tee()
      inFlightEdgeFills.add(verified.r2Key)
      const edgeRes = new Response(cacheBody, { status: 200, headers: popCacheHeaders(resolvedCt, totalSize, obj.httpEtag ?? null) })
      ctx.waitUntil(
        cache.put(cacheKey, edgeRes)
          .catch(async () => { await edgeRes.body?.cancel().catch(() => undefined) })
          .finally(() => { inFlightEdgeFills.delete(verified.r2Key) }),
      )
      return new Response(clientBody, { status, headers })
    }
    scheduleBackgroundFill(env.COMMUNITY_MEDIA, cache, cacheKey, verified, resolvedCt, ctx)
  }
  return new Response(obj.body, { status, headers })
}
