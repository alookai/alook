import {
  isPreviewRoutePath,
  isSafeRedirectPath,
  normalizeRedirectPathname,
  safeRedirectPath,
} from "@alook/shared/safe-redirect"
import { isCommunityRoutePath, NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"

export { isSafeRedirectPath, safeRedirectPath }

export function safeNativeAppRedirectPath(
  value: string | null | undefined,
  fallback = NATIVE_APP_HOME_PATH,
): string {
  const safe = safeRedirectPath(value, fallback)
  if (!isSafeRedirectPath(safe)) return fallback
  const pathname = normalizeRedirectPathname(safe)
  return pathname !== null && isCommunityRoutePath(pathname) && !isPreviewRoutePath(pathname) ? safe : fallback
}
