import { recordWorkerAnalyticsEvent, sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import { MEDIA_EDGE_PATH_PREFIX, WS_UPGRADE_AUTH_HEADER } from "@alook/shared/constants/community"
import {
  resolveWorkerSecrets,
  SecretResolutionError,
  type SecretsStoreBinding,
} from "@alook/shared/worker-secrets"
import webPkg from "../../package.json"
import { AGENT_RUNTIME_PAGES } from "./agents"
import {
  BADGE_CACHE_PATH_PREFIX,
  BADGE_PATH_PREFIX,
  handleBadgeEdgeRequest,
} from "./badge-edge"
import { requestBlogDiscoveryManifest, type BlogDiscoveryRpc } from "./blog-worker-client"
import { COMPARE_PAGES } from "./compare"
import { isCommunityApplicationPath } from "./community/navigation/application-route"
import { BASE_LOCALE, resolveRequestLocale } from "./i18n/locale"
import {
  isLocalizedWave1Path,
  localizePublicPath,
  stripLocalePrefix,
} from "./i18n/public-routes"
import { handleMediaEdgeRequest } from "./media-edge"
import { buildRootLlmsTxt, LLMS_TXT_SITE_URL } from "./root-llms"
import { buildRootSitemap, serializeRootSitemap } from "./root-sitemap"
import { stepGuides } from "./step-guides"
import { useCases } from "./usecases"

export interface WebWorkerEnv {
  ANALYTICS?: AnalyticsEngineDataset
  ASSETS?: Fetcher
  BLOG_WORKER?: Fetcher
  COMMUNITY_MEDIA?: R2Bucket
  MEDIA_SIGNING_SECRET?: string
  MEDIA_SIGNING_SECRET_STORE?: SecretsStoreBinding
  BLOG_DISCOVERY_REQUIRED?: string
  DEV_API_URL?: string
  DEV_WS_DO_URL?: string
  ALOOK_SELF_HOSTED?: string
  NODE_ENV?: string
  ENVIRONMENT?: string
  CF_VERSION_METADATA?: WorkerVersionMetadata
}

const WEB_ANALYTICS_DEFAULTS = {
  clientType: "web",
  platform: "server",
  appVersion: webPkg.version,
} as const
const PRIVATE_DOCUMENT_CACHE_CONTROL = "private, no-cache, no-store, max-age=0, must-revalidate"
const PUBLIC_DISCOVERY_CACHE_CONTROL = "public, max-age=3600"
const LOCALE_VARY_HEADER = "Accept-Language, Cookie"
const BASE_SECURITY_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Content-Security-Policy": "frame-ancestors 'self'",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "Permissions-Policy": "camera=(), geolocation=(), payment=(), usb=()",
}
export const AUTH_LOCALIZED_EXACT_ROUTES = new Set([
  "/sign-in",
  "/sign-in/mobile",
])
const STATIC_ROOT_MD_ROUTES = [
  "/index.md",
  "/solutions.md",
  "/multiplayer-ai.md",
  "/chatgpt-group-chat.md",
  "/claude-group-chat.md",
  "/discord-alternative.md",
  "/ai-team-chat.md",
  "/slack-alternative.md",
  "/pricing.md",
  "/security.md",
  "/agents.md",
] as const
const BLOG_POST_PATH_RE = /^\/blog\/[a-z0-9-]+$/
const INVITE_TOKEN_PATH_PATTERN = /^\/c\/invite\/[A-Za-z0-9_-]{6,64}\/?$/
const PUBLIC_DASHBOARD_PATH_PATTERN = /^\/d\/[A-Za-z0-9_-]{43}\/?$/
const BLOG_WORKER_PREFIXES = ["/blog", "/og/blog", "/guides", "/tutorials", "/usecases"] as const
const DEV_API_SUBPATH_PREFIXES = ["/p/", "/auth/native/", "/c/preview/", "/_att/"] as const

let cachedEnglishOnlyPublicPaths: ReadonlySet<string> | null = null

