import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { queries, type Database } from "@alook/shared"
import { pageAccessRole } from "./page-access.server"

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

function buildOpenActionUrl(origin: string, artifactId: string): string {
  return new URL(`/alook/open/${encodeURIComponent(artifactId)}`, origin).href
}

function pageContentOrigin(origin: string, artifactId: string, publicShareOrigin?: string): string | null {
  try {
    const shareOrigin = pageHostOrigin(publicShareOrigin)
    if (shareOrigin) {
      const shareUrl = new URL(shareOrigin)
      if (!isLoopbackHostname(shareUrl.hostname)) {
        return `${shareUrl.protocol}//${artifactId.replace("_", "-")}.${shareUrl.hostname}`
      }
    }
    const hostUrl = new URL(origin)
    if (hostUrl.hostname === "page.alook.ai") {
      return `https://${artifactId.replace("_", "-")}.alook.page`
    }
    return null
  } catch {
    return null
  }
}

function signPageOpenAssertion(
  secret: string | undefined,
  input: {
    artifactId: string
    subject: string
    name: string
    role: "editor" | "viewer"
    origin: string
    nowMs?: number
  },
): string | null {
  if (!secret || Buffer.byteLength(secret) < 32) return null
  const nowMs = input.nowMs ?? Date.now()
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    artifactId: input.artifactId,
    subject: input.subject,
    name: input.name.slice(0, 256),
    role: input.role,
    origin: input.origin,
    nonce: randomBytes(18).toString("base64url"),
    exp: nowMs + PAGE_VIEWER_TTL_MS,
  }), "utf8").toString("base64url")
  const sig = createHmac("sha256", secret).update(payload).digest("base64url")
  return `${payload}.${sig}`
}

