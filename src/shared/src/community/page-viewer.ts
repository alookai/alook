import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { queries, type Database } from "../db/exports"
import { resolvePageCreatorBot, resolvePageDelegation } from "./doc-storage"
import { isStaticHtmlPageType } from "./page"

const PAGE_VIEWER_TTL_MS = 60_000

export interface PageHostBinding {
  fetch(request: Request): Promise<Response>
}

export interface PageHostEnv {
  ALOOK_PAGE_ORIGIN?: string
  ALOOK_PAGE_HOST?: PageHostBinding
  ALOOK_PAGE_SERVICE_KEY?: string
  NODE_ENV?: string
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname === "127.0.0.1"
    || hostname === "[::1]"
  )
}

export function pageHostOrigin(value: string | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    const loopback = isLoopbackHostname(url.hostname)
    if (
      url.username
      || url.password
      || url.hostname.includes("*")
      || url.pathname !== "/"
      || url.search
      || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    ) {
      return null
    }
    return url.origin
  } catch {
    return null
  }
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
  binding: PageHostBinding | undefined,
  origin: string,
  path: string,
  init: RequestInit,
  nodeEnv?: string,
): Promise<Response> {
  if (pageHostOrigin(origin) !== origin) throw new Error("Invalid Page host origin")
  const target = new URL(origin)
  const loopback = isLoopbackHostname(target.hostname)
  const url = `${origin}${path}`
  const isDev = (nodeEnv ?? process.env.NODE_ENV) === "development"
  if (!isDev || target.protocol !== "http:" || !loopback) {
    if (!binding) throw new Error("Page host service binding unavailable")
    return binding.fetch(new Request(url, init))
  }
  if (binding) {
    try {
      const response = await binding.fetch(new Request(url, init))
      if (response.ok || (response.status >= 400 && response.status < 500)) return response
      await response.body?.cancel()
    } catch {
      // Fall back to local dev HTTP endpoint.
    }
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

type DirectPageOpenResult =
  | {
      ok: true
      directUrl: string
      contentOrigin: string
      staticDirect: true
      contentVersion?: string
      isLive: boolean
      liveTicket?: string
    }
  | { ok: false; status: 404 | 503 }

async function mintDirectPageOpen(
  binding: PageHostBinding | undefined,
  origin: string,
  secret: string | undefined,
  input: { artifactId: string; subject: string; nodeEnv?: string },
): Promise<DirectPageOpenResult> {
  if (!secret || Buffer.byteLength(secret) < 32) return { ok: false, status: 503 }
  const isDev = (input.nodeEnv ?? process.env.NODE_ENV) === "development"
  if (!binding && !isDev) return { ok: false, status: 503 }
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
        body: JSON.stringify({ subject: input.subject }),
        signal: AbortSignal.timeout(4_000),
      },
      input.nodeEnv,
    )
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return { ok: false, status: response.status === 404 ? 404 : 503 }
    }
    const body = (await response.json()) as {
      directUrl?: unknown
      contentOrigin?: unknown
      contentVersion?: unknown
      isLive?: unknown
      liveTicket?: unknown
    }
    if (typeof body.directUrl !== "string" || typeof body.contentOrigin !== "string") {
      return { ok: false, status: 503 }
    }
    const parsedUrl = new URL(body.directUrl)
    const normalizedOrigin = pageHostOrigin(body.contentOrigin)
    if (!normalizedOrigin || parsedUrl.origin !== normalizedOrigin || parsedUrl.username || parsedUrl.password) {
      return { ok: false, status: 503 }
    }
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined)
    const liveTicket = str(body.liveTicket)
    return {
      ok: true,
      directUrl: parsedUrl.href,
      contentOrigin: normalizedOrigin,
      staticDirect: true,
      ...(str(body.contentVersion) ? { contentVersion: body.contentVersion as string } : {}),
      isLive: body.isLive === true,
      ...(liveTicket ? { liveTicket } : {}),
    }
  } catch {
    return { ok: false, status: 503 }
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
    pageHost?: PageHostBinding
    fallbackDb?: Database
    nodeEnv?: string
  },
) {
  const findPage = async (targetDb: Database) => {
    if (sourceMessageId) {
      const linked = await queries.communityPage.getReadablePage(targetDb, pageId, userId, sourceMessageId)
      return linked ? { page: linked, linked } : null
    }
    const { linked, owned } =
      typeof targetDb.batch === "function" && typeof queries.communityPage.getReadableAndOwnedPage === "function"
        ? await queries.communityPage.getReadableAndOwnedPage(targetDb, pageId, userId)
        : await Promise.all([
            queries.communityPage.getReadablePage(targetDb, pageId, userId),
            queries.communityPage.getOwnedPage(targetDb, pageId, userId),
          ]).then(([l, o]) => ({ linked: l, owned: o }))
    if (linked) return { page: linked, linked }
    return owned ? { page: owned, linked: null } : null
  }
  let activeDb = db
  let found = await findPage(db)
  if (!found && options?.fallbackDb && options.fallbackDb !== db) {
    activeDb = options.fallbackDb
    found = await findPage(activeDb)
  }
  if (!found) return null
  const { page, linked } = found
  const isInteractivePage = isStaticHtmlPageType(page.type)
  const [direct, { access, creatorBot }] = await Promise.all([
    mintDirectPageOpen(options?.pageHost, origin, options?.serviceKey, {
      artifactId: page.artifactId,
      subject: userId,
      nodeEnv: options?.nodeEnv,
    }),
    (async () => {
      const resolvedAccess = await resolvePageDelegation(activeDb, page, linked, { kind: "human", userId })
      const resolvedBot = isInteractivePage ? await resolvePageCreatorBot(activeDb, resolvedAccess, userId) : null
      return { access: resolvedAccess, creatorBot: resolvedBot }
    })(),
  ])
  if (!direct.ok) {
    return direct.status === 404 ? null : { unavailable: true as const }
  }
  const expiresAt = new Date(nowMs + PAGE_VIEWER_TTL_MS).toISOString()
  return {
    embedUrl: direct.directUrl,
    directUrl: direct.directUrl,
    staticDirect: true as const,
    ...(direct.contentVersion ? { contentVersion: direct.contentVersion } : {}),
    contentOrigin: direct.contentOrigin,
    allowedOrigins: [direct.contentOrigin],
    expiresAt,
    canManageShare: access.canManageShare,
    canWrite: isInteractivePage && access.canWrite,
    canSend: creatorBot !== null,
    botName: creatorBot?.name ?? null,
    isLive: direct.isLive,
    ...(direct.liveTicket ? { liveTicket: direct.liveTicket } : {}),
  }
}

