import { matchesHttpIfNoneMatch } from "@alook/shared/media-edge"

export const BADGE_PATH_PREFIX = "/badge"
export const BADGE_CACHE_PATH_PREFIX = "/__badge-edge-cache"
export const MAX_HOT_BADGE_CACHE = 256

// Bump on any SVG markup, favicon, palette, or glyph-width change to bust cached ETags/PoP entries.
const BADGE_CACHE_VERSION = "v1"

const DEFAULT_LEFT_LABEL = "Alook"
const DEFAULT_RIGHT_LABEL = "Join us"
const MAX_LABEL_CODE_POINTS = 64
const MAX_RAW_LABEL_CHARS = 1024
const MAX_QUERY_KEY_CHARS = 15

const BADGE_HEIGHT = 20
const LEFT_BG = "#1F1B18"
const RIGHT_BG = "#E87D0D"
const ICON_X = 5
const ICON_Y = 3
const ICON_SIZE = 14
const ICON_GAP = 4
const SIDE_PAD = 6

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

// 32x32 single-head Alook mascot PNG extracted from src/web/src/app/favicon.ico (guarded in tests).
export const ALOOK_FAVICON_32_PNG_BASE64 = [
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAC9ElEQVR4Ae3AA6AkWZbG8f937o3IzKdyS2Oubdu2bdu2bdu2",
  "bWmMnpZKr54yMyLu+Xa3anqmhztr1a/y34vKv4O/68HHmZavRfqluZ/it6Fd0gee/Wv+ZYh/A3/Xg48zHH4W8NG8YH+N4rvp",
  "Ft+j97l1l+cP8a/kb7vutcn8LvCDeZHoViLeRx9wz2/zvBD/An/XdQ9maK8FvDTw2sBL828SH6MPuvereU6IF8Dfdt1rk+2r",
  "gJfmP4p4H33g2e/m2RDPxd/14OMMR98Ffmv+U+ht9EH3/TRXIB7A3/Xg4wyHvwW8NP9pdCv9xsvofW7dBQgeaDz8KeCl+U/l",
  "BzMefjZXEDyTv/XMe2Nem/8K5r24guB+1mfxLzn14vDmPwVv+N1w6sV5Hq/yefDmPwUv9wn8C477W8+8N0AA+FvPvDf4wfxL",
  "3vyn4IZX42t+5snsvvTn8xxe4oPgJT6I337SyE/f/gi4/tV44fTWAAGA9dq8KGbH+O3f/m0++qM/mq/+jh/nOfQ7AHz2Z382",
  "b/M2bwPbN/NC2a8FIAB/y5mLwHH+JY98Z3jtr+Wrv+KLee+H/C3Hz/06z9Ifg7f4aX77786y+7Q/5q2nr+Rf1JeHCMDfcsb8",
  "d4jyOuFvPfPS/Dvdej55n+/ZRx90llvPJ/8KVFSO48a/xnt/9z7PuJAA3Hq+ceu5xrFF8FlvvsmDTwX/ClT+Dd76pWf89pNG",
  "/vr2ifd65TkPPl1465fqOb4h/pWo/Bu89Uv3vPVL9/wHoPLfi8p/LyqZr81/H4KI3+a/D5X/RvqAe3479AH3/DboGfyX0zMA",
  "AgD01fzX+26AANAH3fvVoO/hv4z+hn7jqwGCZ9IH3ffeEB/Dfzr9DX28td7n1l0A8Vz8Xdc9mCHfG/zRwDH+41wCfTX9xlfr",
  "fW7d5QrEC+Fvu+61cXtrzEuDHgx+EP8qegbw28i/Tbf503qfW3d5Toh/JX/bda/N/dwejPVgAORbUbmVZ9IH3PPb/MsQ/734",
  "R5Ji0ZCzMywFAAAAAElFTkSuQmCC",
].join("")

const ALOOK_BADGE_ICON_IMAGE =
  `<image x="${ICON_X}" y="${ICON_Y}" width="${ICON_SIZE}" height="${ICON_SIZE}" `
  + `href="data:image/png;base64,${ALOOK_FAVICON_32_PNG_BASE64}"/>`

const TEXT_ENCODER = new TextEncoder()
const FNV64_OFFSET = 0xcbf29ce484222325n
const FNV64_PRIME = 0x100000001b3n
const FNV64_MASK = 0xffffffffffffffffn

// Verdana 11px proportional glyph widths (px); fallback 6.8px for other non-wide code points.
const VERDANA_11_WIDTHS: Readonly<Record<string, number>> = {
  " ": 3.9, "!": 4.3, '"': 5.0, "#": 9.0, "$": 7.0, "%": 11.8, "&": 8.0, "'": 3.0,
  "(": 5.0, ")": 5.0, "*": 7.0, "+": 9.0, ",": 4.0, "-": 5.0, ".": 4.0, "/": 5.0,
  "0": 7.0, "1": 7.0, "2": 7.0, "3": 7.0, "4": 7.0, "5": 7.0, "6": 7.0, "7": 7.0,
  "8": 7.0, "9": 7.0, ":": 5.0, ";": 5.0, "<": 9.0, "=": 9.0, ">": 9.0, "?": 6.0,
  "@": 11.0, A: 7.5, B: 7.5, C: 7.7, D: 8.5, E: 7.0, F: 6.3, G: 8.5, H: 8.3,
  I: 4.6, J: 5.0, K: 7.6, L: 6.1, M: 9.3, N: 8.2, O: 8.7, P: 6.6, Q: 8.7, R: 7.7,
  S: 7.5, T: 6.8, U: 8.1, V: 7.5, W: 10.9, X: 7.5, Y: 6.8, Z: 7.5, "[": 5.0,
  "\\": 5.0, "]": 5.0, "^": 9.0, _: 7.0, "`": 7.0, a: 6.6, b: 6.9, c: 5.7, d: 6.9,
  e: 6.6, f: 3.9, g: 6.9, h: 7.0, i: 3.0, j: 3.8, k: 6.5, l: 3.0, m: 10.7, n: 7.0,
  o: 6.7, p: 6.9, q: 6.9, r: 4.7, s: 5.7, t: 4.3, u: 7.0, v: 6.5, w: 9.0, x: 6.5,
  y: 6.5, z: 5.8, "{": 7.0, "|": 5.0, "}": 7.0, "~": 9.0,
}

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

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x200b && cp <= 0x200d)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0x1f3fb && cp <= 0x1f3ff)
  )
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f)
    || (cp >= 0x2600 && cp <= 0x27bf)
    || (cp >= 0x2e80 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe6f)
    || (cp >= 0xff01 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f000 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3ffff)
  )
}

