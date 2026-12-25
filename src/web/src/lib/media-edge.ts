import { MAX_ATTACHMENT_SIZE_BYTES } from "@alook/shared/constants/community"
import { verifyMediaEdgePathname, type VerifyMediaEdgeResult } from "@alook/shared/media-edge-token"
import {
  isSafeInlineEdgeContentType,
  matchesHttpIfNoneMatch,
  matchesHttpIfRangeEtag,
  normalizeMediaContentType,
  parseMediaByteRange,
} from "@alook/shared/media-edge-url"

export type MediaEdgeEnv = { COMMUNITY_MEDIA?: R2Bucket, MEDIA_SIGNING_SECRET?: string }
export type MediaEdgeDeps = { cache?: Cache | null, nowSec?: () => number }
type VerifiedEdgeToken = Extract<VerifyMediaEdgeResult, { ok: true }>

const EDGE_CACHE_ORIGIN = "https://media-edge.internal/v1/"
const CLIENT_CSP = "sandbox; default-src 'none'; media-src 'self'; img-src 'self'"
const inFlightEdgeFills = new Set<string>()
const defaultEdgeCache = (): Cache | null =>
  (globalThis as { caches?: { default?: Cache } }).caches?.default ?? null
const noStoreError = (status: number, extra?: Record<string, string>): Response =>
  new Response(null, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extra },
  })
const notModified = (remainingSec: number, etag: string | null): Response =>
  new Response(null, { status: 304, headers: baseClientHeaders(remainingSec, etag) })
const resolveServedMime = (verified: VerifiedEdgeToken, rawMime: string | null | undefined): string => {
  const norm = normalizeMediaContentType(rawMime)
  return verified.kind === "thumb" && isSafeInlineEdgeContentType(norm) ? norm : verified.contentType
}

function baseClientHeaders(remainingSec: number, etag: string | null): Headers {
  const headers = new Headers({
    "Cache-Control": `private, max-age=${remainingSec}, immutable`,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
  })
  if (etag) headers.set("ETag", etag)
  return headers
}