async function mintDirectPageOpen(
  binding: { fetch(request: Request): Promise<Response> } | undefined,
  origin: string,
  secret: string | undefined,
  input: {
    artifactId: string
    subject: string
    name: string
    role: "editor" | "viewer"
  },
): Promise<{ directUrl: string; contentOrigin: string; staticDirect?: boolean; contentVersion?: string } | null> {
  if (!secret || Buffer.byteLength(secret) < 32) return null
  if (!binding && process.env.NODE_ENV !== "development") return null
  try {
    const response = await fetchPageHost(
      binding,
      origin,
      `/alook/direct-open/${encodeURIComponent(input.artifactId)}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${secret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          subject: input.subject,
          name: input.name.slice(0, 256),
          role: input.role,
        }),
        signal: AbortSignal.timeout(4_000),
      },
    )
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    const body = (await response.json()) as {
      directUrl?: unknown
      contentOrigin?: unknown
      staticDirect?: unknown
      contentVersion?: unknown
    }
    if (typeof body.directUrl !== "string" || typeof body.contentOrigin !== "string") return null
    const parsedUrl = new URL(body.directUrl)
    const normalizedOrigin = pageHostOrigin(body.contentOrigin)
    if (!normalizedOrigin || parsedUrl.origin !== normalizedOrigin || parsedUrl.username || parsedUrl.password) return null
    return {
      directUrl: parsedUrl.href,
      contentOrigin: normalizedOrigin,
      ...(typeof body.staticDirect === "boolean" ? { staticDirect: body.staticDirect } : {}),
      ...(typeof body.contentVersion === "string" && body.contentVersion ? { contentVersion: body.contentVersion } : {}),
    }
  } catch {
    return null
  }
}

export async function issuePageViewer(
  db: Database,
  pageId: string,
  userId: string,
  origin: string,
  nowMs = Date.now(),
  sourceMessageId?: string,
  options?: {
    serviceKey?: string
    publicShareOrigin?: string
    pageHost?: { fetch(request: Request): Promise<Response> }
    writeDb?: Database
  },
) {
  const linkedPage = await queries.communityPage.getReadablePage(db, pageId, userId, sourceMessageId)
  const ownedPage = !linkedPage && !sourceMessageId
    ? await queries.communityPage.getOwnedPage(db, pageId, userId)
    : null
  const page = linkedPage ?? ownedPage
  if (!page) return null
  const expiresAt = new Date(nowMs + PAGE_VIEWER_TTL_MS).toISOString()
  let contentOrigin = pageContentOrigin(origin, page.artifactId, options?.publicShareOrigin)

  const canSignDirect = Boolean(options?.serviceKey && Buffer.byteLength(options.serviceKey) >= 32 && typeof queries.user?.getUserPublic === "function")
  const [viewerUser, resolvedRole] = canSignDirect
    ? await Promise.all([
        queries.user.getUserPublic(db, userId),
        page.ownerUserId === userId
          ? Promise.resolve<"editor">("editor")
          : pageAccessRole(db, page.artifactId, userId).catch(() => null),
      ])
    : [null, null]

  const direct = canSignDirect && viewerUser && (resolvedRole === "editor" || resolvedRole === "viewer")
    ? await mintDirectPageOpen(options?.pageHost, origin, options!.serviceKey, {
        artifactId: page.artifactId,
        subject: viewerUser.id,
        name: viewerUser.name,
        role: resolvedRole,
      })
    : null
  if (direct) contentOrigin = direct.contentOrigin

  const openAssertion = !direct && canSignDirect && viewerUser && (resolvedRole === "editor" || resolvedRole === "viewer")
    ? signPageOpenAssertion(options!.serviceKey, {
        artifactId: page.artifactId,
        subject: viewerUser.id,
        name: viewerUser.name,
        role: resolvedRole,
        origin,
        nowMs,
      })
    : null

  let embedUrl = buildOpenActionUrl(origin, page.artifactId)
  if (!direct) {
    const token = randomBytes(32).toString("base64url")
    const hash = pageTicketHash(token)!
    await queries.communityPage.createPageViewerTicket(options?.writeDb ?? db, {
      hash,
      kind: "user",
      userId,
      pageId,
      origin,
      ...(linkedPage?.messageId ? { sourceMessageId: linkedPage.messageId } : {}),
      expiresAt,
      now: new Date(nowMs).toISOString(),
    })
    embedUrl = buildEmbedUrl(origin, page.artifactId, token)
  }
  const allowedOrigins = direct ? [origin, direct.contentOrigin] : [origin]
  return {
    embedUrl,
    ...(direct ? { directUrl: direct.directUrl } : {}),
    ...(direct?.staticDirect !== undefined ? { staticDirect: direct.staticDirect } : {}),
    ...(direct?.contentVersion ? { contentVersion: direct.contentVersion } : {}),
    ...(openAssertion ? { openAction: buildOpenActionUrl(origin, page.artifactId), openAssertion } : {}),
    ...(contentOrigin ? { contentOrigin } : {}),
    allowedOrigins,
    expiresAt,
    canManageShare: page.ownerUserId === userId,
  }
}

export async function issuePublicPageViewer(
  db: Database,
  shareToken: string,
  origin: string,
  nowMs = Date.now(),
  options?: {
    serviceKey?: string
    publicShareOrigin?: string
    skipLegacyTicket?: boolean
    pageHost?: { fetch(request: Request): Promise<Response> }
  },
) {
  const page = await queries.communityPage.getPageByPublicShareToken(db, shareToken)
  if (!page || !page.publicShareToken) return null
  const publicTokenHash = await queries.communityPage.publicShareTokenHash(page.publicShareToken)
  const expiresAt = new Date(nowMs + PAGE_VIEWER_TTL_MS).toISOString()
  let contentOrigin = pageContentOrigin(origin, page.artifactId, options?.publicShareOrigin)
  const direct = await mintDirectPageOpen(options?.pageHost, origin, options?.serviceKey, {
    artifactId: page.artifactId,
    subject: `public:${publicTokenHash}`,
    name: "Guest",
    role: "viewer",
  })
  if (direct) contentOrigin = direct.contentOrigin
  const openAssertion = !direct
    ? signPageOpenAssertion(options?.serviceKey, {
        artifactId: page.artifactId,
        subject: `public:${publicTokenHash}`,
        name: "Guest",
        role: "viewer",
        origin,
        nowMs,
      })
    : null
  let embedUrl = buildOpenActionUrl(origin, page.artifactId)
  if (!direct && (!options?.skipLegacyTicket || !openAssertion)) {
    const token = randomBytes(32).toString("base64url")
    const hash = pageTicketHash(token)!
    await queries.communityPage.createPageViewerTicket(db, {
      hash,
      kind: "public",
      publicTokenHash,
      pageId: page.id,
      origin,
      expiresAt,
      now: new Date(nowMs).toISOString(),
    })
    embedUrl = buildEmbedUrl(origin, page.artifactId, token)
  }
  const allowedOrigins = direct ? [origin, direct.contentOrigin] : [origin]
  return {
    title: page.title,
    type: page.type,
    artifactId: page.artifactId,
    embedUrl,
    ...(direct ? { directUrl: direct.directUrl } : {}),
    ...(direct?.staticDirect !== undefined ? { staticDirect: direct.staticDirect } : {}),
    ...(direct?.contentVersion ? { contentVersion: direct.contentVersion } : {}),
    ...(openAssertion ? { openAction: buildOpenActionUrl(origin, page.artifactId), openAssertion } : {}),
    ...(contentOrigin ? { contentOrigin } : {}),
    allowedOrigins,
    expiresAt,
  }
}

export async function syncPageHostPublicShare(
  env: Pick<Env, "ALOOK_PAGE_ORIGIN" | "ALOOK_PAGE_HOST" | "ALOOK_PAGE_SERVICE_KEY">,
  artifactId: string,
  tokenHash: string,
): Promise<void> {
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (!origin || !env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32) return
  try {
    const response = await fetchPageHost(env.ALOOK_PAGE_HOST, origin, `/alook/public-share/${encodeURIComponent(artifactId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tokenHash }),
      signal: AbortSignal.timeout(5_000),
    })
    await response.body?.cancel()
  } catch { /* best-effort; alook-page-host lazily backfills via /public-resolve on first miss */ }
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
  } catch { /* best-effort; 30s AccessCache + 30s DO refresh still revokes */ }
}
