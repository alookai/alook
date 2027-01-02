import { notifyAccountStorageReset } from "@/lib/account-storage-reset"
import { mediaCache } from "@/lib/media-cache"
import { clearAnalyticsAccountState } from "@/lib/analytics-foundation"
import { clearFirstTouchAttribution } from "@/lib/first-touch-attribution"
import { clearPendingComposerDrafts } from "./messages/composer-draft"
import { lastCommunityRouteKey } from "./navigation/last-community-route"
import { resetNavigationMemoryCache } from "./navigation/navigation-memory"

export const LOCAL_STORAGE_OWNER_KEY = "community:localStorageOwner"

export type LocalStorageExemptionKind = "device-global" | "pre-auth-cleared"

export interface LocalStorageExemption {
  readonly key: string
  readonly kind: LocalStorageExemptionKind
  readonly reason: string
}

export const LOCAL_STORAGE_EXEMPTIONS = [
  {
    key: "community:desktopSidePaneWidth:v1",
    kind: "device-global",
    reason: "Desktop split side-pane pixel width preference (no account data).",
  },
  {
    key: "react-resizable-panels:community-shell",
    kind: "device-global",
    reason: "Desktop sidebar/main split ratio preference (no account data).",
  },
  {
    key: "alook:qc:invalidation",
    kind: "device-global",
    reason: "Random UUID cross-tab IndexedDB cache invalidation signal (no account data).",
  },
  {
    key: "alook-text-scale",
    kind: "device-global",
    reason: "Device accessibility font-scale preference (no account data).",
  },
  {
    key: "alook-personal-appearance:v1",
    kind: "device-global",
    reason: "Personal theme preference (no account data).",
  },
  {
    key: "alook-locale",
    kind: "device-global",
    reason: "Device UI language preference override (no account data).",
  },
  {
    key: "alook:partner-theme-cache:v1",
    kind: "device-global",
    reason: "Public partner theme token LRU cache (<= 16 packs, <= 64 KiB, no account PII); cleared via Storage.",
  },
  {
    key: "alook:mobile-push-pending-unregister:v1",
    kind: "device-global",
    reason: "Pending device push-token unregistration queue that must survive logout until drained.",
  },
  {
    key: "alook:first-human-message-pending",
    kind: "pre-auth-cleared",
    reason: "Pre-auth signup activation marker; preserves { accountId: null } before login and clears bound or malformed payloads on logout or account switch.",
  },
] as const satisfies readonly LocalStorageExemption[]

type PreAuthClearedKey = Extract<(typeof LOCAL_STORAGE_EXEMPTIONS)[number], { kind: "pre-auth-cleared" }>["key"]

export const ACCOUNT_SCOPED_PREFIXES = [
  "community:lastChannel:",
  "community:lastBotAgent:",
  "community:lastRoute:",
  "community:recentRoutes:",
  "community:collapsedCategories:",
  "community:desktopTabs:",
  "community:desktopDownloadPromptDismissed:",
  "community:desktopOnboardingCompleted:",
  "community:inboxTriageMuted:",
  "community:messageChainFold:",
  "community:railDock:",
  "community:dmMentionGroupMuted:",
  "community:railGentleRemindersDismissed:",
  "community:scheduleView:",
  "c-composer-draft:",
  "alook:work-threads:",
  "alook:message-block-expanded:v1",
  "alook:forum-tag:",
  "alook:daemon-update-check:",
  "alook:daemon-update-collapsed:",
  "alook:desktop-auto-restart-suppressed:",
  "alook-server-theme-mode-overrides",
  "alook-server-theme-opt-outs",
  "alook:native-system-notification:conversation-dismissals",
  "alook:web-notifications:enabled:v1:",
  "alook:first-touch-v1",
  "alook:wae-dau:",
  "alook:genui-reply:",
  "alook:owner-device-cert-present:",
  "alook:owner-account-protection:",
] as const

const ACCOUNT_SCOPED_SESSION_PREFIXES = [
  "c-forum-title:",
  "alook:community:",
  "alook:native-system-notification:",
] as const

function clearBoundFirstHumanMessageActivation(storage: Storage, key: string): void {
  const raw = storage.getItem(key)
  if (raw === null) return
  try {
    const parsed = JSON.parse(raw) as { accountId?: unknown } | null
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.accountId === null) {
      return
    }
  } catch {
    // Malformed payload: fall through and remove.
  }
  storage.removeItem(key)
}

const PRE_AUTH_CLEARED_HANDLERS: Readonly<Record<PreAuthClearedKey, (storage: Storage, key: string) => void>> = {
  "alook:first-human-message-pending": clearBoundFirstHumanMessageActivation,
}

function removeKeysByPrefixes(storage: Storage, prefixes: readonly string[]): void {
  if (typeof storage.length !== "number" || typeof storage.key !== "function") return
  const keysToRemove: string[] = []
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i)
    if (key && prefixes.some((prefix) => key.startsWith(prefix))) {
      keysToRemove.push(key)
    }
  }
  for (const key of keysToRemove) {
    storage.removeItem(key)
  }
}

function readLocalStorage(): Storage | null {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return null
  return localStorage
}

function readSessionStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || typeof sessionStorage === "undefined") return null
    return sessionStorage
  } catch {
    return null
  }
}

export function clearAccountLocalStorage(accountId?: string | null): void {
  clearPendingComposerDrafts()
  clearFirstTouchAttribution()
  const storage = readLocalStorage()
  const session = readSessionStorage()
  if (!storage && !session) return
  if (storage) {
    try {
      removeKeysByPrefixes(storage, ACCOUNT_SCOPED_PREFIXES)
      for (const [key, clear] of Object.entries(PRE_AUTH_CLEARED_HANDLERS)) {
        clear(storage, key)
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
  }
  if (session) {
    try {
      removeKeysByPrefixes(session, ACCOUNT_SCOPED_SESSION_PREFIXES)
    } catch {
      // Best-effort cleanup; privacy mode or restricted storage must never throw.
    }
  }
  clearAnalyticsAccountState()
  resetNavigationMemoryCache()
  try {
    if (typeof indexedDB !== "undefined") indexedDB.deleteDatabase("alook-owner-device-auth")
  } catch {
    // Best-effort cold-tab cleanup of dedicated owner device auth DB.
  }
  notifyAccountStorageReset()
}

export function bindAccountLocalStorageOwner(accountId: string | null): void {
  if (!accountId) return
  const storage = readLocalStorage()
  if (!storage) return
  try {
    const previousOwner = storage.getItem(LOCAL_STORAGE_OWNER_KEY)
    if (previousOwner && previousOwner !== accountId) {
      clearAccountLocalStorage(previousOwner)
      void mediaCache.clearAccount(previousOwner)
    }
    storage.setItem(LOCAL_STORAGE_OWNER_KEY, accountId)
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}
