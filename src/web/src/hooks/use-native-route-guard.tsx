"use client"

import { useLayoutEffect, type ReactNode } from "react"
import { usePathname, useRouter } from "next/navigation"
import { isTauri } from "@alook/shared/mode"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { isNativeAllowedAppPath, NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"

export function NativeRouteContainmentGuard({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const hydrated = useHydratedClient()
  const currentPath = pathname ?? (hydrated && typeof window !== "undefined" ? window.location.pathname : null)
  const blocked = hydrated && isTauri() && currentPath !== null && !isNativeAllowedAppPath(currentPath)

  useLayoutEffect(() => {
    if (!blocked) return
    try {
      router.replace(NATIVE_APP_HOME_PATH)
    } catch {
      window.location.replace(NATIVE_APP_HOME_PATH)
    }
  }, [blocked, router])

  if (blocked) return null
  return children
}
