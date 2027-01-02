export const ATTRIBUTION_ENTRY_SOURCES = ["web_landing", "invite", "desktop", "mobile", "web_direct"] as const;
export const ATTRIBUTION_CLIENT_TYPES = ["web", "desktop", "mobile"] as const;
export const ATTRIBUTION_SIGNUP_METHODS = ["email", "google", "github", "apple", "unknown"] as const;
export const ATTRIBUTION_CONVERSATION_TYPES = ["dm", "channel", "thread"] as const;

export const FIRST_TOUCH_COOKIE = "alook_ft";
export const HOST_FIRST_TOUCH_COOKIE = "__Host-alook_ft";
export const ANALYTICS_CONSENT_COOKIE = "alook_analytics_consent";
const ANALYTICS_CONSENT_VERSION = "v1";
const FIRST_TOUCH_TTL_SECONDS = 90 * 24 * 60 * 60;
const FIRST_TOUCH_TTL_MS = FIRST_TOUCH_TTL_SECONDS * 1000;
const FIRST_TOUCH_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const FIRST_TOUCH_COOKIE_MAX_LENGTH = 2048;

export type AnalyticsConsentDecision = "granted" | "denied";

export function firstTouchCookieName(secure: boolean): string {
  return secure ? HOST_FIRST_TOUCH_COOKIE : FIRST_TOUCH_COOKIE;
}

export function analyticsConsentCookieValue(decision: AnalyticsConsentDecision): string {
  return `${ANALYTICS_CONSENT_VERSION}.${decision}`;
}

export function parseAnalyticsConsentCookie(
  value: string | null | undefined,
): AnalyticsConsentDecision | null {
  if (value === `${ANALYTICS_CONSENT_VERSION}.granted`) return "granted";
  if (value === `${ANALYTICS_CONSENT_VERSION}.denied`) return "denied";
  return null;
}

export function readAnalyticsConsentCookie(
  cookieHeader: string,
): AnalyticsConsentDecision | null {
  let granted = false;
  let malformed = false;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== ANALYTICS_CONSENT_COOKIE) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      malformed = true;
      continue;
    }
    const decision = parseAnalyticsConsentCookie(decoded);
    if (decision === "denied") return "denied";
    if (decision === "granted") granted = true;
    else malformed = true;
  }
  return granted && !malformed ? "granted" : null;
}

export type FirstTouchRecord = {
  firstLandingPage: string;
  firstReferrerHost: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  firstTouchAt: string;
};

const PUBLIC_ANALYTICS_PATH_RE =
  /^\/(?:download|pricing|security|changelog|contact|privacy|terms|dpa|solutions|discord-alternative|multiplayer-ai|chatgpt-group-chat|claude-group-chat|ai-team-chat|slack-alternative|tools(?:\/[^/]+)?|compare(?:\/[^/]+)?|agents(?:\/[^/]+)?|tutorials(?:\/[^/]+)?|usecases(?:\/[^/]+)?|blog(?:\/.*)?)?$/;
const LOCALIZED_PUBLIC_ANALYTICS_PATH_RE =
  /^\/(?:zh-cn|zh-tw|ja|ko)(?:\/(?:download|pricing|security|contact|solutions|discord-alternative|multiplayer-ai|chatgpt-group-chat|claude-group-chat|ai-team-chat|slack-alternative))?$/;
