export const API_LAST_LOGIN_METHOD_COOKIE = "alook_last_login_method"
export const API_LAST_LOGIN_METHOD_MAX_AGE = 60 * 60 * 24 * 30

export type ApiLoginMethod = "github" | "google" | "apple" | "email"

function normalizeLoginMethod(value: string | null | undefined): ApiLoginMethod | null {
  if (!value) return null
  const normalized = value.trim().toLowerCase()
  if (normalized === "github" || normalized === "google" || normalized === "apple") {
    return normalized
  }
  if (normalized === "email" || normalized === "email-otp" || normalized === "email_otp") {
    return "email"
  }
  return null
}

export function resolveAuthPathLoginMethod(path: string | null | undefined): ApiLoginMethod | null {
  if (!path) return null
  if (path.startsWith("/callback/")) {
    return normalizeLoginMethod(path.slice("/callback/".length).split("/")[0])
  }
  if (
    path === "/sign-in/email"
    || path === "/sign-up/email"
    || path === "/sign-in/email-otp"
  ) {
    return "email"
  }
  return null
}

export function formatLastLoginMethodSetCookie(method: ApiLoginMethod, secure: boolean): string {
  return `${API_LAST_LOGIN_METHOD_COOKIE}=${method}; Max-Age=${API_LAST_LOGIN_METHOD_MAX_AGE}; Path=/; SameSite=Lax${secure ? "; Secure" : ""}`
}
