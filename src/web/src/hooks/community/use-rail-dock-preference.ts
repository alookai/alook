"use client"

import { useCallback, useSyncExternalStore } from "react"
import {
  DEFAULT_RAIL_DOCK_PREFERENCE,
  RAIL_DOCK_PREFERENCE_CHANGE_EVENT,
  getRailDockPreference,
  setRailDockPreference,
  syncRailDockPreferenceFromStorage,
  type RailDockPreference,
} from "@/lib/community/rail/rail-dock-preference"

function subscribeRailDockPreference(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (!syncRailDockPreferenceFromStorage(event.key, event.newValue)) return
    onStoreChange()
  }
  window.addEventListener(RAIL_DOCK_PREFERENCE_CHANGE_EVENT, onStoreChange)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(RAIL_DOCK_PREFERENCE_CHANGE_EVENT, onStoreChange)
    window.removeEventListener("storage", onStorage)
  }
}

const getServerSnapshot = (): RailDockPreference => DEFAULT_RAIL_DOCK_PREFERENCE

export function useRailDockPreference(accountId?: string | null) {
  const preference = useSyncExternalStore(
    subscribeRailDockPreference,
    () => getRailDockPreference(accountId),
    getServerSnapshot,
  )
  const setPreference = useCallback(
    (patch: Partial<RailDockPreference>) => {
      setRailDockPreference(patch, accountId)
    },
    [accountId],
  )
  const setShowCombo = useCallback(
    (showCombo: boolean) => {
      setRailDockPreference({ showCombo }, accountId)
    },
    [accountId],
  )
  const setShowTasks = useCallback(
    (showTasks: boolean) => {
      setRailDockPreference({ showTasks }, accountId)
    },
    [accountId],
  )
  return {
    showCombo: preference.showCombo,
    showTasks: preference.showTasks,
    setShowCombo,
    setShowTasks,
    setPreference,
  }
}
