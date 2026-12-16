import { ALOOK_PUBLIC_LOGO_SVG } from "@alook/shared/public-share-constants"
import { app } from "./app"
import {
  isServerTimingEnabled,
  runWithServerTiming,
  shouldInstrumentServerTiming,
} from "./middleware/server-timing"
import { maintainAccounts } from "./services/account-maintenance/maintain"
import type { ApiEnv } from "./types"

const PUBLIC_SHARE_HOSTS = new Set(["alook.page", "alook.page.localhost"])
const PUBLIC_SHARE_ROOT_TOKEN_PATH = /^\/([A-Za-z0-9_-]{43})$/
const PUBLIC_SHARE_ROOT_ASSET_PATH = /^\/([A-Za-z0-9_-]{43})\/assets\/([A-Za-z0-9._-]+)$/
const PUBLIC_SHARE_PREFIX_TOKEN_PATH = /^\/p\/([A-Za-z0-9_-]{43})(?:\/assets\/[A-Za-z0-9._-]+)?$/
const PUBLIC_SHARE_API_PREFIX = "/api/public/pages/"
const MAIN_SITE_ORIGIN = "https://alook.ai/"
const WS_TOKEN_PATH = "/api/ws/token"
const DAEMON_LATEST_VERSION_PATH = "/api/daemon/latest-version"

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname.startsWith("127.")
}

async function handlePublicShareHost(
  request: Request,
  url: URL,
  env: ApiEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.headers.get("x-forwarded-proto") === "http" && !isLocalHostname(url.hostname.toLowerCase())) {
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
    return new Response(null, {
      status: 204,
      headers: {
        "Cache-Control": "public, max-age=86400",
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

  const rootToken = PUBLIC_SHARE_ROOT_TOKEN_PATH.exec(pathname)
  if (rootToken) {
    const rewrittenUrl = new URL(url.toString())
    rewrittenUrl.pathname = `/p/${rootToken[1]}`
    const rewritten = new Request(rewrittenUrl.toString(), request)
    return await app.fetch(rewritten, env, ctx)
  }
  const rootAsset = PUBLIC_SHARE_ROOT_ASSET_PATH.exec(pathname)
  if (rootAsset) {
    const rewrittenUrl = new URL(url.toString())
    rewrittenUrl.pathname = `/p/${rootAsset[1]}/assets/${rootAsset[2]}`
    const rewritten = new Request(rewrittenUrl.toString(), request)
    return await app.fetch(rewritten, env, ctx)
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

    const url = new URL(sanitized.url)
    if (PUBLIC_SHARE_HOSTS.has(url.hostname.toLowerCase())) {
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