function getKnownEnglishOnlyPublicPaths(): ReadonlySet<string> {
  if (cachedEnglishOnlyPublicPaths) return cachedEnglishOnlyPublicPaths
  const paths = new Set<string>([
    "/blog",
    "/tutorials",
    ...stepGuides.map((guide) => `/tutorials/${guide.slug}`),
    "/usecases",
    ...useCases.map((useCase) => `/usecases/${useCase.slug}`),
    ...STATIC_ROOT_MD_ROUTES,
    ...AGENT_RUNTIME_PAGES.map((agent) => `/agents/${agent.slug}.md`),
    ...COMPARE_PAGES.map((page) => `/compare/${page.slug}.md`),
  ])
  for (const entry of buildRootSitemap(null)) {
    const pathname = new URL(entry.url).pathname
    const stripped = stripLocalePrefix(pathname)
    if (stripped.matchedSegment === null && !isLocalizedWave1Path(stripped.basePath)) {
      paths.add(stripped.basePath)
    }
  }
  cachedEnglishOnlyPublicPaths = paths
  return paths
}

function isKnownEnglishOnlyPublicPath(basePath: string): boolean {
  return getKnownEnglishOnlyPublicPaths().has(basePath) || BLOG_POST_PATH_RE.test(basePath)
}

function isKnownStaticPublicPath(normalizedPath: string): boolean {
  const withoutRsc = normalizedPath.endsWith(".txt")
    ? normalizedPath.slice(0, -4) || "/"
    : normalizedPath
  const stripped = stripLocalePrefix(withoutRsc)
  if (stripped.matchedSegment) {
    return (
      !stripped.isExplicitEnPrefix
      && isLocalizedWave1Path(stripped.basePath)
      && withoutRsc === localizePublicPath(stripped.basePath, stripped.locale)
    )
  }
  return isLocalizedWave1Path(withoutRsc) || isKnownEnglishOnlyPublicPath(withoutRsc)
}

function resolveLocalePrefixRedirect(url: URL): Response | null {
  const stripped = stripLocalePrefix(url.pathname)
  if (!stripped.matchedSegment) return null
  const redirectTo = (targetPathname: string) => new Response(null, {
    status: 301,
    headers: {
      ...BASE_SECURITY_HEADERS,
      Location: `${url.origin}${targetPathname}${url.search}`,
      "Cache-Control": PUBLIC_DISCOVERY_CACHE_CONTROL,
    },
  })

  if (stripped.isExplicitEnPrefix) {
    if (
      isLocalizedWave1Path(stripped.basePath)
      || isKnownEnglishOnlyPublicPath(stripped.basePath)
    ) {
      return redirectTo(stripped.basePath)
    }
    return null
  }

  if (isLocalizedWave1Path(stripped.basePath)) {
    const canonical = localizePublicPath(stripped.basePath, stripped.locale)
    return url.pathname !== canonical ? redirectTo(canonical) : null
  }

  if (isKnownEnglishOnlyPublicPath(stripped.basePath)) {
    return redirectTo(stripped.basePath)
  }

  return null
}

const WS_PROXY_PATHS = new Set(["/api/ws/user", "/api/ws/community-daemon"])
const STAGING_HOSTNAME = "staging.alook.ai"
const NOINDEX_ROBOTS_TAG = "noindex, nofollow"
const NULL_BODY_STATUSES = new Set([204, 205, 304])

function isStagingRequest(hostname: string, env: WebWorkerEnv): boolean {
  return env.ENVIRONMENT?.trim().toLowerCase() === "staging" || hostname === STAGING_HOSTNAME
}

function applyStagingNoIndexHeader(response: Response): Response {
  if (response.status === 101 || response.headers.get("X-Robots-Tag") === NOINDEX_ROBOTS_TAG) {
    return response
  }
  const headers = new Headers(response.headers)
  headers.set("X-Robots-Tag", NOINDEX_ROBOTS_TAG)
  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname.startsWith("127.")
}