function clientBodyHeaders(
  contentType: string, remainingSec: number, etag: string | null, contentLength: number | null, contentRange: string | null,
): Headers {
  const headers = baseClientHeaders(remainingSec, etag)
  headers.set("Content-Type", contentType)
  headers.set("Content-Disposition", "inline")
  headers.set("Content-Security-Policy", CLIENT_CSP)
  headers.set("Accept-Ranges", "bytes")
  if (contentLength != null) headers.set("Content-Length", String(contentLength))
  if (contentRange) headers.set("Content-Range", contentRange)
  return headers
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
      const cacheHeaders = new Headers({
        "Content-Type": resolveServedMime(verified, full.httpMetadata?.contentType ?? contentType),
        "Content-Length": String(full.size),
        "Accept-Ranges": "bytes",
        "Cache-Control": `public, max-age=${verified.ttlSec}`,
      })
      if (full.httpEtag) cacheHeaders.set("ETag", full.httpEtag)
      const edgeRes = new Response(full.body, { status: 200, headers: cacheHeaders })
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

  const nowSec = (deps.nowSec ?? (() => Math.floor(Date.now() / 1000)))()
  // Always verify HMAC, expiry, r2Key prefix, and inline MIME BEFORE touching caches.default.
  const verified = verifyMediaEdgePathname(new URL(request.url).pathname, env.MEDIA_SIGNING_SECRET, nowSec)
  if (!verified.ok) return noStoreError(verified.status)

  const isHead = method === "HEAD"
  const rangeHeader = request.headers.get("range")
  const ifNoneMatch = request.headers.get("if-none-match")
  const ifRange = rangeHeader ? request.headers.get("if-range") : null
  const cache = deps.cache !== undefined ? deps.cache : defaultEdgeCache()
  const canonicalUrl = `${EDGE_CACHE_ORIGIN}${verified.r2Key}`

  if (cache) {
    const matchHeaders = new Headers()
    const cacheRange = ifRange?.trim().startsWith("W/") ? null : rangeHeader
    if (cacheRange) matchHeaders.set("Range", cacheRange)
    if (ifNoneMatch) matchHeaders.set("If-None-Match", ifNoneMatch)
    let hit = await cache.match(new Request(canonicalUrl, { method, headers: matchHeaders })).catch(() => undefined)
    if (hit && hit.status === 206 && ifRange && !matchesHttpIfRangeEtag(ifRange, hit.headers.get("etag"))) {
      await hit.body?.cancel().catch(() => undefined)
      hit = await cache.match(new Request(canonicalUrl, { method })).catch(() => undefined)
    }
    if (hit) {
      const hitEtag = hit.headers.get("etag")
      if (hit.status === 304 || matchesHttpIfNoneMatch(ifNoneMatch, hitEtag)) {
        await hit.body?.cancel().catch(() => undefined)
        return notModified(verified.remainingSec, hitEtag)
      }
      const allowFullOnIfRangeMismatch = hit.status === 200 && Boolean(ifRange && !matchesHttpIfRangeEtag(ifRange, hitEtag))
      if (hit.status === 206 || (hit.status === 200 && (!cacheRange || allowFullOnIfRangeMismatch))) {
        const lenRaw = hit.headers.get("content-length")
        const len = lenRaw !== null && Number.isFinite(Number(lenRaw)) ? Number(lenRaw) : null
        const headers = clientBodyHeaders(
          resolveServedMime(verified, hit.headers.get("content-type")), verified.remainingSec, hitEtag, len,
          hit.status === 206 ? hit.headers.get("content-range") : null,
        )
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
  if (rangeHeader && (knownSize === null || !Number.isSafeInteger(knownSize) || knownSize < 0)) {
    const head = await env.COMMUNITY_MEDIA.head(verified.r2Key)
    if (!head) return noStoreError(404)
    knownSize = head.size
  }
  const effectiveRange = ifRange?.trim().startsWith("W/") ? null : rangeHeader
  const parsedRange = effectiveRange && knownSize !== null ? parseMediaByteRange(effectiveRange, knownSize) : null
  if (effectiveRange && !parsedRange) {
    return noStoreError(416, { "Accept-Ranges": "bytes", "Content-Range": `bytes */${knownSize ?? 0}` })
  }

  let obj = parsedRange
    ? await env.COMMUNITY_MEDIA.get(verified.r2Key, { range: { offset: parsedRange.offset, length: parsedRange.length } })
    : await env.COMMUNITY_MEDIA.get(verified.r2Key)
  if (!obj) return noStoreError(404)
  if (matchesHttpIfNoneMatch(ifNoneMatch, obj.httpEtag ?? null)) {
    await obj.body?.cancel().catch(() => undefined)
    return notModified(verified.remainingSec, obj.httpEtag ?? null)
  }
  let activeRange = parsedRange
  if (parsedRange && ifRange && !matchesHttpIfRangeEtag(ifRange, obj.httpEtag ?? null)) {
    await obj.body?.cancel().catch(() => undefined)
    obj = await env.COMMUNITY_MEDIA.get(verified.r2Key)
    if (!obj) return noStoreError(404)
    activeRange = null
  }
  const totalSize = knownSize ?? obj.size
  const resolvedCt = resolveServedMime(verified, obj.httpMetadata?.contentType)
  const headers = clientBodyHeaders(
    resolvedCt, verified.remainingSec, obj.httpEtag ?? null,
    activeRange ? activeRange.length : totalSize,
    activeRange ? `bytes ${activeRange.offset}-${activeRange.end}/${totalSize}` : null,
  )
  const status = activeRange ? 206 : 200
  if (isHead) {
    await obj.body?.cancel().catch(() => undefined)
    return new Response(null, { status, headers })
  }
  if (cache && ctx && totalSize > 0 && totalSize <= MAX_ATTACHMENT_SIZE_BYTES) {
    scheduleBackgroundFill(env.COMMUNITY_MEDIA, cache, new Request(canonicalUrl, { method: "GET" }), verified, resolvedCt, ctx)
  }
  return new Response(obj.body, { status, headers })
}
