const MAX_REDIRECT_BYTES = 2048;
const MAX_PERCENT_DECODE_PASSES = 4;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export const BUSINESS_UPDATE_MARKER = "__alook_schema_update";
export const BUSINESS_UPDATE_BUDGET_PARAM = "__alook_update_budget";
export const INTERNAL_REDIRECT_QUERY_PARAMS = [
  BUSINESS_UPDATE_MARKER,
  BUSINESS_UPDATE_BUDGET_PARAM,
] as const;

function normalizeQueryParamName(rawKey: string): string {
  let decoded = rawKey.replace(/\+/g, " ");
  for (let depth = 0; depth < MAX_PERCENT_DECODE_PASSES; depth += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      break;
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded.trim().toLowerCase();
}

export function stripInternalRedirectQueryParams(value: string): string {
  const hashIndex = value.indexOf("#");
  const withoutHash = hashIndex < 0 ? value : value.slice(0, hashIndex);
  const hash = hashIndex < 0 ? "" : value.slice(hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex < 0) return value;

  const pathname = withoutHash.slice(0, queryIndex);
  const rawQuery = withoutHash.slice(queryIndex + 1);
  if (!rawQuery) return value;

  const kept: string[] = [];
  let stripped = false;
  for (const segment of rawQuery.split("&")) {
    const eqIndex = segment.indexOf("=");
    const rawKey = eqIndex < 0 ? segment : segment.slice(0, eqIndex);
    const normalized = normalizeQueryParamName(rawKey);
    if ((INTERNAL_REDIRECT_QUERY_PARAMS as readonly string[]).includes(normalized)) {
      stripped = true;
      continue;
    }
    kept.push(segment);
  }
  if (!stripped) return value;

  const hasNonEmptySegment = kept.some((segment) => segment.length > 0);
  return hasNonEmptySegment
    ? `${pathname}?${kept.join("&")}${hash}`
    : `${pathname}${hash}`;
}

function matchesPathSegment(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function isSafeCandidate(value: string): boolean {
  return value.startsWith("/")
    && !value.startsWith("//")
    && !value.includes("\\")
    && !value.includes("#")
    && !CONTROL_CHARACTERS.test(value);
}

function isDisallowedRedirectPathname(pathname: string): boolean {
  return isPreviewRoutePath(pathname)
    || matchesPathSegment(pathname, "/p")
    || matchesPathSegment(pathname, "/api")
    || matchesPathSegment(pathname, "/auth/native");
}

export function isSafeRedirectPath(value: string): boolean {
  if (new TextEncoder().encode(value).byteLength > MAX_REDIRECT_BYTES) return false;
  if (!isSafeCandidate(value)) return false;

  let decoded = value;
  for (let depth = 0; depth <= MAX_PERCENT_DECODE_PASSES; depth += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      if (depth === 0) return false;
      const queryIndex = decoded.indexOf("?");
      if (queryIndex < 0) return false;
      const rawPath = decoded.slice(0, queryIndex);
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        return false;
      }
      const rawQuery = decoded.slice(queryIndex + 1);
      const partiallyDecodedQuery = rawQuery.replace(/%[0-9a-fA-F]{2}/g, (seq) => {
        try {
          return decodeURIComponent(seq);
        } catch {
          return seq;
        }
      });
      next = `${decodedPath}?${partiallyDecodedQuery}`;
    }
    if (next === decoded) break;
    if (!isSafeCandidate(next)) return false;
    decoded = next;
    if (depth === MAX_PERCENT_DECODE_PASSES) return false;
  }

  const normalizedPathname = normalizeRedirectPathname(value);
  return normalizedPathname !== null && !isDisallowedRedirectPathname(normalizedPathname);
}

export function normalizeRedirectPathname(pathWithQuery: string): string | null {
  if (CONTROL_CHARACTERS.test(pathWithQuery) || pathWithQuery.includes("\\")) return null;
  try {
    const base = new URL("https://alook.invalid");
    const initial = new URL(pathWithQuery, base);
    if (initial.origin !== base.origin) return null;
    let current = initial.pathname.replace(/\/{2,}/g, "/");
    for (let depth = 0; depth <= MAX_PERCENT_DECODE_PASSES; depth += 1) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(current);
      } catch {
        return null;
      }
      if (
        CONTROL_CHARACTERS.test(decoded)
        || decoded.includes("\\")
        || decoded.includes("?")
        || decoded.includes("#")
        || decoded.startsWith("//")
      ) {
        return null;
      }
      const resolved = new URL(decoded, base);
      if (resolved.origin !== base.origin) return null;
      const next = resolved.pathname.replace(/\/{2,}/g, "/");
      if (next === current) return current.toLowerCase();
      current = next;
    }
    return null;
  } catch {
    return null;
  }
}

export function isPreviewRoutePath(pathname: string): boolean {
  const normalized = pathname.replace(/\/{2,}/g, "/").toLowerCase();
  return matchesPathSegment(normalized, "/c/preview");
}

export function safeRedirectPath(
  value: string | null | undefined,
  fallback = "/c/me",
): string {
  if (!value || !isSafeRedirectPath(value)) return fallback;
  const cleaned = stripInternalRedirectQueryParams(value);
  return isSafeRedirectPath(cleaned) ? cleaned : fallback;
}
