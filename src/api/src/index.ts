import { Buffer } from "node:buffer"
import {
  BUSINESS_SCHEMA_VERSION,
  WS_UPGRADE_AUTH_HEADER,
  WS_USER_ID_RE,
  signWsUpgradeAuth,
} from "@alook/shared"
import { sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import {
  ALOOK_PUBLIC_FAVICON_ICO_BASE64,
  ALOOK_PUBLIC_LOGO_SVG,
} from "@alook/shared/public-share-constants"
import { PAGE_ASSET_PATH_PATTERN } from "@alook/shared/skill-markdown"
import {
  resolveWorkerSecrets,
  SecretResolutionError,
  type WorkerSecretSpec,
} from "@alook/shared/worker-secrets"
import { app } from "./app"
import {
  isServerTimingEnabled,
  runWithServerTiming,
  shouldInstrumentServerTiming,
} from "./middleware/server-timing"
import { maintainAccounts } from "./services/account-maintenance/maintain"
import { recordAnalyticsEvent } from "./services/analytics"
import {
  handleHtmlPreviewHost,
  resolveHtmlPreviewRequestUrl,
  stripTrailingDots,
} from "./services/html-preview-token"
import { checkRateLimit } from "./services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "./services/request-security"
import { isCookieHumanSameOrigin, resolveSignedSessionTokenFromCookie } from "./services/session-auth"
import type { ApiEnv } from "./types"

const PUBLIC_SHARE_HOSTS = new Set(["alook.page", "alook.page.localhost"])
const PUBLIC_SHARE_FAVICON_ICO = new Uint8Array(
  Buffer.from(ALOOK_PUBLIC_FAVICON_ICO_BASE64, "base64"),
)
const PUBLIC_SHARE_ROOT_TOKEN_PATH = new RegExp(
  `^\\/([A-Za-z0-9_-]{43})(?:\\/assets\\/(${PAGE_ASSET_PATH_PATTERN}))?$`,
)
const PUBLIC_SHARE_PREFIX_TOKEN_PATH = new RegExp(
  `^\\/p\\/([A-Za-z0-9_-]{43})(?:\\/assets\\/${PAGE_ASSET_PATH_PATTERN})?$`,
)
const PUBLIC_SHARE_API_PREFIX = "/api/public/pages/"
const MAIN_SITE_ORIGIN = "https://alook.ai/"
const WS_TOKEN_PATH = "/api/ws/token"
const WS_USER_PATH = "/api/ws/user"
const DAEMON_LATEST_VERSION_PATH = "/api/daemon/latest-version"
const API_SECRET_SPECS: readonly WorkerSecretSpec<ApiEnv>[] = [
  { key: "MEDIA_SIGNING_SECRET", storeKey: "MEDIA_SIGNING_SECRET_STORE" },
  { key: "BETTER_AUTH_SECRET", storeKey: "BETTER_AUTH_SECRET_STORE" },
  { key: "ENCRYPTION_KEY", storeKey: "ENCRYPTION_KEY_STORE" },
]

function normalizeHostname(hostname: string): string {
  return stripTrailingDots(hostname)
}

function isLocalHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname)
  return normalized === "localhost" || normalized.endsWith(".localhost") || normalized.startsWith("127.")
}

function isPublicShareHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname)
  return PUBLIC_SHARE_HOSTS.has(normalized) || normalized.endsWith(".alook.page")
}

