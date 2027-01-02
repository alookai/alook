import { brand_title } from "#paraglide/messages/brand_title"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import {
  LOCALE_COOKIE_NAME,
  LOCALE_STORAGE_KEY,
  applyLocalePreference,
} from "@/lib/i18n/locale"
import { syncLocaleDocumentTitle, useLocaleDocumentTitle } from "./use-locale-document-title"

function TitleSyncHarness() {
  useLocaleDocumentTitle()
  return null
}

describe("useLocaleDocumentTitle", () => {
  const originalLanguages = Object.getOwnPropertyDescriptor(window.navigator, "languages")

  function resetState() {
    document.cookie = `${LOCALE_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`
    window.localStorage.removeItem(LOCALE_STORAGE_KEY)
    document.documentElement.lang = "en"
    document.title = brand_title({}, { locale: "en" })
    delete (globalThis as { __ALOOK_LOCALE__?: string }).__ALOOK_LOCALE__
    Object.defineProperty(window.navigator, "languages", {
      configurable: true,
      value: ["en-US"],
    })
  }

  beforeEach(resetState)

  afterEach(() => {
    resetState()
    if (originalLanguages) {
      Object.defineProperty(window.navigator, "languages", originalLanguages)
    }
    vi.restoreAllMocks()
  })

  it("syncs document.title on mount from alook_locale cookie and updates live on in-app preference switches", () => {
    const enTitle = brand_title({}, { locale: "en" })
    const zhTitle = brand_title({}, { locale: "zh-CN" })
    expect(zhTitle).not.toBe(enTitle)

    // Simulate a single-shell SW-cached /c document booted with an English <title> while alook_locale=zh-CN is set.
    document.cookie = `${LOCALE_COOKIE_NAME}=zh-CN; Path=/; SameSite=Lax`
    document.title = enTitle
    const view = render(<TitleSyncHarness />)

    expect(document.title).toBe(zhTitle)
    expect(document.documentElement.lang).toBe("zh-Hans")
    expect((globalThis as { __ALOOK_LOCALE__?: string }).__ALOOK_LOCALE__).toBe("zh-CN")

    // Switching to Auto without reload resolves navigator.languages ("en-US") and restores the English title.
    act(() => {
      applyLocalePreference("auto", { reload: false, trackEvent: () => {} })
    })
    expect(document.title).toBe(enTitle)
    expect(document.documentElement.lang).toBe("en")

    // Switching back to zh-CN without reload updates document.title immediately.
    act(() => {
      applyLocalePreference("zh-CN", { reload: false, trackEvent: () => {} })
    })
    expect(document.title).toBe(zhTitle)
    expect(document.documentElement.lang).toBe("zh-Hans")

    view.unmount()
  })

  it("syncs document.title from localStorage (Desktop shell), navigator.languages, and cross-tab storage events", () => {
    const enTitle = brand_title({}, { locale: "en" })
    const zhTitle = brand_title({}, { locale: "zh-CN" })

    // Desktop Tauri shell: preference in localStorage without cookie.
    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN")
    const view = render(<TitleSyncHarness />)
    expect(document.title).toBe(zhTitle)

    // Cross-tab clear falls back to navigator.languages.
    Object.defineProperty(window.navigator, "languages", {
      configurable: true,
      value: ["zh-Hans-CN", "en-US"],
    })
    window.localStorage.removeItem(LOCALE_STORAGE_KEY)
    fireEvent(window, new StorageEvent("storage", { key: LOCALE_STORAGE_KEY, newValue: null }))
    expect(document.title).toBe(zhTitle)

    // Unsupported navigator language falls back to base locale ("en").
    Object.defineProperty(window.navigator, "languages", {
      configurable: true,
      value: ["fr-FR"],
    })
    fireEvent(window, new StorageEvent("storage", { key: null, newValue: null }))
    expect(document.title).toBe(enTitle)

    view.unmount()
  })

  it("is a safe no-op when document is undefined", () => {
    vi.stubGlobal("document", undefined)
    try {
      expect(() => syncLocaleDocumentTitle()).not.toThrow()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
