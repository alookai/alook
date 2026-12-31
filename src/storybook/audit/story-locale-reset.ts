import { getLocale, overwriteGetLocale, setLocale } from "../../web/.cache/paraglide/runtime"

const BASE_STORY_LOCALE = "en"
const LOCALE_COOKIE_NAME = "alook_locale"
const LOCALE_STORAGE_KEY = "alook-locale"
const BRAND_CJK_FONT_LINK_ID = "alook-brand-cjk-font"

const defaultParaglideGetLocale = getLocale

export function resetStoryLocaleState(): void {
  if (typeof document !== "undefined") {
    if (document.documentElement.lang !== BASE_STORY_LOCALE) {
      document.documentElement.lang = BASE_STORY_LOCALE
    }
    try {
      document.cookie = `${LOCALE_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`
    } catch {
      // Opaque origins may disallow cookie writes.
    }
    document.getElementById(BRAND_CJK_FONT_LINK_ID)?.remove()
  }

  delete (globalThis as { __ALOOK_LOCALE__?: unknown }).__ALOOK_LOCALE__

  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(LOCALE_STORAGE_KEY)
    } catch {
      // Restricted storage contexts may throw.
    }
  }

  if (getLocale !== defaultParaglideGetLocale) {
    overwriteGetLocale(defaultParaglideGetLocale)
  }
  if (getLocale() !== BASE_STORY_LOCALE) {
    void setLocale(BASE_STORY_LOCALE)
  }
}
