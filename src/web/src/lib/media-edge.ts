import { MAX_ATTACHMENT_SIZE_BYTES } from "@alook/shared/constants/community"
import {
  fetchR2MediaObject,
  matchesHttpIfNoneMatch,
  matchesHttpIfRangeEtag,
  mediaEdgeCacheNamespace,
  normalizeMediaContentType,
  SAFE_THUMBNAIL_MEDIA_EDGE_TYPES,
  verifyMediaEdgePathname,
  type VerifyMediaEdgeResult,
} from "@alook/shared/media-edge"

export interface MediaEdgeEnv {
  COMMUNITY_MEDIA?: R2Bucket
  MEDIA_SIGNING_SECRET?: string
}

export interface MediaEdgeDeps {
  cache?: Cache | null
  nowSec?: () => number
}

type VerifiedEdgeToken = Extract<VerifyMediaEdgeResult, { ok: true }>

const POP_CACHE_CONTROL = "public, max-age=604800, immutable"
const TEE_CACHE_MAX_BYTES = 4 * 1024 * 1024
const CLIENT_CSP = "sandbox; default-src 'none'; media-src 'self'; img-src 'self'"
const SEC_HDRS = {
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
}
const inFlightEdgeFills = new Set<string>()

function noStoreError(status: number, extra?: Record<string, string>): Response {
  return new Response(null, { status, headers: { "Cache-Control": "no-store", ...SEC_HDRS, ...extra } })
}

function cancelBody(res: Response): Promise<void> {
  return res.body?.cancel().catch(() => undefined) ?? Promise.resolve()
}

function edgeResponse(
  status: number,
  remainingSec: number,
  etag: string | null,
  cacheState: "hit" | "miss",
  body: ReadableStream<Uint8Array> | null,
  meta?: { contentType: string; contentLength: number | null; contentRange: string | null },
): Response {
  const headers = new Headers({
    "Cache-Control": `private, max-age=${remainingSec}, immutable`,
    "Server-Timing": `edge-cache;desc=${cacheState}`,
    ...SEC_HDRS,
    ...(etag ? { ETag: etag } : {}),
    ...(meta
      ? {
          "Content-Type": meta.contentType,
          "Content-Disposition": "inline",
          "Content-Security-Policy": CLIENT_CSP,
          "Accept-Ranges": "bytes",
          ...(meta.contentLength != null ? { "Content-Length": String(meta.contentLength) } : {}),
          ...(meta.contentRange ? { "Content-Range": meta.contentRange } : {}),
        }
      : {}),
  })
  return new Response(body, { status, headers })
}

function resolveServedMime(verified: VerifiedEdgeToken, rawMime: string | null | undefined): string {
  const norm = normalizeMediaContentType(rawMime)
  return verified.kind === "thumb" && SAFE_THUMBNAIL_MEDIA_EDGE_TYPES.has(norm) ? norm : verified.contentType
}

function warmPopCache(
  bucket: R2Bucket,
  cache: Cache,
  cacheKey: Request,
  verified: VerifiedEdgeToken,
  contentType: string,
  ctx: Pick<ExecutionContext, "waitUntil">,
  tee?: { body: ReadableStream<Uint8Array>; size: number; etag: string | null },
): void {
  if (inFlightEdgeFills.has(verified.r2Key)) return
  inFlightEdgeFills.add(verified.r2Key)
  ctx.waitUntil(
    (async () => {
      try {
        const full = tee ? null : await bucket.get(verified.r2Key)
        if (!tee && (!full?.body || full.size <= 0 || full.size > MAX_ATTACHMENT_SIZE_BYTES)) {
          await full?.body?.cancel().catch(() => undefined)
          return
        }
        const ct = tee ? contentType : resolveServedMime(verified, full!.httpMetadata?.contentType ?? contentType)
        const etag = tee ? tee.etag : (full!.httpEtag ?? null)
        const edgeRes = new Response(tee ? tee.body : full!.body, {
          status: 200,
          headers: {
            "Content-Type": ct,
            "Content-Length": String(tee ? tee.size : full!.size),
            "Accept-Ranges": "bytes",
            "Cache-Control": POP_CACHE_CONTROL,
            ...(etag ? { ETag: etag } : {}),
          },
        })
        await cache.put(cacheKey, edgeRes).catch(() => cancelBody(edgeRes))
      } catch {
        await tee?.body.cancel().catch(() => undefined)
      } finally {
        inFlightEdgeFills.delete(verified.r2Key)
      }
    })(),
  )
}