function isWsProxyPath(pathname: string): boolean {
  return WS_PROXY_PATHS.has(pathname)
}

function resolveForwardedProto(headers: Headers, fallbackUrl: URL): string {
  const incoming = headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase()
  return incoming === "http" || incoming === "https"
    ? incoming
    : fallbackUrl.protocol.replace(/:$/, "")
}

function resolveForwardedHost(headers: Headers, fallbackUrl: URL): string {
  const incoming = headers.get("x-forwarded-host")?.split(",")[0]?.trim()
  if (incoming && !/[/?#@\s]/.test(incoming)) {
    try {
      const parsed = new URL(`http://${incoming}`)
      if (parsed.hostname && parsed.pathname === "/") return parsed.host
    } catch {
      // Fall back to request URL host when header is malformed.
    }
  }
  return fallbackUrl.host
}

function isBlogWorkerPath(pathname: string): boolean {
  return BLOG_WORKER_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

function isDevApiProxyPath(pathname: string): boolean {
  return (
    pathname === "/api"
    || pathname.startsWith("/api/")
    || DEV_API_SUBPATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  )
}

async function proxyToDevApi(request: Request, url: URL, devApiUrl: string): Promise<Response> {
  const target = new URL(`${url.pathname}${url.search}`, devApiUrl)
  const headers = new Headers(request.headers)
  headers.set("X-Forwarded-Host", resolveForwardedHost(request.headers, url))
  headers.set("X-Forwarded-Proto", resolveForwardedProto(request.headers, url))
  const forwarded = new Request(new Request(target.toString(), request), {
    headers,
    redirect: "manual",
  })
  return await fetch(forwarded)
}

function buildAssetSubrequest(request: Request, pathname: string): Request {
  const assetUrl = new URL(request.url)
  assetUrl.pathname = pathname
  assetUrl.search = ""
  const headers = new Headers()
  const acceptEncoding = request.headers.get("Accept-Encoding")
  if (acceptEncoding) headers.set("Accept-Encoding", acceptEncoding)
  return new Request(assetUrl.toString(), { method: request.method, headers })
}

async function fetchHtmlAsset(
  request: Request,
  assets: Fetcher,
  pathname: string,
  status: number,
  extraHeaders: Record<string, string>,
): Promise<Response | null> {
  const response = await assets.fetch(buildAssetSubrequest(request, pathname))
  if (!response.ok) {
    void response.body?.cancel?.().catch(() => undefined)
    return null
  }
  const headers = new Headers({
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    ...extraHeaders,
  })
  const body = request.method === "HEAD" ? null : response.body
  if (request.method === "HEAD") {
    void response.body?.cancel?.().catch(() => undefined)
  }
  return new Response(body, { status, headers })
}

async function fetchLocalizedHtmlAsset(
  request: Request,
  assets: Fetcher,
  basePath: string,
  status: number,
  extraHeaders: Record<string, string>,
): Promise<Response | null> {
  const { locale } = resolveRequestLocale(request.headers)
  const headers = {
    Vary: LOCALE_VARY_HEADER,
    ...extraHeaders,
  }
  if (locale !== BASE_LOCALE) {
    const localized = await fetchHtmlAsset(
      request,
      assets,
      `/_locales/${locale}${basePath}`,
      status,
      headers,
    )
    if (localized) return localized
  }
  return await fetchHtmlAsset(request, assets, basePath, status, headers)
}

function isLocalizedAuthRscPath(pathname: string): boolean {
  return (
    pathname === "/sign-in.txt"
    || (pathname.startsWith("/sign-in/") && pathname.endsWith(".txt"))
  )
}

function isLocalizedAuthHtmlPath(normalizedPath: string): boolean {
  return AUTH_LOCALIZED_EXACT_ROUTES.has(normalizedPath)
}

function buildLocalizedAuthHeaders(
  normalizedPath: string,
  isRscPayload: boolean,
  upstreamContentType: string | null,
): Headers {
  const headers = new Headers(BASE_SECURITY_HEADERS)
  headers.set(
    "Content-Type",
    isRscPayload
      ? upstreamContentType || "text/x-component; charset=utf-8"
      : "text/html; charset=utf-8",
  )
  headers.set("Vary", LOCALE_VARY_HEADER)
  headers.set("Cache-Control", PRIVATE_DOCUMENT_CACHE_CONTROL)
  headers.set("X-Robots-Tag", "noindex, nofollow")
  if (
    normalizedPath === "/sign-in/mobile"
    || normalizedPath.startsWith("/sign-in/mobile/")
    || normalizedPath === "/sign-in/mobile.txt"
  ) {
    headers.set("Referrer-Policy", "no-referrer")
  }
  return headers
}

async function serveLocalizedAuthAsset(
  request: Request,
  assets: Fetcher,
  normalizedPath: string,
  isRscPayload: boolean,
): Promise<Response | null> {
  const { locale } = resolveRequestLocale(request.headers)
  const candidates: string[] = []
  if (locale !== BASE_LOCALE) {
    candidates.push(`/_locales/${locale}${normalizedPath}`)
  }
  candidates.push(normalizedPath)

  for (const candidate of candidates) {
    const response = await assets.fetch(buildAssetSubrequest(request, candidate))
    if (!response.ok) {
      void response.body?.cancel?.().catch(() => undefined)
      continue
    }
    const headers = buildLocalizedAuthHeaders(
      normalizedPath,
      isRscPayload,
      response.headers.get("Content-Type"),
    )
    const body = request.method === "HEAD" ? null : response.body
    if (request.method === "HEAD") {
      void response.body?.cancel?.().catch(() => undefined)
    }
    return new Response(body, { status: 200, headers })
  }
  return null
}

async function serveNotFound(request: Request, assets: Fetcher | undefined): Promise<Response> {
  const notFoundHeaders = {
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex",
  }
  if (assets) {
    const html = await fetchHtmlAsset(request, assets, "/404", 404, notFoundHeaders)
    if (html) return html
  }
  return new Response(request.method === "HEAD" ? null : "Not Found\n", {
    status: 404,
    headers: {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      ...notFoundHeaders,
    },
  })
}

async function serveDiscoverySurface(
  request: Request,
  env: WebWorkerEnv,
  surface: "sitemap.xml" | "llms.txt",
): Promise<Response> {
  try {
    const manifest = await requestBlogDiscoveryManifest({
      worker: env.BLOG_WORKER as unknown as BlogDiscoveryRpc | undefined,
      required: String(env.BLOG_DISCOVERY_REQUIRED) !== "false",
    })
    const body = surface === "sitemap.xml"
      ? serializeRootSitemap(buildRootSitemap(manifest))
      : buildRootLlmsTxt(manifest, LLMS_TXT_SITE_URL)
    return new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": surface === "sitemap.xml"
          ? "application/xml; charset=utf-8"
          : "text/markdown; charset=utf-8",
        "Cache-Control": PUBLIC_DISCOVERY_CACHE_CONTROL,
      },
    })
  } catch (error) {
    console.error(JSON.stringify({
      message: "blog discovery unavailable",
      surface,
      error: error instanceof Error ? error.message : String(error),
    }))
    return new Response(
      request.method === "HEAD" ? null : "Blog discovery is temporarily unavailable.\n",
      {
        status: 503,
        headers: {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      },
    )
  }
}

