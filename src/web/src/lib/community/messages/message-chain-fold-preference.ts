import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"

const MESSAGE_CHAIN_FOLD_STORAGE_PREFIX = "community:messageChainFold:"
export const MESSAGE_CHAIN_FOLD_CHANGE_EVENT = "alook:message-chain-fold-change"

const DEFAULT_ACCOUNT_SCOPE = "default"
const memoryCache = new Map<string, boolean>()

function dispatchPreferenceChange(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event(MESSAGE_CHAIN_FOLD_CHANGE_EVENT))
  }
}

registerAccountStorageResetListener(() => {
  memoryCache.clear()
  dispatchPreferenceChange()
})

export function messageChainFoldStorageKey(accountId?: string | null): string {
  return `${MESSAGE_CHAIN_FOLD_STORAGE_PREFIX}${accountId || DEFAULT_ACCOUNT_SCOPE}`
}

function parseStoredEnabled(value: string | null | undefined): boolean {
  return value !== "0" && value !== "false" && value !== "expanded"
}

export function getMessageChainFoldEnabled(accountId?: string | null): boolean {
  const key = messageChainFoldStorageKey(accountId)
  const cached = memoryCache.get(key)
  if (cached !== undefined) return cached
  if (typeof window === "undefined") return true
  let resolved = true
  try {
    resolved = parseStoredEnabled(window.localStorage.getItem(key))
  } catch {
    resolved = true
  }
  memoryCache.set(key, resolved)
  return resolved
}

export function setMessageChainFoldEnabled(enabled: boolean, accountId?: string | null): void {
  const key = messageChainFoldStorageKey(accountId)
  if (memoryCache.get(key) === enabled) return
  memoryCache.set(key, enabled)
  if (typeof window !== "undefined") {
    try {
      if (enabled) window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, "0")
    } catch {
      // Ignore storage failures in restricted contexts.
    }
    dispatchPreferenceChange()
  }
}

export function syncMessageChainFoldFromStorage(storageKey: string | null, newValue: string | null): boolean {
  if (storageKey === null) {
    memoryCache.clear()
    return true
  }
  if (!storageKey.startsWith(MESSAGE_CHAIN_FOLD_STORAGE_PREFIX)) return false
  memoryCache.set(storageKey, parseStoredEnabled(newValue))
  return true
}
