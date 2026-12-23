import {
  LAST_LOGIN_METHOD_COOKIE,
  LAST_LOGIN_METHOD_MAX_AGE,
  formatLastLoginMethodSetCookie,
  normalizeLoginMethod,
  resolveAuthPathLoginMethod,
  type LoginMethod,
} from "@alook/shared/attribution-validation"

export {
  LAST_LOGIN_METHOD_COOKIE,
  LAST_LOGIN_METHOD_MAX_AGE,
  formatLastLoginMethodSetCookie,
  normalizeLoginMethod,
  resolveAuthPathLoginMethod,
  type LoginMethod,
}

export function rememberLastLoginMethod(method: LoginMethod): void {
  if (typeof document === "undefined") return
  const secure = typeof window !== "undefined" && window.location?.protocol === "https:"
  document.cookie = formatLastLoginMethodSetCookie(method, secure)
}
