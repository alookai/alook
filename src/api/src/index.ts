import { Buffer } from "node:buffer"
import {
  WS_CONTRACT_PARAM_RE,
  WS_UPGRADE_AUTH_PROOF_HEADER,
  WS_UPGRADE_SESSION_HEADER,
  WS_USER_ID_RE,
  signWsUpgradeAuthProof,
} from "@alook/shared"
import {
  ALOOK_PUBLIC_FAVICON_ICO_BASE64,
  ALOOK_PUBLIC_LOGO_SVG,
} from "@alook/shared/public-share-constants"
import { app } from "./app"
import {
  isServerTimingEnabled,
  runWithServerTiming,
  shouldInstrumentServerTiming,
} from "./middleware/server-timing"
import { maintainAccounts } from "./services/account-maintenance/maintain"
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
const PUBLIC_SHARE_ROOT_TOKEN_PATH = /^\/([A-Za-z0-9_-]{43})(?:\/assets\/([A-Za-z0-9._-]+))?$/
const PUBLIC_SHARE_PREFIX_TOKEN_PATH = /^\/p\/([A-Za-z0-9_-]{43})(?:\/assets\/[A-Za-z0-9._-]+)?$/
const PUBLIC_SHARE_API_PREFIX = "/api/public/pages/"
const MAIN_SITE_ORIGIN = "https://alook.ai/"
const WS_TOKEN_PATH = "/api/ws/token"
const WS_USER_PATH = "/api/ws/user"
const DAEMON_LATEST_VERSION_PATH = "/api/daemon/latest-version"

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
    sanitized.headers.delete(WS_UPGRADE_SESSION_HEADER)
    sanitized.headers.delete(WS_UPGRADE_AUTH_PROOF_HEADER)

    const url = new URL(sanitized.url)
    const previewUrl = resolveHtmlPreviewRequestUrl(sanitized, url)
    if (previewUrl) {
      return await handleHtmlPreviewHost(sanitized, previewUrl, env)
    }
    if (isPublicShareHost(url.hostname)) {
      return await handlePublicShareHost(sanitized, url, env, ctx)
    }

    if (isLegacyDaemonPath(url.pathname)) {
      return Response.json(
        { error: "not found" },
        {
          status: 404,
          headers: { "Cache-Control": "no-store" },
        },
      )
    }

    const isWsUpgrade = sanitized.headers.get("Upgrade")?.toLowerCase() === "websocket"
    if (isWsUpgrade && isWsUpgradePath(url.pathname)) {
      if (signal?.aborted) {
        return clientClosedResponse()
      }
      if (env.WS_DO_WORKER) {
        const ipKey = (await resolveRateLimitIpKey(sanitized, isProductionMode(env))).slice(0, 32)
        const limit = await checkRateLimit(env, "ws:upgradeIp", ipKey)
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
          && contractParam
          && WS_CONTRACT_PARAM_RE.test(contractParam)
          && isCookieHumanSameOrigin(sanitized)
          && env.BETTER_AUTH_SECRET
          && env.ALOOK_INTERNAL_TOKEN
        ) {
          const sessionToken = await resolveSignedSessionTokenFromCookie(sanitized, env.BETTER_AUTH_SECRET)
          if (sessionToken) {
            const proof = await signWsUpgradeAuthProof(
              { userId: targetUserId, sessionToken, communityContract: contractParam },
              env.ALOOK_INTERNAL_TOKEN,
            )
            if (proof) {
              sanitized.headers.set(WS_UPGRADE_SESSION_HEADER, sessionToken)
              sanitized.headers.set(WS_UPGRADE_AUTH_PROOF_HEADER, proof)
            }
          }
        }
      }
      try {
        return await env.WS_DO_WORKER.fetch(sanitized)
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

    return await fetchApp(sanitized, url, env, ctx)
  },
  async scheduled(_event, env, ctx) {
    await maintainAccounts(env, ctx)
  },
}

export default worker
