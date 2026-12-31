"use client"

import { useSyncExternalStore } from "react"
import { BASE_LOCALE } from "./locale"

interface LocaleDictWindow extends Window {
  __ALOOK_LOCALE__?: string
  __ALOOK_LOCALE_DICT_LOCALE__?: string
  __ALOOK_LOCALE_DICT_READY__?: Promise<void>
}

export function isLocaleDictReadySync(): boolean {
  if (typeof window === "undefined") return true
  const win = window as LocaleDictWindow
  const active = win.__ALOOK_LOCALE__
  if (!active || active === BASE_LOCALE) return true
  if (win.__ALOOK_LOCALE_DICT_LOCALE__ === active) return true
  return !win.__ALOOK_LOCALE_DICT_READY__
}

function subscribeLocaleDictReady(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const pending = (window as LocaleDictWindow).__ALOOK_LOCALE_DICT_READY__
  if (!pending) return () => {}
  let active = true
  void pending.finally(() => {
    if (active) onStoreChange()
  })
  return () => {
    active = false
  }
}

/**
 * Resolves synchronously (`true`) on `en`, on Worker-served localized shells, and
 * whenever no client-shell dict script is pending. When the Service Worker serves
 * the single precached `en` shell to a non-`en` user, waits for the `<head>` dict
 * script promise (resolved on both `onload` and `onerror`) so client shells never
 * flash English UI copy.
 */
export function useLocaleDictReady(): boolean {
  return useSyncExternalStore(
    subscribeLocaleDictReady,
    isLocaleDictReadySync,
    () => true,
  )
}