export async function issuePublicPageViewer(
  db: Database,
  shareToken: string,
  origin: string,
  nowMs = Date.now(),
  options?: {
    serviceKey?: string
    pageHost?: PageHostBinding
    page?: Awaited<ReturnType<typeof queries.communityPage.getPageByPublicShareToken>>
    nodeEnv?: string
  },
) {
  const page = options?.page !== undefined
    ? options.page
    : await queries.communityPage.getPageByPublicShareToken(db, shareToken)
  if (!page || !page.publicShareToken || !isStaticHtmlPageType(page.type)) return null
  const publicTokenHash = await queries.communityPage.publicShareTokenHash(page.publicShareToken)
  const direct = await mintDirectPageOpen(options?.pageHost, origin, options?.serviceKey, {
    artifactId: page.artifactId,
    subject: `public:${publicTokenHash}`,
    nodeEnv: options?.nodeEnv,
  })
  if (!direct.ok) {
    return direct.status === 404 ? null : { unavailable: true as const }
  }
  const expiresAt = new Date(nowMs + PAGE_VIEWER_TTL_MS).toISOString()
  return {
    title: page.title,
    type: page.type,
    artifactId: page.artifactId,
    embedUrl: direct.directUrl,
    directUrl: direct.directUrl,
    staticDirect: true as const,
    ...(direct.contentVersion ? { contentVersion: direct.contentVersion } : {}),
    contentOrigin: direct.contentOrigin,
    allowedOrigins: [direct.contentOrigin],
    expiresAt,
    isLive: direct.isLive,
    ...(direct.liveTicket ? { liveTicket: direct.liveTicket } : {}),
  }
}

