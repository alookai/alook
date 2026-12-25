"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"

const userSettingsLazy = createPreloadableLazy(
  () => import("./user-settings").then((m) => m.UserSettings),
  undefined,
  { label: "settings" },
)

export const LazyUserSettings = userSettingsLazy.Component

export function preloadUserSettings(): void {
  if (isDataSaverEnabled()) return
  void userSettingsLazy.preload().catch(() => undefined)
}
