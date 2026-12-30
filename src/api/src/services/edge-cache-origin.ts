import type { ApiEnv } from "../types"

type EdgeCacheOriginEnv = Pick<ApiEnv, "ALOOK_PUBLIC_URL" | "BETTER_AUTH_URL">

interface ResolveEdgeCacheOriginOptions {
  readonly requestUrl?: string
  readonly requireRequestHostMatch?: boolean
}

type EdgeCacheOriginResult =
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly reason: "unconfigured" | "invalid_request_url" | "host_mismatch" }

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "")
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname === "127.0.0.1"
    || hostname === "[::1]"
  )
}

function parseTrustedOrigin(raw: string | undefined): { origin: string; hostname: string } | null {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.username || parsed.password) return null
  const hostname = normalizeHostname(parsed.hostname)
  if (!hostname) return null
  const isHttps = parsed.protocol === "https:"
  const isLocalHttp = parsed.protocol === "http:" && isLoopbackHostname(hostname)
  if (!isHttps && !isLocalHttp) return null
  const port = parsed.port ? `:${parsed.port}` : ""
  return { origin: `${parsed.protocol}//${hostname}${port}`, hostname }
}

export function resolveCanonicalEdgeCacheOriginDetailed(
  env: EdgeCacheOriginEnv,
  options: ResolveEdgeCacheOriginOptions = {},
): EdgeCacheOriginResult {
  const configured = parseTrustedOrigin(env.ALOOK_PUBLIC_URL) ?? parseTrustedOrigin(env.BETTER_AUTH_URL)
  if (!configured) {
    return { ok: false, reason: "unconfigured" }
  }
  if (options.requestUrl !== undefined) {
    let reqHost: string
    try {
      reqHost = normalizeHostname(new URL(options.requestUrl).hostname)
    } catch {
      return { ok: false, reason: "invalid_request_url" }
    }
    if (!reqHost) {
      return { ok: false, reason: "invalid_request_url" }
    }
    if (options.requireRequestHostMatch) {
      if (reqHost !== configured.hostname) {
        return { ok: false, reason: "host_mismatch" }
      }
    } else if (reqHost === "staging.alook.ai" && configured.hostname === "alook.ai") {
      return { ok: false, reason: "host_mismatch" }
    }
  }
  return { ok: true, origin: configured.origin }
}

export function resolveCanonicalEdgeCacheOrigin(
  env: EdgeCacheOriginEnv,
  options: ResolveEdgeCacheOriginOptions = {},
): string | null {
  const resolved = resolveCanonicalEdgeCacheOriginDetailed(env, options)
  return resolved.ok ? resolved.origin : null
}
