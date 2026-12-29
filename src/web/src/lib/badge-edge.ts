import { matchesHttpIfNoneMatch } from "@alook/shared/media-edge"
import {
  ALOOK_FAVICON_32_PNG_BASE64,
  BADGE_PATH_PREFIX,
  DEFAULT_BADGE_LEFT_LABEL,
  DEFAULT_BADGE_RIGHT_LABEL,
  measureBadgeTextWidth,
  renderAlookBadgeSvg,
  sanitizeBadgeLabel,
} from "./alook-badge"

export {
  ALOOK_FAVICON_32_PNG_BASE64,
  BADGE_PATH_PREFIX,
  measureBadgeTextWidth,
  renderAlookBadgeSvg,
}

export const BADGE_CACHE_PATH_PREFIX = "/__badge-edge-cache"
export const MAX_HOT_BADGE_CACHE = 256

// Bump on any SVG markup, favicon, palette, or glyph-width change to bust cached ETags/PoP entries.
const BADGE_CACHE_VERSION = "v2"

const MAX_RAW_LABEL_CHARS = 1024
const MAX_QUERY_KEY_CHARS = 15

const BADGE_CACHE_CONTROL =
  "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400"
const BADGE_CDN_CACHE_CONTROL = "public, max-age=604800, stale-while-revalidate=86400"

const BADGE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Cross-Origin-Resource-Policy": "cross-origin",
  "Content-Security-Policy":
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Robots-Tag": "noindex",
}

const TEXT_ENCODER = new TextEncoder()
const FNV64_OFFSET = 0xcbf29ce484222325n
const FNV64_PRIME = 0x100000001b3n
const FNV64_MASK = 0xffffffffffffffffn

export interface CachedBadgeEntry {
  bytes: Uint8Array<ArrayBuffer>
  etag: string
}

export interface BadgeEdgeDeps {
  cache?: Cache | null
  memoryCache?: Map<string, CachedBadgeEntry> | null
}

type BadgeCacheState = "mem-hit" | "edge-hit" | "miss"

type ParseBadgeResult =
  | { ok: true; left: string; right: string }
  | { ok: false; status: 400 | 404 }

const hotBadgeCache = new Map<string, CachedBadgeEntry>()

export function clearBadgeEdgeMemoryCacheForTest(): void {
  hotBadgeCache.clear()
}

function readHotBadge(
  store: Map<string, CachedBadgeEntry>,
  key: string,
): CachedBadgeEntry | undefined {
  const entry = store.get(key)
  if (!entry) return undefined
  store.delete(key)
  store.set(key, entry)
  return entry
}

function writeHotBadge(
  store: Map<string, CachedBadgeEntry>,
  key: string,
  entry: CachedBadgeEntry,
): void {
  if (store.has(key)) {
    store.delete(key)
  } else if (store.size >= MAX_HOT_BADGE_CACHE) {
    const oldestKey = store.keys().next().value
    if (oldestKey !== undefined) store.delete(oldestKey)
  }
  store.set(key, entry)
}

function parseBadgeQueryParams(
  search: string,
): { ok: true; left?: string; right?: string } | { ok: false } {
  if (search.length <= 1) return { ok: true }
  let left: string | undefined
  let right: string | undefined
  let start = 1
  while (start < search.length) {
    const amp = search.indexOf("&", start)
    const end = amp === -1 ? search.length : amp
    if (end > start) {
      const eq = search.indexOf("=", start)
      const hasEq = eq !== -1 && eq < end
      const keyEnd = hasEq ? eq : end
      if (keyEnd - start <= MAX_QUERY_KEY_CHARS) {
        let key: string | null = null
        try {
          key = decodeURIComponent(search.slice(start, keyEnd).replaceAll("+", " "))
        } catch {
          key = null
        }
        if (
          (key === "left" && left === undefined)
          || (key === "right" && right === undefined)
        ) {
          if (hasEq && end - eq - 1 > MAX_RAW_LABEL_CHARS) return { ok: false }
          const rawVal = hasEq ? search.slice(eq + 1, end) : ""
          let decoded: string
          try {
            decoded = decodeURIComponent(rawVal.replaceAll("+", " "))
          } catch {
            return { ok: false }
          }
          if (key === "left") left = decoded
          else right = decoded
          if (left !== undefined && right !== undefined) break
        }
      }
    }
    if (amp === -1) break
    start = amp + 1
  }
  return { ok: true, left, right }
}

function parseBadgeRequest(url: URL): ParseBadgeResult {
  const rest = url.pathname.slice(BADGE_PATH_PREFIX.length)
  if (rest === "" || rest === "/") {
    const query = parseBadgeQueryParams(url.search)
    if (!query.ok) return { ok: false, status: 400 }
    const left = query.left === undefined ? DEFAULT_BADGE_LEFT_LABEL : sanitizeBadgeLabel(query.left)
    const right = query.right === undefined ? DEFAULT_BADGE_RIGHT_LABEL : sanitizeBadgeLabel(query.right)
    if (left === null || right === null) return { ok: false, status: 400 }
    return { ok: true, left, right }
  }

  const trimmedPath = rest.endsWith("/") ? rest.slice(1, -1) : rest.slice(1)
  const rawSegments = trimmedPath.split("/", 3)
  if (rawSegments.length > 2 || rawSegments.some((segment) => segment.length === 0)) {
    return { ok: false, status: 404 }
  }

  const decoded: string[] = []
  for (const segment of rawSegments) {
    if (segment.length > MAX_RAW_LABEL_CHARS) return { ok: false, status: 400 }
    try {
      decoded.push(decodeURIComponent(segment))
    } catch {
      return { ok: false, status: 400 }
    }
  }

  const left = decoded.length === 2 ? sanitizeBadgeLabel(decoded[0]!) : DEFAULT_BADGE_LEFT_LABEL
  const right = sanitizeBadgeLabel(decoded.length === 2 ? decoded[1]! : decoded[0]!)
  if (left === null || right === null) return { ok: false, status: 400 }
  return { ok: true, left, right }
}