export async function handleMediaEdgeRequest(
  request: Request,
  env: MediaEdgeEnv,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  deps: MediaEdgeDeps = {},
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
  const cache =
    deps.cache !== undefined
      ? deps.cache
      : ((globalThis as { caches?: { default?: Cache } }).caches?.default ?? null)
  const ns = mediaEdgeCacheNamespace(env.MEDIA_SIGNING_SECRET)
  const canonicalUrl = `${reqUrl.origin}/__media-edge-cache/v1/${ns}/${verified.r2Key}`

  if (cache) {
    const matchHeaders = new Headers()
    const cacheRange = ifRange?.trim().startsWith("W/") ? null : rangeHeader
    if (cacheRange) matchHeaders.set("Range", cacheRange)
    if (ifNoneMatch) matchHeaders.set("If-None-Match", ifNoneMatch)
    let hit = await cache.match(new Request(canonicalUrl, { method: "GET", headers: matchHeaders })).catch(() => undefined)
    if (hit?.status === 206 && ifRange && !matchesHttpIfRangeEtag(ifRange, hit.headers.get("etag"))) {
      await cancelBody(hit)
      hit = await cache.match(new Request(canonicalUrl, { method: "GET" })).catch(() => undefined)
    }
    if (hit) {
      const hitEtag = hit.headers.get("etag")
      if (hit.status === 304 || matchesHttpIfNoneMatch(ifNoneMatch, hitEtag)) {
        await cancelBody(hit)
        return edgeResponse(304, verified.remainingSec, hitEtag, "hit", null)
      }
      const rangeMismatch = Boolean(ifRange && !matchesHttpIfRangeEtag(ifRange, hitEtag))
      const valid206 = hit.status === 206 && Boolean(hit.headers.get("content-range"))
      if (valid206 || (hit.status === 200 && (!cacheRange || rangeMismatch))) {
        const len = Number(hit.headers.get("content-length"))
        if (isHead) await cancelBody(hit)
        return edgeResponse(hit.status, verified.remainingSec, hitEtag, "hit", isHead ? null : hit.body, {
          contentType: resolveServedMime(verified, hit.headers.get("content-type")),
          contentLength: hit.headers.has("content-length") && Number.isFinite(len) ? len : null,
          contentRange: hit.status === 206 ? hit.headers.get("content-range") : null,
        })
      }
      await cancelBody(hit)
    }
  }

  const fetched = await fetchR2MediaObject(env.COMMUNITY_MEDIA, verified.r2Key, {
    isHead,
    knownSize: verified.size,
    rangeHeader,
    ifNoneMatch,
    ifRange,
    preferHead: true,
  })
  if (fetched.kind === "missing") return noStoreError(404)
  if (fetched.kind === "range-invalid") {
    return noStoreError(416, { "Accept-Ranges": "bytes", "Content-Range": `bytes */${fetched.totalSize}` })
  }
  if (fetched.kind === "not-modified") {
    return edgeResponse(304, verified.remainingSec, fetched.etag, "miss", null)
  }

  const { obj, etag, activeRange, totalSize } = fetched
  const resolvedCt = resolveServedMime(verified, obj.httpMetadata?.contentType)
  const meta = {
    contentType: resolvedCt,
    contentLength: activeRange ? activeRange.length : totalSize,
    contentRange: activeRange ? `bytes ${activeRange.offset}-${activeRange.end}/${totalSize}` : null,
  }
  const status = activeRange ? 206 : 200
  if (isHead || !("body" in obj)) {
    return edgeResponse(status, verified.remainingSec, etag, "miss", null, meta)
  }
  if (cache && ctx && totalSize > 0 && totalSize <= MAX_ATTACHMENT_SIZE_BYTES) {
    const cacheKey = new Request(canonicalUrl, { method: "GET" })
    const canTee =
      status === 200
      && obj.size > 0
      && obj.size <= TEE_CACHE_MAX_BYTES
      && !inFlightEdgeFills.has(verified.r2Key)
    if (canTee) {
      const [clientBody, cacheBody] = obj.body.tee()
      warmPopCache(env.COMMUNITY_MEDIA, cache, cacheKey, verified, resolvedCt, ctx, { body: cacheBody, size: obj.size, etag })
      return edgeResponse(status, verified.remainingSec, etag, "miss", clientBody, meta)
    }
    warmPopCache(env.COMMUNITY_MEDIA, cache, cacheKey, verified, resolvedCt, ctx)
  }
  return edgeResponse(status, verified.remainingSec, etag, "miss", obj.body, meta)
}
