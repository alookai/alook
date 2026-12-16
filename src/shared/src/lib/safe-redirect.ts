const MAX_REDIRECT_BYTES = 2048;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function isSafeCandidate(value: string): boolean {
  return value.startsWith("/")
    && !value.startsWith("//")
    && !value.includes("\\")
    && !value.includes("#")
    && !CONTROL_CHARACTERS.test(value);
}

export function isSafeRedirectPath(value: string): boolean {
  if (new TextEncoder().encode(value).byteLength > MAX_REDIRECT_BYTES) return false;
  if (!isSafeCandidate(value)) return false;

  let decoded = value;
  for (let depth = 0; depth < 8; depth += 1) {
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
    if (depth === 7) return false;
  }

  try {
    const base = new URL("https://alook.invalid");
    const resolved = new URL(value, base);
    return resolved.origin === base.origin;
  } catch {
    return false;
  }
}

export function normalizeRedirectPathname(pathWithQuery: string): string | null {
  try {
    const base = new URL("https://alook.invalid");
    let current = new URL(pathWithQuery, base).pathname;
    for (let depth = 0; depth < 8; depth += 1) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(current);
      } catch {
        return null;
      }
      if (decoded.includes("\\")) return null;
      const next = new URL(decoded, base).pathname;
      if (next === current) break;
      current = next;
      if (depth === 7) return null;
    }
    return current;
  } catch {
    return null;
  }
}

export function isPreviewRoutePath(pathname: string): boolean {
  return pathname === "/c/preview" || pathname.startsWith("/c/preview/");
}

export function safeRedirectPath(
  value: string | null | undefined,
  fallback = "/c/me",
): string {
  return value && isSafeRedirectPath(value) ? value : fallback;
}
