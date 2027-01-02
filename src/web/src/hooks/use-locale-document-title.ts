"use client"

import { brand_title } from "#paraglide/messages/brand_title"
import { useEffect } from "react"
import {
  BASE_LOCALE,
  readStoredLocalePreference,
  resolveLocaleFromLanguages,
  subscribeLocalePreference,
  toCompiledLocale,
  type SupportedLocale,
} from "@/lib/i18n/locale"
import { toBcp47LangTag } from "@/lib/i18n/public-routes"

function resolveActiveClientLocale(): SupportedLocale {
  const stored = readStoredLocalePreference()
  if (stored !== "auto") return stored
  const nav = typeof navigator !== "undefined"
    ? resolveLocaleFromLanguages(navigator.languages)
    : null
  return nav ?? BASE_LOCALE
}

/**
 * Synchronizes `document.title`, `<html lang>`, and `globalThis.__ALOOK_LOCALE__`
 * with the active locale on client-shell routes (`/c/*`) so Service Worker cached
 * shells, Desktop Tauri shells, and in-app language switches always display the
 * localized document title.
 */
export function syncLocaleDocumentTitle(): void {
  if (typeof document === "undefined") return
  const activeLocale = resolveActiveClientLocale()
  ;(globalThis as { __ALOOK_LOCALE__?: SupportedLocale }).__ALOOK_LOCALE__ = activeLocale
  const htmlLang = toBcp47LangTag(activeLocale)
  if (document.documentElement.lang !== htmlLang) {
    document.documentElement.lang = htmlLang
  }
  const nextTitle = brand_title({}, { locale: toCompiledLocale(activeLocale) })
  if (document.title !== nextTitle) {
    document.title = nextTitle
  }
}

export function useLocaleDocumentTitle(dictReady = true): void {
  useEffect(() => {
    if (!dictReady) return
    syncLocaleDocumentTitle()
    return subscribeLocalePreference(syncLocaleDocumentTitle)
  }, [dictReady])
}
