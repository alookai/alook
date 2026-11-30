import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { queries, type Database } from "@alook/shared"

const PAGE_VIEWER_TTL_MS = 60_000

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]"
}

export function pageHostOrigin(value: string | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    const loopback = isLoopbackHostname(url.hostname)
    if (url.username || url.password || url.hostname.includes("*") || url.pathname !== "/" || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) return null
    return url.origin
  } catch { return null }
}

export function buildPublicShareUrl(
  configuredOrigin: string | undefined,
  requestUrl: string,
  token: string,
): string {
  const reqUrl = new URL(requestUrl)
  const shareOrigin = pageHostOrigin(configuredOrigin)
  if (shareOrigin) {
    const shareUrl = new URL(shareOrigin)
    if (!isLoopbackHostname(reqUrl.hostname) || isLoopbackHostname(shareUrl.hostname)) {
      return shareOrigin === reqUrl.origin
        ? new URL(`/p/${token}`, shareOrigin).href
        : new URL(`/${token}`, shareOrigin).href
    }
  }
  return new URL(`/p/${token}`, reqUrl.origin).href
}

export async function fetchPageHost(
  binding: { fetch(request: Request): Promise<Response> } | undefined,
  origin: string,
  path: string,
  init: RequestInit,
): Promise<Response> {
  if (pageHostOrigin(origin) !== origin) throw new Error("Invalid Page host origin")
  const target = new URL(origin)
  const loopback = target.hostname === "localhost" || target.hostname.endsWith(".localhost") || target.hostname === "127.0.0.1" || target.hostname === "[::1]"
  const url = `${origin}${path}`
  if (process.env.NODE_ENV !== "development" || target.protocol !== "http:" || !loopback) {
    if (!binding) throw new Error("Page host service binding unavailable")
    return binding.fetch(new Request(url, init))
  }
  if (binding) {
    try {
      const response = await binding.fetch(new Request(url, init))
      if (response.ok || (response.status >= 400 && response.status < 500)) return response
      await response.body?.cancel()
    } catch { /* fall back to local dev HTTP endpoint */ }
  }
  return fetch(new Request(url, init))
}

export function pageServiceAuthorized(request: Request, secret: string | undefined): boolean {
  if (!secret || Buffer.byteLength(secret) < 32) return false
  const given = request.headers.get("authorization")
  if (!given?.startsWith("Bearer ")) return false
  const expected = createHash("sha256").update(secret).digest()
  const actual = createHash("sha256").update(given.slice(7)).digest()
  return timingSafeEqual(expected, actual)
}

export function pageTicketHash(token: string): string | null {
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? createHash("sha256").update(token).digest("hex") : null
}

function buildEmbedUrl(origin: string, artifactId: string, ticket: string): string {
  const url = new URL(`/alook/open/${encodeURIComponent(artifactId)}`, origin)
  url.hash = new URLSearchParams({ ticket }).toString()
  return url.href
}

export async function issuePageViewer(db: Database, pageId: string, userId: string, origin: string, nowMs = Date.now(), sourceMessageId?: string) {
  const linkedPage = await queries.communityPage.getReadablePage(db, pageId, userId, sourceMessageId)
  const ownedPage = !linkedPage && !sourceMessageId
    ? await queries.communityPage.getOwnedPage(db, pageId, userId)
    : null
  const page = linkedPage ?? ownedPage
  if (!page) return null
  const token = randomBytes(32).toString("base64url")
  const hash = pageTicketHash(token)!
  const expiresAt = new Date(nowMs + PAGE_VIEWER_TTL_MS).toISOString()
  await queries.communityPage.createPageViewerTicket(db, {
    hash,
    kind: "user",
    userId,
    pageId,
    origin,
    ...(linkedPage?.messageId ? { sourceMessageId: linkedPage.messageId } : {}),
    expiresAt,
    now: new Date(nowMs).toISOString(),
  })
  return {
    embedUrl: buildEmbedUrl(origin, page.artifactId, token),
    allowedOrigins: [origin],
    expiresAt,
    canManageShare: page.ownerUserId === userId,
  }
}

export async function issuePublicPageViewer(db: Database, shareToken: string, origin: string, nowMs = Date.now()) {
  const page = await queries.communityPage.getPageByPublicShareToken(db, shareToken)
  if (!page || !page.publicShareToken) return null
  const token = randomBytes(32).toString("base64url")
  const hash = pageTicketHash(token)!
  const expiresAt = new Date(nowMs + PAGE_VIEWER_TTL_MS).toISOString()
  await queries.communityPage.createPageViewerTicket(db, {
    hash,
    kind: "public",
    publicTokenHash: await queries.communityPage.publicShareTokenHash(page.publicShareToken),
    pageId: page.id,
    origin,
    expiresAt,
    now: new Date(nowMs).toISOString(),
  })
  return {
    title: page.title,
    type: page.type,
    embedUrl: buildEmbedUrl(origin, page.artifactId, token),
    allowedOrigins: [origin],
    expiresAt,
  }
}

export async function invalidatePageHostAccess(env: Pick<Env, "ALOOK_PAGE_ORIGIN" | "ALOOK_PAGE_HOST" | "ALOOK_PAGE_SERVICE_KEY">, artifactId: string): Promise<void> {
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (!origin || !env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32) return
  try {
    const response = await fetchPageHost(env.ALOOK_PAGE_HOST, origin, `/alook/invalidate/${encodeURIComponent(artifactId)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}` },
      signal: AbortSignal.timeout(5_000),
    })
    await response.body?.cancel()
  } catch { /* best-effort; 2s AccessCache + 5s DO refresh still revokes */ }
}