export async function syncPageHostPublicShare(
  env: PageHostEnv,
  artifactId: string,
  tokenHash: string,
): Promise<boolean> {
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (!origin || !env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32) {
    return true
  }
  try {
    const response = await fetchPageHost(
      env.ALOOK_PAGE_HOST,
      origin,
      `/alook/public-share/${encodeURIComponent(artifactId)}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ tokenHash }),
        signal: AbortSignal.timeout(5_000),
      },
      env.NODE_ENV,
    )
    await response.body?.cancel()
    return response.ok
  } catch {
    return false
  }
}

export async function invalidatePageHostAccess(
  env: PageHostEnv,
  artifactId: string,
  tokenHash?: string,
): Promise<boolean> {
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (!origin || !env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32) {
    return true
  }
  try {
    const response = await fetchPageHost(
      env.ALOOK_PAGE_HOST,
      origin,
      `/alook/invalidate/${encodeURIComponent(artifactId)}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}`,
          ...(tokenHash ? { "content-type": "application/json" } : {}),
        },
        ...(tokenHash ? { body: JSON.stringify({ tokenHash }) } : {}),
        signal: AbortSignal.timeout(5_000),
      },
      env.NODE_ENV,
    )
    await response.body?.cancel()
    return response.ok
  } catch {
    return false
  }
}

function signMemberLiveTicket(secret: string, artifactId: string, nowMs = Date.now()): string {
  const encoded = Buffer.from(
    JSON.stringify({ a: artifactId, s: "member", e: nowMs + 60_000 }),
    "utf8",
  ).toString("base64url")
  const sig = createHmac("sha256", secret).update(`live:${encoded}`).digest("base64url")
  return `${encoded}.${sig}`
}

function liveContentOriginForArtifact(pageOrigin: string, artifactId: string): string {
  const hostLabel = artifactId.replace("_", "-")
  const parsed = new URL(pageOrigin)
  if (isLoopbackHostname(parsed.hostname)) {
    return `${parsed.protocol}//${hostLabel}.localhost${parsed.port ? `:${parsed.port}` : ""}`
  }
  return `https://${hostLabel}.${parsed.host}`
}

export async function proxyPageLiveKv(
  env: PageHostEnv,
  artifactId: string,
  input: { method: "GET"; key?: string } | { method: "POST"; body: unknown },
): Promise<Response | null> {
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (!origin || !env.ALOOK_PAGE_SERVICE_KEY || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32) {
    return null
  }
  const isDev = (env.NODE_ENV ?? process.env.NODE_ENV) === "development"
  if (!env.ALOOK_PAGE_HOST && !isDev) return null
  const contentOrigin = liveContentOriginForArtifact(origin, artifactId)
  const path = input.method === "GET" && input.key !== undefined
    ? `/_alook/live/kv?k=${encodeURIComponent(input.key)}`
    : "/_alook/live/kv"
  const ticket = signMemberLiveTicket(env.ALOOK_PAGE_SERVICE_KEY, artifactId)
  const headers: Record<string, string> = {
    authorization: `Bearer ${ticket}`,
    origin: contentOrigin,
    ...(input.method === "POST" ? { "content-type": "application/json" } : {}),
  }
  try {
    return await fetchPageHost(
      env.ALOOK_PAGE_HOST,
      contentOrigin,
      path,
      {
        method: input.method,
        headers,
        ...(input.method === "POST" ? { body: JSON.stringify(input.body) } : {}),
        signal: AbortSignal.timeout(5_000),
      },
      env.NODE_ENV,
    )
  } catch {
    return null
  }
}
