import {
  CLIENT_ERROR_NATIVE_CLIENT_HEADER,
  CLIENT_ERROR_NATIVE_CLIENT_VALUE,
} from "@alook/shared/client-errors"
import { resolveMode } from "@alook/shared/mode"
import { normalizeRateLimitClientIp } from "./auth-client-ip"
import { sha256Hex } from "./native-oauth"
import { isCookieHumanSameOrigin } from "./session-auth"

const MAX_LOGGED_USER_AGENT_LENGTH = 160
const BROWSER_METADATA_HEADERS = [
  "Origin",
  "Sec-Fetch-Site",
  "Sec-Fetch-Mode",
  "Sec-Fetch-Dest",
  "Referer",
] as const

export function emptyNoStoreResponse(
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(null, {
    status,
    headers: { "Cache-Control": "no-store, max-age=0", ...extraHeaders },
  })
}

export function classifyTelemetryIngestRequest(
  request: Request,
): "browser" | "native" | "rejected" {
  const { headers } = request
  const isNativeClaim =
    headers.get(CLIENT_ERROR_NATIVE_CLIENT_HEADER) === CLIENT_ERROR_NATIVE_CLIENT_VALUE
  const hasBrowserHeaders = BROWSER_METADATA_HEADERS.some((name) => headers.has(name))
  if (isNativeClaim) {
    const mediaType = headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase()
    return !hasBrowserHeaders && !headers.has("Cookie") && mediaType === "application/json"
      ? "native"
      : "rejected"
  }
  return isCookieHumanSameOrigin(request) && headers.get("Sec-Fetch-Site") !== "cross-site"
    ? "browser"
    : "rejected"
}

export type RequestSecurityContext = {
  ipHash: string
  asn?: number | string
  country?: string
  userAgent?: string
}

export function isProductionMode(env: { NODE_ENV?: string }): boolean {
  return resolveMode({ nodeEnv: env.NODE_ENV ?? process.env.NODE_ENV }) === "production"
}

export function sameOriginHeaderUrl(request: Pick<Request, "headers" | "url">): URL | null {
  if (!isCookieHumanSameOrigin(request)) return null
  const origin = request.headers.get("Origin")
  if (!origin) return null
  try {
    const url = new URL(origin)
    return url.protocol === "http:" || url.protocol === "https:" ? url : null
  } catch {
    return null
  }
}

function extractForwardedIp(request: Pick<Request, "headers">): string {
  return request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim() ?? ""
}

export function resolveTrustedClientIp(
  request: Pick<Request, "headers">,
  isProd: boolean,
): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim()
  if (cfIp) return cfIp
  if (isProd) return "unknown"
  return extractForwardedIp(request) || "local"
}

export async function resolveRateLimitIpKey(
  request: Pick<Request, "headers">,
  isProd: boolean,
): Promise<string> {
  const rawIp = resolveTrustedClientIp(request, isProd)
  return sha256Hex(normalizeRateLimitClientIp(rawIp) ?? rawIp)
}

export async function extractRequestSecurityContext(
  request: Pick<Request, "headers"> & { cf?: unknown },
  isProd: boolean,
): Promise<RequestSecurityContext> {
  const ipHash = await resolveRateLimitIpKey(request, isProd)
  const cf = request.cf && typeof request.cf === "object"
    ? (request.cf as { asn?: unknown; country?: unknown })
    : undefined
  const asn = typeof cf?.asn === "number" || typeof cf?.asn === "string"
    ? cf.asn
    : undefined
  const rawCountry = typeof cf?.country === "string"
    ? cf.country.trim()
    : request.headers.get("cf-ipcountry")?.trim() ?? ""
  const rawUa = request.headers.get("user-agent")?.trim() ?? ""
  return {
    ipHash,
    ...(asn !== undefined ? { asn } : {}),
    ...(rawCountry ? { country: rawCountry } : {}),
    ...(rawUa ? { userAgent: rawUa.slice(0, MAX_LOGGED_USER_AGENT_LENGTH) } : {}),
  }
}