export function computeBadgeEtag(left: string, right: string): string {
  const preimage = `${BADGE_CACHE_VERSION}|${left.length}:${left}|${right.length}:${right}`
  let hash = FNV64_OFFSET
  for (const byte of TEXT_ENCODER.encode(preimage)) {
    hash = ((hash ^ BigInt(byte)) * FNV64_PRIME) & FNV64_MASK
  }
  return `"${BADGE_CACHE_VERSION}-${hash.toString(16).padStart(16, "0")}"`
}

function noStoreResponse(status: number, extra?: Record<string, string>): Response {
  return new Response(null, {
    status,
    headers: {
      "Cache-Control": "no-store",
      ...BADGE_SECURITY_HEADERS,
      ...extra,
    },
  })
}

function badgeResponse(
  status: 200 | 304,
  body: BodyInit | null,
  etag: string,
  contentLength: string | null,
  cacheState?: BadgeCacheState,
): Response {
  return new Response(status === 304 ? null : body, {
    status,
    headers: {
      ...(status === 200
        ? {
            "Content-Type": "image/svg+xml; charset=utf-8",
            ...(contentLength !== null ? { "Content-Length": contentLength } : {}),
          }
        : {}),
      ETag: etag,
      "Cache-Control": BADGE_CACHE_CONTROL,
      "CDN-Cache-Control": BADGE_CDN_CACHE_CONTROL,
      Vary: "Accept-Encoding",
      ...(cacheState ? { "Server-Timing": `badge-cache;desc=${cacheState}` } : {}),
      ...BADGE_SECURITY_HEADERS,
    },
  })
}

function cancelBody(res: Response): Promise<void> {
  return res.body?.cancel().catch(() => undefined) ?? Promise.resolve()
}

export async function handleBadgeEdgeRequest(
  request: Request,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  deps: BadgeEdgeDeps = {},
): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method !== "GET" && method !== "HEAD") {
    return noStoreResponse(405, { Allow: "GET, HEAD" })
  }

  const url = new URL(request.url)
  const parsed = parseBadgeRequest(url)
  if (!parsed.ok) {
    return noStoreResponse(parsed.status)
  }

  const isHead = method === "HEAD"
  const etag = computeBadgeEtag(parsed.left, parsed.right)
  const ifNoneMatch = request.headers.get("if-none-match")
  const canonicalQuery =
    `l=${encodeURIComponent(parsed.left)}&r=${encodeURIComponent(parsed.right)}`
  const memCache = deps.memoryCache !== undefined ? deps.memoryCache : hotBadgeCache

  if (memCache) {
    const memHit = readHotBadge(memCache, canonicalQuery)
    if (memHit) {
      if (matchesHttpIfNoneMatch(ifNoneMatch, memHit.etag)) {
        return badgeResponse(304, null, memHit.etag, null, "mem-hit")
      }
      return badgeResponse(
        200,
        isHead ? null : memHit.bytes,
        memHit.etag,
        String(memHit.bytes.byteLength),
        "mem-hit",
      )
    }
  }

  const cache =
    deps.cache !== undefined
      ? deps.cache
      : ((globalThis as { caches?: { default?: Cache } }).caches?.default ?? null)
  const cacheUrl =
    `${url.origin}${BADGE_CACHE_PATH_PREFIX}/${BADGE_CACHE_VERSION}?${canonicalQuery}`
  const cacheKey = new Request(cacheUrl, { method: "GET" })

  if (cache) {
    const hit = await cache.match(cacheKey).catch(() => undefined)
    if (hit) {
      const hitEtag = hit.headers.get("etag") ?? etag
      if (matchesHttpIfNoneMatch(ifNoneMatch, hitEtag)) {
        await cancelBody(hit)
        return badgeResponse(304, null, hitEtag, null, "edge-hit")
      }
      if (isHead) {
        await cancelBody(hit)
        return badgeResponse(200, null, hitEtag, hit.headers.get("content-length"), "edge-hit")
      }
      const bytes = await hit
        .arrayBuffer()
        .then((buf) => new Uint8Array(buf))
        .catch(() => null)
      if (bytes) {
        if (memCache) writeHotBadge(memCache, canonicalQuery, { bytes, etag: hitEtag })
        return badgeResponse(200, bytes, hitEtag, String(bytes.byteLength), "edge-hit")
      }
    }
  }

  if (matchesHttpIfNoneMatch(ifNoneMatch, etag)) {
    return badgeResponse(304, null, etag, null, "miss")
  }

  const bytes = TEXT_ENCODER.encode(renderAlookBadgeSvg(parsed.left, parsed.right))
  const contentLength = String(bytes.byteLength)
  if (memCache) {
    writeHotBadge(memCache, canonicalQuery, { bytes, etag })
  }
  if (cache && typeof ctx?.waitUntil === "function") {
    const edgeRes = badgeResponse(200, bytes, etag, contentLength)
    ctx.waitUntil(cache.put(cacheKey, edgeRes).catch(() => cancelBody(edgeRes)))
  }
  return badgeResponse(200, isHead ? null : bytes, etag, contentLength, "miss")
}
