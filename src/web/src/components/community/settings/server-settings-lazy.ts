"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"

const serverSettingsLazy = createPreloadableLazy(
  () => import("./server-settings").then((m) => m.ServerSettings),
  undefined,
  { label: "settings" },
)

export const LazyServerSettings = serverSettingsLazy.Component

export function preloadServerSettings(): void {
  if (isDataSaverEnabled()) return
  void serverSettingsLazy.preload().catch(() => undefined)
}
