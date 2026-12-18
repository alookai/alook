import { notifyAccountStorageReset } from "@/lib/account-storage-reset"
import { clearPendingComposerDrafts } from "./messages/composer-draft"
import { lastCommunityRouteKey } from "./navigation/last-community-route"
import { resetNavigationMemoryCache } from "./navigation/navigation-memory"
import { runWorkPrefsInvalidateHooks } from "./work/work-lifecycle-hooks"

export const LOCAL_STORAGE_OWNER_KEY = "community:localStorageOwner"

export const ACCOUNT_SCOPED_PREFIXES = [
  "community:lastChannel:",
  "community:lastRoute:",
  "community:recentRoutes:",
  "community:collapsedCategories:",
  "community:desktopTabs:",
  "community:desktopDownloadPromptDismissed:",
  "community:desktopOnboardingCompleted:",
  "community:inboxTriageMuted:",
  "community:railGentleRemindersDismissed:",
  "c-composer-draft:",
  "alook:work-threads:",
  "alook:message-block-expanded:v1",
  "alook:forum-tag:",
  "alook:daemon-update-check:",
  "alook:daemon-update-collapsed:",
  "alook-server-theme-mode-overrides",
  "alook-server-theme-opt-outs",
] as const

function readLocalStorage(): Storage | null {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return null
  return localStorage
}

export function clearAccountLocalStorage(accountId?: string | null): void {
  clearPendingComposerDrafts()
  const storage = readLocalStorage()
  if (!storage) return
  try {
    if (typeof storage.length === "number" && typeof storage.key === "function") {
      const keysToRemove: string[] = []
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i)
        if (!key) continue
        if (ACCOUNT_SCOPED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
          keysToRemove.push(key)
        }
      }
      for (const key of keysToRemove) {
        storage.removeItem(key)
      }
    }
    if (accountId) {
      storage.removeItem(lastCommunityRouteKey(accountId))
      if (storage.getItem(LOCAL_STORAGE_OWNER_KEY) === accountId) {
        storage.removeItem(LOCAL_STORAGE_OWNER_KEY)
      }
    } else {
      storage.removeItem(LOCAL_STORAGE_OWNER_KEY)
    }
  } catch {
    // Best-effort cleanup; privacy mode or restricted storage must never throw.
  }
  resetNavigationMemoryCache()
  runWorkPrefsInvalidateHooks()
  notifyAccountStorageReset()
}

export function bindAccountLocalStorageOwner(accountId: string | null): void {
  if (!accountId) return
  const storage = readLocalStorage()
  if (!storage) return
  let ownerChanged = false
  try {
    const previousOwner = storage.getItem(LOCAL_STORAGE_OWNER_KEY)
    ownerChanged = previousOwner !== accountId
    if (previousOwner && previousOwner !== accountId) {
      clearAccountLocalStorage(previousOwner)
    }
    storage.setItem(LOCAL_STORAGE_OWNER_KEY, accountId)
  } catch {
    // Ignore storage failures in restricted contexts.
  }
  if (ownerChanged) {
    runWorkPrefsInvalidateHooks()
  }
}