export function createWebWorkerHandler(): ExportedHandler<WebWorkerEnv> {
  const baseHandler: Required<Pick<ExportedHandler<WebWorkerEnv>, "fetch">> = {
    async fetch(request, env, ctx) {
      const headers = new Headers(request.headers)
      headers.delete("X-Alook-Internal")
      headers.delete("X-Alook-Client-Ip-Key")
      headers.delete(WS_UPGRADE_AUTH_HEADER)
      const sanitized = new Request(request, { headers })
      const url = new URL(sanitized.url)
      const hostname = url.hostname.toLowerCase()
      const selfHosted = env.ALOOK_SELF_HOSTED === "1"

      if (
        sanitized.headers.get("x-forwarded-proto") === "http" &&
        !isLocalHostname(hostname) &&
        !selfHosted
      ) {
        const httpsUrl = new URL(sanitized.url)
        httpsUrl.protocol = "https:"
        return new Response(null, {
          status: 301,
          headers: {
            Location: httpsUrl.toString(),
            "Cache-Control": PUBLIC_DISCOVERY_CACHE_CONTROL,
          },
        })
      }

      if (url.pathname === "/_locales" || url.pathname.startsWith("/_locales/")) {
        return await serveNotFound(sanitized, env.ASSETS)
      }

      if (url.pathname === "/__media-edge-cache" || url.pathname.startsWith("/__media-edge-cache/")) {
        return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
      }

      if (url.pathname.startsWith(MEDIA_EDGE_PATH_PREFIX)) {
        const secretStartedAt = Date.now()
        let mediaEnv: WebWorkerEnv
        try {
          mediaEnv = await resolveWorkerSecrets(env, [
            { key: "MEDIA_SIGNING_SECRET", storeKey: "MEDIA_SIGNING_SECRET_STORE" },
          ])
        } catch (error) {
          if (error instanceof SecretResolutionError) {
            recordWorkerAnalyticsEvent(
              env.ANALYTICS,
              {
                kind: "operation",
                name: "worker.secret_resolve",
                surface: "web_media_edge",
                target: sanitizeAnalyticsSlug(error.binding, "unknown_secret"),
                outcome: "error",
                errorCode: error.reason,
                durationMs: Math.max(0, Date.now() - secretStartedAt),
              },
              WEB_ANALYTICS_DEFAULTS,
            )
            console.error(JSON.stringify({
              message: "worker secret unavailable",
              binding: error.binding,
              reason: error.reason,
            }))
            return new Response(
              sanitized.method.toUpperCase() === "HEAD" ? null : "Service Unavailable\n",
              {
                status: 503,
                headers: {
                  ...BASE_SECURITY_HEADERS,
                  "Content-Type": "text/plain; charset=utf-8",
                  "Cache-Control": "no-store",
                },
              },
            )
          }
          throw error
        }
        return await handleMediaEdgeRequest(sanitized, mediaEnv, ctx)
      }

      if (
        url.pathname === BADGE_CACHE_PATH_PREFIX
        || url.pathname.startsWith(`${BADGE_CACHE_PATH_PREFIX}/`)
      ) {
        return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
      }

      if (url.pathname === BADGE_PATH_PREFIX || url.pathname.startsWith(`${BADGE_PATH_PREFIX}/`)) {
        return await handleBadgeEdgeRequest(sanitized, ctx)
      }

      if (isBlogWorkerPath(url.pathname) && env.BLOG_WORKER) {
        return await env.BLOG_WORKER.fetch(sanitized)
      }

      if (
        (selfHosted || isLocalHostname(hostname)) &&
        env.DEV_WS_DO_URL &&
        sanitized.method.toUpperCase() === "GET" &&
        sanitized.headers.get("upgrade")?.toLowerCase() === "websocket" &&
        isWsProxyPath(url.pathname)
      ) {
        return await proxyToDevApi(sanitized, url, env.DEV_WS_DO_URL)
      }

      if ((selfHosted || isLocalHostname(hostname)) && env.DEV_API_URL && isDevApiProxyPath(url.pathname)) {
        return await proxyToDevApi(sanitized, url, env.DEV_API_URL)
      }

      const method = sanitized.method.toUpperCase()
      if (method !== "GET" && method !== "HEAD") {
        return new Response(null, {
          status: 405,
          headers: {
            ...BASE_SECURITY_HEADERS,
            Allow: "GET, HEAD",
            "Cache-Control": "no-store",
          },
        })
      }

      if (url.pathname === "/sitemap.xml") {
        return await serveDiscoverySurface(sanitized, env, "sitemap.xml")
      }
      if (url.pathname === "/llms.txt") {
        return await serveDiscoverySurface(sanitized, env, "llms.txt")
      }

      if ((url.pathname === "/c/demo" || url.pathname === "/c/demo/") && env.ASSETS) {
        const demo = await fetchHtmlAsset(sanitized, env.ASSETS, "/demo", 200, {
          "Cache-Control": PRIVATE_DOCUMENT_CACHE_CONTROL,
          "X-Robots-Tag": "noindex, nofollow",
        })
        if (demo) return demo
      }

      if (INVITE_TOKEN_PATH_PATTERN.test(url.pathname) && env.ASSETS) {
        const inviteShell = await fetchLocalizedHtmlAsset(
          sanitized,
          env.ASSETS,
          "/c/invite-shell",
          200,
          {
            "Cache-Control": PRIVATE_DOCUMENT_CACHE_CONTROL,
            "Referrer-Policy": "no-referrer",
            "X-Robots-Tag": "noindex, nofollow",
          },
        )
        if (inviteShell) return inviteShell
      }

      if (PUBLIC_DASHBOARD_PATH_PATTERN.test(url.pathname) && env.ASSETS) {
        const dashboardShell = await fetchHtmlAsset(sanitized, env.ASSETS, "/d", 200, {
          "Cache-Control": PRIVATE_DOCUMENT_CACHE_CONTROL,
          "Referrer-Policy": "no-referrer",
          "X-Robots-Tag": "noindex, nofollow",
        })
        if (dashboardShell) return dashboardShell
      }

      const normalizedPath = url.pathname.length > 1
        ? url.pathname.replace(/\/+$/, "")
        : url.pathname

      if (env.ASSETS && isLocalizedAuthRscPath(normalizedPath)) {
        const rsc = await serveLocalizedAuthAsset(sanitized, env.ASSETS, normalizedPath, true)
        if (rsc) return rsc
      }

      if (env.ASSETS && isLocalizedAuthHtmlPath(normalizedPath)) {
        const html = await serveLocalizedAuthAsset(sanitized, env.ASSETS, normalizedPath, false)
        if (html) return html
      }

      if (
        (normalizedPath === "/c" || normalizedPath.startsWith("/c/")) &&
        isCommunityApplicationPath(normalizedPath) &&
        env.ASSETS
      ) {
        const shell = await fetchLocalizedHtmlAsset(sanitized, env.ASSETS, "/c", 200, {
          "Cache-Control": PRIVATE_DOCUMENT_CACHE_CONTROL,
          "X-Robots-Tag": "noindex, nofollow",
        })
        if (shell) return shell
      }

      const localeRedirect = resolveLocalePrefixRedirect(url)
      if (localeRedirect) return localeRedirect

      const isStaging = isStagingRequest(hostname, env)
      const allowStagingStaticFallback =
        isStaging
        && normalizedPath !== "/c"
        && !normalizedPath.startsWith("/c/")
        && normalizedPath !== "/d"
        && !normalizedPath.startsWith("/d/")
      if (env.ASSETS && (isKnownStaticPublicPath(normalizedPath) || allowStagingStaticFallback)) {
        const assetResponse = await env.ASSETS.fetch(sanitized)
        if (assetResponse.ok || assetResponse.status === 304) {
          if (method === "HEAD" && assetResponse.body) {
            void assetResponse.body.cancel().catch(() => undefined)
            return new Response(null, {
              status: assetResponse.status,
              statusText: assetResponse.statusText,
              headers: assetResponse.headers,
            })
          }
          return assetResponse
        }
        void assetResponse.body?.cancel?.().catch(() => undefined)
      }

      return await serveNotFound(sanitized, env.ASSETS)
    },
  }
  return {
    async fetch(request, env, ctx) {
      const response = await baseHandler.fetch(request, env, ctx)
      const hostname = new URL(request.url).hostname.toLowerCase()
      return isStagingRequest(hostname, env) ? applyStagingNoIndexHeader(response) : response
    },
  }
}