async function handlePublicShareHost(
  request: Request,
  url: URL,
  env: ApiEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.headers.get("x-forwarded-proto") === "http" && !isLocalHostname(url.hostname)) {
    const httpsUrl = new URL(url.toString())
    httpsUrl.protocol = "https:"
    return new Response(null, { status: 301, headers: { Location: httpsUrl.toString() } })
  }

  const { pathname } = url
  const isReadMethod = request.method === "GET" || request.method === "HEAD"

  if (pathname === "/robots.txt" && isReadMethod) {
    return new Response(request.method === "HEAD" ? null : "User-agent: *\nDisallow: /\n", {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
      },
    })
  }
  if (pathname === "/alook.svg" && isReadMethod) {
    return new Response(request.method === "HEAD" ? null : ALOOK_PUBLIC_LOGO_SVG, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
      },
    })
  }
  if (pathname === "/favicon.ico" && isReadMethod) {
    return new Response(request.method === "HEAD" ? null : PUBLIC_SHARE_FAVICON_ICO, {
      status: 200,
      headers: {
        "Content-Type": "image/x-icon",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    })
  }
  if (pathname.startsWith(PUBLIC_SHARE_API_PREFIX)) {
    return await fetchApp(request, url, env, ctx)
  }
  if (pathname.startsWith("/api/")) {
    return Response.json(
      { error: "Not found" },
      {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      },
    )
  }

  const rootMatch = PUBLIC_SHARE_ROOT_TOKEN_PATH.exec(pathname)
  if (rootMatch) {
    const rewrittenUrl = new URL(url.toString())
    rewrittenUrl.pathname = rootMatch[2] ? `/p/${rootMatch[1]}/assets/${rootMatch[2]}` : `/p/${rootMatch[1]}`
    return await app.fetch(new Request(rewrittenUrl.toString(), request), env, ctx)
  }
  if (PUBLIC_SHARE_PREFIX_TOKEN_PATH.test(pathname)) {
    return await app.fetch(request, env, ctx)
  }

  return new Response(null, {
    status: 302,
    headers: { Location: MAIN_SITE_ORIGIN },
  })
}

function isUpstreamDisconnectError(err: unknown): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur !== undefined && cur !== null; depth += 1) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break
      seen.add(cur)
    }
    const message = cur instanceof Error ? cur.message : typeof cur === "string" ? cur : null
    if (message && /network connection lost/i.test(message)) return true
    cur = typeof cur === "object" && "cause" in cur ? (cur as { cause?: unknown }).cause : undefined
  }
  return false
}

function isClientAbortError(err: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false
  if (signal.reason !== undefined && err === signal.reason) return true
  if (isUpstreamDisconnectError(err)) return true
  const seen = new Set<unknown>()
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur !== undefined && cur !== null; depth += 1) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break
      seen.add(cur)
      if ("name" in cur && (cur as { name?: unknown }).name === "AbortError") return true
      cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined
    } else {
      break
    }
  }
  return false
}

function clientClosedResponse(): Response {
  return new Response(null, {
    status: 499,
    headers: { "Cache-Control": "no-store" },
  })
}

function isLegacyDaemonPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/{2,}/g, "/")
  if (normalized === "/api/ws/daemon" || normalized.startsWith("/api/ws/daemon/")) {
    return true
  }
  if (normalized === "/api/daemon" || normalized.startsWith("/api/daemon/")) {
    return (
      normalized !== DAEMON_LATEST_VERSION_PATH
      && normalized !== `${DAEMON_LATEST_VERSION_PATH}/`
    )
  }
  return false
}

function isWsUpgradePath(pathname: string): boolean {
  return (
    (pathname === "/api/ws" || pathname.startsWith("/api/ws/"))
    && pathname !== WS_TOKEN_PATH
  )
}

async function fetchApp(
  request: Request,
  url: URL,
  env: ApiEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  if (shouldInstrumentServerTiming(request, url) && isServerTimingEnabled(env)) {
    return await runWithServerTiming(env, (instrumentedEnv) =>
      app.fetch(request, instrumentedEnv, ctx),
    )
  }
  return await app.fetch(request, env, ctx)
}

