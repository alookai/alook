import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  reportLocaleBootTelemetry,
  resetLocaleBootTelemetryForTests,
} from "./boot-telemetry"
import {
  LOCALE_STORAGE_KEY,
  SSR_LOCALE_ATTR,
  applyLocalePreference,
  buildLocaleBootstrapScript,
  readStoredLocalePreference,
  type LocaleBootRecord,
} from "./locale"

interface BootWindow extends Window {
  __ALOOK_LOCALE__?: string
  __ALOOK_LOCALE_BOOT__?: LocaleBootRecord
}

function SampleLocalizedBanner() {
  const activeLocale = (globalThis as unknown as { __ALOOK_LOCALE__?: string }).__ALOOK_LOCALE__ ?? "en"
  return (
    <section data-testid="localized-banner">
      <h1>{activeLocale === "zh-CN" ? "\u6b22\u8fce" : "Welcome"}</h1>
    </section>
  )
}

describe("i18n pre-hydration bootstrap and cookie-blocked hydration guard", () => {
  const originalCookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, "cookie")

  afterEach(() => {
    if (originalCookieDesc) {
      Object.defineProperty(document, "cookie", originalCookieDesc)
    }
    try {
      window.localStorage.removeItem(LOCALE_STORAGE_KEY)
    } catch {}
    document.documentElement.removeAttribute(SSR_LOCALE_ATTR)
    document.documentElement.lang = "en"
    delete (window as BootWindow).__ALOOK_LOCALE__
    delete (window as BootWindow).__ALOOK_LOCALE_BOOT__
    resetLocaleBootTelemetryForTests()
    vi.restoreAllMocks()
  })

  it("hydrates SSR HTML with zero reload loops and zero React #418/#425 errors when cookies are blocked", () => {
    // Block document.cookie writes (simulates third-party / privacy-hardened browser).
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => "",
      set: () => {},
    })
    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN")
    Object.defineProperty(window.navigator, "languages", {
      configurable: true,
      value: ["zh-Hans-CN", "en-US"],
    })

    const reloadSpy = vi.fn()
    const origLocation = window.location
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        pathname: "/pricing",
        protocol: "https:",
        reload: reloadSpy,
      },
    })

    try {
      // 1. Pre-render SSR HTML in "en".
      ;(globalThis as unknown as { __ALOOK_LOCALE__?: string }).__ALOOK_LOCALE__ = "en"
      const ssrHtml = renderToString(<SampleLocalizedBanner />)
      delete (window as BootWindow).__ALOOK_LOCALE__

      const container = document.createElement("div")
      container.innerHTML = ssrHtml
      document.body.appendChild(container)

      // 2. Execute the actual inline <head> bootstrap script emitted by layout.tsx.
      const script = buildLocaleBootstrapScript("en", ["en", "zh-CN"])
      new Function(script)()

      expect(reloadSpy).not.toHaveBeenCalled()
      expect(document.documentElement.getAttribute(SSR_LOCALE_ATTR)).toBe("en")
      expect(document.documentElement.lang).toBe("en")
      expect((window as BootWindow).__ALOOK_LOCALE__).toBe("en")
      expect((window as BootWindow).__ALOOK_LOCALE_BOOT__).toEqual({
        locale: "en",
        desired: "zh-CN",
        source: "local_storage",
        outcome: "error",
        errorCode: "cookie_blocked",
      })

      // 3. Hydrate with React 19 and assert zero recoverable hydration mismatches (#418/#425).
      const recoverableErrors: unknown[] = []
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      let root: ReturnType<typeof hydrateRoot> | null = null
      act(() => {
        root = hydrateRoot(container, <SampleLocalizedBanner />, {
          onRecoverableError: (err) => recoverableErrors.push(err),
        })
      })
      expect(recoverableErrors).toEqual([])
      expect(consoleErrorSpy).not.toHaveBeenCalled()
      expect(container.textContent).toBe("Welcome")

      act(() => {
        root?.unmount()
      })
      container.remove()
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: origLocation,
      })
    }
  })

  it("persists preference in cookie + localStorage and emits schema-valid 0-PII telemetry", async () => {
    let cookieJar = ""
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => cookieJar,
      set: (val: string) => {
        if (val.includes("Max-Age=0")) {
          cookieJar = ""
        } else {
          cookieJar = val.split(";")[0] ?? ""
        }
      },
    })

    const emitted: Array<Record<string, unknown>> = []
    const reloadPage = vi.fn()

    const switched = applyLocalePreference("zh-CN", {
      reloadPage,
      now: () => 100,
      trackEvent: (event) => {
        expect(parseAnalyticsEvent(event)).not.toBeNull()
        emitted.push(event)
      },
    })
    expect(switched).toEqual({ ok: true, preference: "zh-CN" })
    expect(reloadPage).toHaveBeenCalledTimes(1)
    expect(readStoredLocalePreference()).toBe("zh-CN")
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh-CN")

    const cleared = applyLocalePreference("auto", {
      reload: false,
      now: () => 120,
      trackEvent: (event) => {
        expect(parseAnalyticsEvent(event)).not.toBeNull()
        emitted.push(event)
      },
    })
    expect(cleared).toEqual({ ok: true, preference: "auto" })
    expect(readStoredLocalePreference()).toBe("auto")
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull()

    const invalid = applyLocalePreference("fr-FR", {
      reload: false,
      trackEvent: (event) => {
        expect(parseAnalyticsEvent(event)).not.toBeNull()
        emitted.push(event)
      },
    })
    expect(invalid).toEqual({ ok: false, preference: null, errorCode: "invalid_locale" })

    // Simulate cookie-blocked switch -> reports cookie_write_failed cleanly.
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => "",
      set: () => {},
    })
    const blockedSwitch = applyLocalePreference("zh-CN", {
      reload: false,
      trackEvent: (event) => {
        expect(parseAnalyticsEvent(event)).not.toBeNull()
        emitted.push(event)
      },
    })
    expect(blockedSwitch).toEqual({
      ok: false,
      preference: "zh-CN",
      errorCode: "cookie_write_failed",
    })

    // Boot telemetry emits once per load with schema-valid 0-PII event.
    ;(window as BootWindow).__ALOOK_LOCALE_BOOT__ = {
      locale: "zh-CN",
      desired: "zh-CN",
      source: "cookie",
      outcome: "ok",
    }
    const bootEvents: Array<Record<string, unknown>> = []
    const firstBoot = reportLocaleBootTelemetry((event) => {
      expect(parseAnalyticsEvent(event)).not.toBeNull()
      bootEvents.push(event)
    })
    const secondBoot = reportLocaleBootTelemetry((event) => bootEvents.push(event))
    expect(firstBoot?.locale).toBe("zh-CN")
    expect(secondBoot).toBeNull()
    expect(bootEvents).toHaveLength(1)
    expect(emitted).toHaveLength(4)

    resetLocaleBootTelemetryForTests()
    expect(reportLocaleBootTelemetry()?.locale).toBe("zh-CN")

    // Exercise default analytics-foundation fallback + throwing cookie/storage paths.
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => { throw new Error("blocked") },
      set: () => { throw new Error("blocked") },
    })
    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN")
    expect(readStoredLocalePreference()).toBe("zh-CN")

    const throwingCookieRes = applyLocalePreference("zh-CN", { reload: false })
    expect(throwingCookieRes).toEqual({
      ok: false,
      preference: "zh-CN",
      errorCode: "cookie_write_failed",
    })

    // Working cookie + denied localStorage -> reports storage_denied.
    let jar2 = ""
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => jar2,
      set: (val: string) => { jar2 = val.split(";")[0] ?? "" },
    })
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    const storageDeniedRes = applyLocalePreference("zh-CN", { reload: false })
    expect(storageDeniedRes).toEqual({
      ok: false,
      preference: "zh-CN",
      errorCode: "storage_denied",
    })
    setItemSpy.mockRestore()
    await new Promise((resolveTick) => setTimeout(resolveTick, 25))
  })
})
