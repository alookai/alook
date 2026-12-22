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

export type WebViewDocumentPolicy =
  | "community-app"
  | "dual-use-native"
  | "preview"
  | "auth-transport"
  | "public-web"

export const COMMUNITY_VIEWPORT_CONTENT =
  "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-visual"

function normalizePolicyPathname(pathname: string | null | undefined): string {
  if (!pathname || !pathname.startsWith("/")) return ""
  const withoutHash = pathname.split("#", 1)[0] ?? ""
  const withoutQuery = withoutHash.split("?", 1)[0] ?? ""
  if (withoutQuery.length > 1 && withoutQuery.endsWith("/")) {
    return withoutQuery.replace(/\/+$/, "") || "/"
  }
  return withoutQuery
}

export function classifyWebViewDocumentPolicy(
  pathname: string | null | undefined,
): WebViewDocumentPolicy {
  const normalized = normalizePolicyPathname(pathname)
  if (!normalized) return "public-web"
  if (matchesPathSegment(normalized, "/p") || matchesPathSegment(normalized, "/c/preview")) {
    return "preview"
  }
  if (matchesPathSegment(normalized, "/auth") || matchesPathSegment(normalized, "/api/auth")) {
    return "auth-transport"
  }
  if (
    matchesPathSegment(normalized, "/sign-in")
    || normalized === "/c/invite-shell"
    || matchesPathSegment(normalized, "/c/invite")
    || normalized === "/c/demo"
  ) {
    return "dual-use-native"
  }
  if (matchesPathSegment(normalized, "/c")) {
    return "community-app"
  }
  return "public-web"
}

export function shouldPreventWebViewGesture(
  pathname: string | null | undefined,
  isTrustedNativeTopFrame: boolean,
): boolean {
  const policy = classifyWebViewDocumentPolicy(pathname)
  if (policy === "community-app") return true
  if (policy === "dual-use-native") return isTrustedNativeTopFrame
  return false
}

export function shouldLockNativeViewport(
  pathname: string | null | undefined,
  isTrustedNativeTopFrame: boolean,
): boolean {
  return isTrustedNativeTopFrame && classifyWebViewDocumentPolicy(pathname) === "dual-use-native"
}

export const webviewGestureContainmentBootstrapScript = `(function(){document.addEventListener("gesturestart",function(e){var p=location.pathname||"";if(p.length>1&&p.charAt(p.length-1)==="/")p=p.replace(/\\/+$/,"")||"/";if(p==="/c/preview"||p.indexOf("/c/preview/")===0||p==="/p"||p.indexOf("/p/")===0)return;var d=p==="/sign-in"||p.indexOf("/sign-in/")===0||p==="/c/invite-shell"||p==="/c/invite"||p.indexOf("/c/invite/")===0||p==="/c/demo";if(d){if(window.top===window&&window.__ALOOK_NATIVE_RUNTIME__)e.preventDefault();return;}if(p==="/c"||p.indexOf("/c/")===0)e.preventDefault();});})();`
