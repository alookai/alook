"use client"

import { errors_lazy_target_settings } from "#paraglide/messages/errors_lazy_target_settings"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isDataSaverEnabled } from "@/hooks/use-service-worker-entry-warm"

const userSettingsLazy = createPreloadableLazy(
  () => import("./user-settings").then((m) => m.UserSettings),
  undefined,
  { stage: "settings", displayLabel: errors_lazy_target_settings },
)

export const LazyUserSettings = userSettingsLazy.Component

export function preloadUserSettings(): void {
  if (isDataSaverEnabled()) return
  void userSettingsLazy.preload().catch(() => undefined)
}
