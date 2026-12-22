"use client"

import { useLayoutEffect, type ReactNode } from "react"
import { usePathname, useRouter } from "next/navigation"
import { isTauri } from "@alook/shared/mode"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import {
  classifyWebViewDocumentPolicy,
  COMMUNITY_VIEWPORT_CONTENT,
  isNativeAllowedAppPath,
  NATIVE_APP_HOME_PATH,
  shouldLockNativeViewport,
} from "@/lib/native-app-routes"

function getSingleViewportMeta(): HTMLMetaElement | null {
  if (typeof document === "undefined" || !document.head) return null
  const metas = Array.from(document.head.querySelectorAll<HTMLMetaElement>('meta[name="viewport"]'))
  for (let index = 1; index < metas.length; index += 1) {
    metas[index]?.remove()
  }
  return metas[0] ?? null
}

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

  useLayoutEffect(() => {
    if (!hydrated || !isTauri() || typeof window === "undefined" || window.top !== window) return
    const meta = getSingleViewportMeta()
    if (!meta) return
    const lockDualUse = shouldLockNativeViewport(currentPath, true)
    if (lockDualUse) {
      if (meta.dataset.alookBaseViewport === undefined) {
        meta.dataset.alookBaseViewport = meta.getAttribute("content") ?? ""
      }
      if (meta.getAttribute("content") !== COMMUNITY_VIEWPORT_CONTENT) {
        meta.setAttribute("content", COMMUNITY_VIEWPORT_CONTENT)
      }
      return
    }
    if (meta.dataset.alookBaseViewport !== undefined) {
      const nextPolicy = classifyWebViewDocumentPolicy(currentPath)
      const baseContent = meta.dataset.alookBaseViewport
      delete meta.dataset.alookBaseViewport
      if (nextPolicy !== "community-app" && baseContent) {
        meta.setAttribute("content", baseContent)
      }
    }
  }, [hydrated, currentPath])

  if (blocked) return null
  return children
}
