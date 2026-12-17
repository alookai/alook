import { isPreviewRoutePath, normalizeRedirectPathname } from "@alook/shared/safe-redirect"

export const NATIVE_APP_HOME_PATH = "/c/me"

function matchesPathSegment(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

export function isCommunityRoutePath(pathname: string): boolean {
  return matchesPathSegment(pathname, "/c")
}

export function isNativeAllowedAppPath(pathname: string): boolean {
  const normalized = normalizeRedirectPathname(pathname)
  if (!normalized || isPreviewRoutePath(normalized)) return false
  return (
    matchesPathSegment(normalized, "/c")
    || matchesPathSegment(normalized, "/sign-in")
    || matchesPathSegment(normalized, "/auth")
    || matchesPathSegment(normalized, "/api/auth")
  )
}

export function resolveErrorHomeHref(
  homeHref: string | undefined,
  pathname: string | null | undefined,
  nativeClient: boolean,
): string {
  if (homeHref) return homeHref
  if (nativeClient) return NATIVE_APP_HOME_PATH
  if (pathname && isCommunityRoutePath(pathname)) return NATIVE_APP_HOME_PATH
  return "/"
}
