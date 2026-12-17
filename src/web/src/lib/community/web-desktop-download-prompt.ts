import { useSyncExternalStore } from "react"
import {
  readNavigationMemory,
  subscribeNavigationMemory,
  writeNavigationMemory,
} from "./navigation/navigation-memory"

export const WEB_DESKTOP_DOWNLOAD_PROMPT_DISMISSED_PREFIX = "community:desktopDownloadPromptDismissed:"

export function webDesktopDownloadPromptDismissedKey(accountId: string): string {
  return `${WEB_DESKTOP_DOWNLOAD_PROMPT_DISMISSED_PREFIX}${accountId}`
}

export function isWebDesktopDownloadPromptDismissed(accountId: string): boolean {
  if (!accountId) return true
  return readNavigationMemory(webDesktopDownloadPromptDismissedKey(accountId)) === "1"
}

export function dismissWebDesktopDownloadPrompt(accountId: string): void {
  if (!accountId) return
  writeNavigationMemory(webDesktopDownloadPromptDismissedKey(accountId), "1")
}

export function useWebDesktopDownloadPromptDismissed(accountId: string): boolean {
  return useSyncExternalStore(
    subscribeNavigationMemory,
    () => isWebDesktopDownloadPromptDismissed(accountId),
    () => true,
  )
}