const REFERRER_HOST_RE =
  /^(?=.{1,255}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_HOST_RE = /^\d+(?:\.\d+){3}$/;
const ATTRIBUTION_UTM_RE = /^[\p{L}\p{N} _~.+-]{1,128}$/u;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeSafePath(path: string): string | null {
  if (
    !path
    || path.length > 256
    || hasControlChar(path)
    || path.includes("?")
    || path.includes("#")
    || path.includes("..")
  ) {
    return null;
  }
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function matchesPublicAnalyticsPath(normalized: string): boolean {
  return (
    PUBLIC_ANALYTICS_PATH_RE.test(normalized)
    || LOCALIZED_PUBLIC_ANALYTICS_PATH_RE.test(normalized)
  );
}

export function isPublicAnalyticsPath(path: string): boolean {
  const normalized = normalizeSafePath(path);
  return normalized !== null && matchesPublicAnalyticsPath(normalized);
}

export function normalizePublicLandingPage(path: string): string | null {
  const normalized = normalizeSafePath(path);
  if (normalized === null) return null;
  return normalized === "/c/invite" || matchesPublicAnalyticsPath(normalized) ? normalized : null;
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

function ownString(obj: Record<string, unknown>, key: string): string | null {
  if (!Object.hasOwn(obj, key)) return null;
  const value = obj[key];
  return typeof value === "string" ? value : null;
}

export function parseFirstTouchObject(
  parsed: unknown,
  nowMs = Date.now(),
): FirstTouchRecord | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const rawLanding = ownString(record, "firstLandingPage");
  const landing = rawLanding ? normalizePublicLandingPage(rawLanding) : null;
  const firstTouchAt = ownString(record, "firstTouchAt");
  if (!landing || !firstTouchAt || !ISO_TIMESTAMP_RE.test(firstTouchAt)) return null;
  const ts = Date.parse(firstTouchAt);
  if (!Number.isFinite(ts) || ts > nowMs + FIRST_TOUCH_FUTURE_SKEW_MS || nowMs - ts > FIRST_TOUCH_TTL_MS) {
    return null;
  }
  return {
    firstLandingPage: landing,
    firstReferrerHost: normalizeExternalReferrerHost(ownString(record, "firstReferrerHost")),
    utmSource: sanitizeUtmValue(ownString(record, "utmSource")),
    utmMedium: sanitizeUtmValue(ownString(record, "utmMedium")),
    utmCampaign: sanitizeUtmValue(ownString(record, "utmCampaign")),
    utmContent: sanitizeUtmValue(ownString(record, "utmContent")),
    utmTerm: sanitizeUtmValue(ownString(record, "utmTerm")),
    firstTouchAt,
  };
}

export function parseFirstTouchRecord(raw: string, nowMs = Date.now()): FirstTouchRecord | null {
  if (!raw || raw.length > FIRST_TOUCH_COOKIE_MAX_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return parseFirstTouchObject(parsed, nowMs);
}

export function hasCookieName(cookieHeader: string, name: string): boolean {
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator >= 0 && part.slice(0, separator).trim() === name) return true;
  }
  return false;
}

export function extractRawCookieValue(cookieHeader: string, name: string): string | null {
  let match: string | null = null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    if (match !== null) return null;
    match = part.slice(separator + 1).trim();
  }
  return match;
}

export function parseFirstTouchCookie(
  rawCookieValue: string | null | undefined,
  nowMs = Date.now(),
): FirstTouchRecord | null {
  if (
    !rawCookieValue
    || rawCookieValue.length > FIRST_TOUCH_COOKIE_MAX_LENGTH
    || hasControlChar(rawCookieValue)
  ) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawCookieValue);
  } catch {
    return null;
  }
  return parseFirstTouchRecord(decoded, nowMs);
}

export function readFirstTouchCookie(
  cookieHeader: string,
  secure: boolean,
  nowMs = Date.now(),
): FirstTouchRecord | null {
  return parseFirstTouchCookie(
    extractRawCookieValue(cookieHeader, firstTouchCookieName(secure)),
    nowMs,
  );
}

export function formatFirstTouchSetCookie(
  record: FirstTouchRecord,
  secure: boolean,
  nowMs = Date.now(),
): string | null {
  const normalized = parseFirstTouchObject(record, nowMs);
  if (!normalized) return null;
  const encoded = encodeURIComponent(JSON.stringify(normalized));
  if (encoded.length > FIRST_TOUCH_COOKIE_MAX_LENGTH) return null;
  const remainingSec = Math.floor(
    (Date.parse(normalized.firstTouchAt) + FIRST_TOUCH_TTL_MS - nowMs) / 1000,
  );
  const maxAge = Math.max(1, Math.min(FIRST_TOUCH_TTL_SECONDS, remainingSec));
  const suffix = `Path=/; Max-Age=${maxAge}; SameSite=Lax${secure ? "; Secure" : ""}`;
  return `${firstTouchCookieName(secure)}=${encoded}; ${suffix}`;
}

export function formatFirstTouchClearSetCookie(secure: boolean): string {
  const suffix = `Path=/; Max-Age=0; SameSite=Lax${secure ? "; Secure" : ""}`;
  return `${firstTouchCookieName(secure)}=; ${suffix}`;
}

export {
  LAST_LOGIN_METHOD_COOKIE,
  LAST_LOGIN_METHOD_MAX_AGE,
  formatLastLoginMethodSetCookie,
  normalizeLoginMethod,
  resolveAuthPathLoginMethod,
  type LoginMethod,
} from "./last-login-method";