export function measureBadgeTextWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const ascii = VERDANA_11_WIDTHS[ch]
    if (ascii !== undefined) {
      width += ascii
      continue
    }
    const cp = ch.codePointAt(0)!
    if (isZeroWidthCodePoint(cp)) continue
    width += isWideCodePoint(cp) ? 11.2 : 6.8
  }
  return Math.max(1, Math.ceil(width))
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

function sanitizeLabel(raw: string): string | null {
  let cleaned = ""
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!
    if (
      cp <= 0x1f
      || (cp >= 0x7f && cp <= 0x9f)
      || (cp >= 0xd800 && cp <= 0xdfff)
      || cp === 0xfffe
      || cp === 0xffff
    ) {
      continue
    }
    cleaned += ch
  }
  const trimmed = cleaned.trim()
  if (!trimmed) return null
  let count = 0
  for (let i = 0; i < trimmed.length;) {
    count += 1
    if (count > MAX_LABEL_CODE_POINTS) return null
    i += trimmed.codePointAt(i)! > 0xffff ? 2 : 1
  }
  return trimmed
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
    const left = query.left === undefined ? DEFAULT_LEFT_LABEL : sanitizeLabel(query.left)
    const right = query.right === undefined ? DEFAULT_RIGHT_LABEL : sanitizeLabel(query.right)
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

  const left = decoded.length === 2 ? sanitizeLabel(decoded[0]!) : DEFAULT_LEFT_LABEL
  const right = sanitizeLabel(decoded.length === 2 ? decoded[1]! : decoded[0]!)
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

export function renderAlookBadgeSvg(left: string, right: string): string {
  const leftTextWidth = measureBadgeTextWidth(left)
  const rightTextWidth = measureBadgeTextWidth(right)
  const leftTextStart = ICON_X + ICON_SIZE + ICON_GAP
  const leftWidth = leftTextStart + leftTextWidth + SIDE_PAD
  const rightWidth = SIDE_PAD + rightTextWidth + SIDE_PAD
  const totalWidth = leftWidth + rightWidth
  const leftTextX = Math.round((leftTextStart + leftTextWidth / 2) * 10)
  const rightTextX = Math.round((leftWidth + rightWidth / 2) * 10)
  const leftTextLen = leftTextWidth * 10
  const rightTextLen = rightTextWidth * 10
  const escapedLeft = escapeXml(left)
  const escapedRight = escapeXml(right)
  const accessibleLabel = `${escapedLeft}: ${escapedRight}`
  const clipId = `alook-badge-clip-${totalWidth}`

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${BADGE_HEIGHT}" `,
    `role="img" aria-label="${accessibleLabel}">`,
    `<title>${accessibleLabel}</title>`,
    `<linearGradient id="alook-badge-gloss" x2="0" y2="100%">`,
    `<stop offset="0" stop-color="#bbb" stop-opacity=".1"/>`,
    `<stop offset="1" stop-color="#000" stop-opacity=".1"/>`,
    `</linearGradient>`,
    `<clipPath id="${clipId}">`,
    `<rect width="${totalWidth}" height="${BADGE_HEIGHT}" rx="3" fill="#fff"/>`,
    `</clipPath>`,
    `<g clip-path="url(#${clipId})">`,
    `<rect width="${leftWidth}" height="${BADGE_HEIGHT}" fill="${LEFT_BG}"/>`,
    `<rect x="${leftWidth}" width="${rightWidth}" height="${BADGE_HEIGHT}" fill="${RIGHT_BG}"/>`,
    `<rect width="${totalWidth}" height="${BADGE_HEIGHT}" fill="url(#alook-badge-gloss)"/>`,
    `</g>`,
    ALOOK_BADGE_ICON_IMAGE,
    `<g fill="#fff" text-anchor="middle" `,
    `font-family="Verdana,Geneva,DejaVu Sans,sans-serif" `,
    `text-rendering="geometricPrecision" font-size="110">`,
    `<text aria-hidden="true" x="${leftTextX}" y="150" fill="#010101" `,
    `fill-opacity=".3" transform="scale(.1)" textLength="${leftTextLen}">${escapedLeft}</text>`,
    `<text x="${leftTextX}" y="140" transform="scale(.1)" `,
    `textLength="${leftTextLen}">${escapedLeft}</text>`,
    `<text aria-hidden="true" x="${rightTextX}" y="150" fill="#010101" `,
    `fill-opacity=".3" transform="scale(.1)" textLength="${rightTextLen}">${escapedRight}</text>`,
    `<text x="${rightTextX}" y="140" transform="scale(.1)" `,
    `textLength="${rightTextLen}">${escapedRight}</text>`,
    `</g></svg>`,
  ].join("")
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
