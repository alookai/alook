"use client"

import { useCallback } from "react"
import { useSelector } from "@tanstack/react-store"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { createCommunityStore, type UserSettingsInitialTab } from "@/stores/community/ui-store"

const ABSENT_UI_STORE = createCommunityStore()

export function useOptionalOpenUserSettings(
  initialTab?: UserSettingsInitialTab,
): (() => void) | undefined {
  const registry = useOptionalCommunityDbRegistry()
  const openUserSettings = useSelector(
    registry?.runtime.ui ?? ABSENT_UI_STORE,
    (state) => state.uiHandlers.openUserSettings,
  )
  const open = useCallback(() => {
    openUserSettings?.(initialTab)
  }, [initialTab, openUserSettings])
  return openUserSettings ? open : undefined
}
