import { resolveMode } from "@alook/shared/mode"
import { normalizeRateLimitClientIp } from "./auth-client-ip"
import { sha256Hex } from "./native-oauth"

const MAX_LOGGED_USER_AGENT_LENGTH = 160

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
  const origin = request.headers.get("Origin")
  if (!origin) return null
  try {
    const url = new URL(origin)
    if ((url.protocol !== "http:" && url.protocol !== "https:") || origin !== url.origin) {
      return null
    }
    const forwardedHost = request.headers.get("x-forwarded-host")?.split(",", 1)[0]?.trim()
    const requestHost = request.headers.get("host")?.trim()
    const expectedHost = forwardedHost || requestHost || new URL(request.url).host
    return expectedHost.toLowerCase() === url.host.toLowerCase() ? url : null
  } catch {
    return null
  }
}

function extractForwardedIp(request: Pick<Request, "headers">): string {
  return request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim() ?? ""
}

export function resolveClientIp(request: Pick<Request, "headers">): string {
  return request.headers.get("cf-connecting-ip")?.trim() || extractForwardedIp(request) || "unknown"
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

export async function extractRequestSecurityContext(
  request: Pick<Request, "headers"> & { cf?: unknown },
  isProd: boolean,
): Promise<RequestSecurityContext> {
  const rawIp = resolveTrustedClientIp(request, isProd)
  const ipHash = await sha256Hex(normalizeRateLimitClientIp(rawIp) ?? rawIp)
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
