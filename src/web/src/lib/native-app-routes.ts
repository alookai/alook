export const NATIVE_APP_HOME_PATH = "/c/me"

function matchesPathSegment(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

export function isCommunityRoutePath(pathname: string): boolean {
  return matchesPathSegment(pathname, "/c")
}

export function isNativeAllowedAppPath(pathname: string): boolean {
  return (
    matchesPathSegment(pathname, "/c")
    || matchesPathSegment(pathname, "/sign-in")
    || matchesPathSegment(pathname, "/auth")
    || matchesPathSegment(pathname, "/api/auth")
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
