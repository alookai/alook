"use client"

import { errors_lazy_target_settings } from "#paraglide/messages/errors_lazy_target_settings"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"

const serverSettingsLazy = createPreloadableLazy(
  () => import("./server-settings").then((m) => m.ServerSettings),
  undefined,
  { stage: "settings", displayLabel: errors_lazy_target_settings },
)

export const LazyServerSettings = serverSettingsLazy.Component

export function preloadServerSettings(): void {
  if (isDataSaverEnabled()) return
  void serverSettingsLazy.preload().catch(() => undefined)
}
