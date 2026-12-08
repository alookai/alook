import { isSafeRedirectPath, safeRedirectPath } from "@alook/shared/safe-redirect"
import { isCommunityRoutePath, NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"

export { isSafeRedirectPath, safeRedirectPath }

function normalizedPathname(pathWithQuery: string): string | null {
  try {
    const base = new URL("https://alook.invalid")
    let current = new URL(pathWithQuery, base).pathname
    for (let depth = 0; depth < 8; depth += 1) {
      let decoded: string
      try {
        decoded = decodeURIComponent(current)
      } catch {
        return depth > 0 ? current : null
      }
      const next = new URL(decoded, base).pathname
      if (next === current) break
      current = next
      if (depth === 7) return null
    }
    return current
  } catch {
    return null
  }
}

export function safeNativeAppRedirectPath(
  value: string | null | undefined,
  fallback = NATIVE_APP_HOME_PATH,
): string {
  const safe = safeRedirectPath(value, fallback)
  if (!isSafeRedirectPath(safe)) return fallback
  const pathname = normalizedPathname(safe)
  return pathname !== null && isCommunityRoutePath(pathname) ? safe : fallback
}