const worker: ExportedHandler<ApiEnv> = {
  async fetch(request, env, ctx) {
    const signal = request.signal
    const sanitized = new Request(request, signal ? { signal } : undefined)
    sanitized.headers.delete("X-Alook-Internal")
    sanitized.headers.delete("X-Alook-Client-Ip-Key")
    sanitized.headers.delete(WS_UPGRADE_AUTH_HEADER)

    const url = new URL(sanitized.url)
    const previewUrl = resolveHtmlPreviewRequestUrl(sanitized, url)
    const isPublicShare = isPublicShareHost(url.hostname)
    const isPureLiveness =
      sanitized.method === "GET"
      && !previewUrl
      && !isPublicShare
      && (url.pathname === "/api/health" || url.pathname === "/api/health/")

    if (isPureLiveness) {
      return await fetchApp(sanitized, url, env, ctx)
    }

    if (!previewUrl && !isPublicShare && isLegacyDaemonPath(url.pathname)) {
      return Response.json(
        { error: "not found" },
        {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        },
      )
    }

    let resolvedEnv: ApiEnv
    const secretStartedAt = Date.now()
    try {
      resolvedEnv = await resolveWorkerSecrets(env, API_SECRET_SPECS)
    } catch (err) {
      if (err instanceof SecretResolutionError) {
        console.error(JSON.stringify({
          level: "error",
          msg: "api_secret_resolution_failed",
          service: "alook-api",
          binding: err.binding,
          reason: err.reason,
        }))
        recordAnalyticsEvent(env, {
          kind: "operation",
          name: "worker.secret_resolve",
          surface: "api",
          target: sanitizeAnalyticsSlug(err.binding, "unknown_secret"),
          outcome: "error",
          errorCode: err.reason,
          durationMs: Math.max(0, Date.now() - secretStartedAt),
        })
        return Response.json(
          { error: "service temporarily unavailable" },
          {
            status: 503,
            headers: { "Cache-Control": "no-store" },
          },
        )
      }
      throw err
    }

    if (previewUrl) {
      return await handleHtmlPreviewHost(sanitized, previewUrl, resolvedEnv)
    }
    if (isPublicShare) {
      return await handlePublicShareHost(sanitized, url, resolvedEnv, ctx)
    }

    const isWsUpgrade = sanitized.headers.get("Upgrade")?.toLowerCase() === "websocket"
    if (isWsUpgrade && isWsUpgradePath(url.pathname)) {
      if (signal?.aborted) {
        return clientClosedResponse()
      }
      if (resolvedEnv.WS_DO_WORKER) {
        const ipKey = (await resolveRateLimitIpKey(sanitized, isProductionMode(resolvedEnv))).slice(0, 32)
        const limit = await checkRateLimit(resolvedEnv, "ws:upgradeIp", ipKey)
        if (!limit.allowed) {
          return new Response("Too many requests", {
            status: 429,
            headers: {
              "Retry-After": String(limit.retryAfterSec),
              "Cache-Control": "no-store",
            },
          })
        }
        sanitized.headers.set("X-Alook-Client-Ip-Key", ipKey)
        const targetUserId = url.searchParams.get("userId")
        const contractParam = url.searchParams.get("communityContract")
        if (
          sanitized.method === "GET"
          && url.pathname === WS_USER_PATH
          && !sanitized.headers.has("Authorization")
          && targetUserId
          && WS_USER_ID_RE.test(targetUserId)
          && contractParam === String(BUSINESS_SCHEMA_VERSION)
          && sanitized.headers.get("Sec-Fetch-Site") !== "cross-site"
          && isCookieHumanSameOrigin(sanitized)
          && resolvedEnv.BETTER_AUTH_SECRET
          && resolvedEnv.ALOOK_INTERNAL_TOKEN
        ) {
          const sessionToken = await resolveSignedSessionTokenFromCookie(sanitized, resolvedEnv.BETTER_AUTH_SECRET)
          const upgradeAuth = sessionToken
            ? await signWsUpgradeAuth(targetUserId, contractParam, sessionToken, resolvedEnv.ALOOK_INTERNAL_TOKEN)
            : null
          if (upgradeAuth) sanitized.headers.set(WS_UPGRADE_AUTH_HEADER, upgradeAuth)
        }
      }
      try {
        return await resolvedEnv.WS_DO_WORKER.fetch(sanitized)
      } catch (err) {
        if (isClientAbortError(err, signal)) {
          return clientClosedResponse()
        }
        if (!isUpstreamDisconnectError(err)) throw err
        console.warn({
          level: "warn",
          msg: "ws_proxy_upstream_disconnect",
          service: "alook-api",
          pathname: url.pathname,
          error: err instanceof Error ? err.message : String(err),
          ts: new Date().toISOString(),
        })
        return new Response("Bad Gateway", {
          status: 502,
          headers: { "Cache-Control": "no-store" },
        })
      }
    }

    return await fetchApp(sanitized, url, resolvedEnv, ctx)
  },
  async scheduled(_event, env, ctx) {
    await maintainAccounts(env, ctx)
  },
}

export default worker
