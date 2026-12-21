const MAX_REDIRECT_BYTES = 2048;
const MAX_PERCENT_DECODE_PASSES = 4;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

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

const LIVE_PREVIEW_OPEN_REDIRECT_PATH_RE =
  /^\/api\/community\/machines\/cm_[A-Za-z0-9_-]{1,64}\/live-previews\/lp_[a-f0-9]{16,32}\/open$/;

function isDisallowedRedirectPathname(pathname: string, hasQuery: boolean, rawValue: string): boolean {
  if (!hasQuery && LIVE_PREVIEW_OPEN_REDIRECT_PATH_RE.test(rawValue) && LIVE_PREVIEW_OPEN_REDIRECT_PATH_RE.test(pathname)) return false;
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
  return normalizedPathname !== null && !isDisallowedRedirectPathname(normalizedPathname, value.includes("?"), value);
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
  return value && isSafeRedirectPath(value) ? value : fallback;
}
