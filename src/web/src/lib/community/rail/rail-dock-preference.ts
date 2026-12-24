import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"

const RAIL_DOCK_PREFERENCE_STORAGE_PREFIX = "community:railDock:"
export const RAIL_DOCK_PREFERENCE_CHANGE_EVENT = "alook:rail-dock-preference-change"

export const RAIL_DOCK_TID = {
  lowerSection: "community-server-rail-lower-section",
  lowerCustomize: "community-server-rail-lower-customize",
  statusDock: "community-server-rail-status-dock",
  dockMenu: "community-server-rail-dock-menu",
  tasks: "community-server-rail-tasks",
  tasksPopover: "community-server-rail-tasks-popover",
  tasksClose: "community-server-rail-tasks-close",
} as const

const DEFAULT_ACCOUNT_SCOPE = "default"

export type RailDockPreference = {
  readonly showCombo: boolean
  readonly showTasks: boolean
}

const PREF_BOTH_ON: RailDockPreference = Object.freeze({ showCombo: true, showTasks: true })
const PREF_TASKS_ONLY: RailDockPreference = Object.freeze({ showCombo: false, showTasks: true })
const PREF_COMBO_ONLY: RailDockPreference = Object.freeze({ showCombo: true, showTasks: false })
const PREF_BOTH_OFF: RailDockPreference = Object.freeze({ showCombo: false, showTasks: false })

export const DEFAULT_RAIL_DOCK_PREFERENCE: RailDockPreference = PREF_BOTH_ON

const memoryCache = new Map<string, RailDockPreference>()

function internPreference(showCombo: boolean, showTasks: boolean): RailDockPreference {
  if (showCombo && showTasks) return PREF_BOTH_ON
  if (showTasks) return PREF_TASKS_ONLY
  if (showCombo) return PREF_COMBO_ONLY
  return PREF_BOTH_OFF
}

function dispatchPreferenceChange(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event(RAIL_DOCK_PREFERENCE_CHANGE_EVENT))
  }
}

registerAccountStorageResetListener(() => {
  memoryCache.clear()
  dispatchPreferenceChange()
})

export function railDockPreferenceStorageKey(accountId?: string | null): string {
  return `${RAIL_DOCK_PREFERENCE_STORAGE_PREFIX}${accountId || DEFAULT_ACCOUNT_SCOPE}`
}

function parseStoredPreference(value: string | null | undefined): RailDockPreference {
  if (!value) return DEFAULT_RAIL_DOCK_PREFERENCE
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== "object") return DEFAULT_RAIL_DOCK_PREFERENCE
    const record = parsed as Record<string, unknown>
    return internPreference(record.showCombo !== false, record.showTasks !== false)
  } catch {
    return DEFAULT_RAIL_DOCK_PREFERENCE
  }
}

export function getRailDockPreference(accountId?: string | null): RailDockPreference {
  const key = railDockPreferenceStorageKey(accountId)
  const cached = memoryCache.get(key)
  if (cached !== undefined) return cached
  if (typeof window === "undefined") return DEFAULT_RAIL_DOCK_PREFERENCE
  let resolved = DEFAULT_RAIL_DOCK_PREFERENCE
  try {
    resolved = parseStoredPreference(window.localStorage.getItem(key))
  } catch {
    resolved = DEFAULT_RAIL_DOCK_PREFERENCE
  }
  memoryCache.set(key, resolved)
  return resolved
}

export function setRailDockPreference(
  patch: Partial<RailDockPreference>,
  accountId?: string | null,
): void {
  const key = railDockPreferenceStorageKey(accountId)
  const current = getRailDockPreference(accountId)
  const next = internPreference(
    patch.showCombo ?? current.showCombo,
    patch.showTasks ?? current.showTasks,
  )
  if (current === next) return
  memoryCache.set(key, next)
  if (typeof window !== "undefined") {
    try {
      if (next === DEFAULT_RAIL_DOCK_PREFERENCE) {
        window.localStorage.removeItem(key)
      } else {
        window.localStorage.setItem(key, JSON.stringify(next))
      }
    } catch {
      // Ignore storage failures in restricted contexts.
    }
    dispatchPreferenceChange()
  }
}

export function syncRailDockPreferenceFromStorage(
  storageKey: string | null,
  newValue: string | null,
): boolean {
  if (storageKey === null) {
    memoryCache.clear()
    return true
  }
  if (!storageKey.startsWith(RAIL_DOCK_PREFERENCE_STORAGE_PREFIX)) return false
  memoryCache.set(storageKey, parseStoredPreference(newValue))
  return true
}
