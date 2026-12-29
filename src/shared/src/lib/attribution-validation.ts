export const ATTRIBUTION_ENTRY_SOURCES = ["web_landing", "invite", "desktop", "mobile", "web_direct"] as const;
export const ATTRIBUTION_CLIENT_TYPES = ["web", "desktop", "mobile"] as const;
export const ATTRIBUTION_SIGNUP_METHODS = ["email", "google", "github", "apple", "unknown"] as const;
export const ATTRIBUTION_CONVERSATION_TYPES = ["dm", "channel", "thread"] as const;

const PUBLIC_ANALYTICS_PATH_RE =
  /^\/(?:download|pricing|security|changelog|contact|privacy|terms|discord-alternative|multiplayer-ai|chatgpt-group-chat|claude-group-chat|ai-team-chat|slack-alternative|tools(?:\/[^/]+)?|compare(?:\/[^/]+)?|agents(?:\/[^/]+)?|tutorials(?:\/[^/]+)?|usecases(?:\/[^/]+)?|blog(?:\/.*)?)?$/;
const REFERRER_HOST_RE =
  /^(?=.{1,255}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_HOST_RE = /^\d+(?:\.\d+){3}$/;
const ATTRIBUTION_UTM_RE = /^[\p{L}\p{N} _~.+-]{1,128}$/u;

function normalizeSafePath(path: string): string | null {
  if (!path || path.length > 256 || path.includes("?") || path.includes("#") || path.includes("..")) return null;
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function isPublicAnalyticsPath(path: string): boolean {
  const normalized = normalizeSafePath(path);
  return normalized !== null && PUBLIC_ANALYTICS_PATH_RE.test(normalized);
}

export function normalizePublicLandingPage(path: string): string | null {
  const normalized = normalizeSafePath(path);
  if (normalized === null) return null;
  return normalized === "/c/invite" || PUBLIC_ANALYTICS_PATH_RE.test(normalized) ? normalized : null;
}

export function normalizeExternalReferrerHost(rawHost: string | null | undefined): string | null {
  const host = rawHost?.trim().toLowerCase() ?? "";
  if (!host || host === "alook.ai" || host.endsWith(".alook.ai") || IPV4_HOST_RE.test(host) || !REFERRER_HOST_RE.test(host)) {
    return null;
  }
  return host;
}

export function extractExternalReferrerHost(referrerUrl: string | null | undefined, currentOrigin?: string): string | null {
  if (!referrerUrl) return null;
  try {
    const url = new URL(referrerUrl);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || (currentOrigin && url.origin === currentOrigin)) return null;
    return normalizeExternalReferrerHost(url.hostname);
  } catch {
    return null;
  }
}

export function sanitizeUtmValue(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  return trimmed && ATTRIBUTION_UTM_RE.test(trimmed) ? trimmed : null;
}

export {
  LAST_LOGIN_METHOD_COOKIE,
  LAST_LOGIN_METHOD_MAX_AGE,
  formatLastLoginMethodSetCookie,
  normalizeLoginMethod,
  resolveAuthPathLoginMethod,
  type LoginMethod,
} from "./last-login-method";
