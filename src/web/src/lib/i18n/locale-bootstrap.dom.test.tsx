import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import {
  reportLocaleBootTelemetry,
  resetLocaleBootTelemetryForTests,
} from "./boot-telemetry"
import {
  LOCALE_STORAGE_KEY,
  SSR_LOCALE_ATTR,
  applyLocalePreference,
  buildClientShellDictBootstrapScript,
  buildLocaleBootstrapScript,
  getDocumentSsrLocale,
  normalizeLocaleTag,
  readStoredLocalePreference,
  type LocaleBootRecord,
} from "./locale"
import { isLocaleDictReadySync, useLocaleDictReady } from "./locale-dict-client"

interface BootWindow extends Window {
  __ALOOK_LOCALE__?: string
  __ALOOK_LOCALE_BOOT__?: LocaleBootRecord
  __ALOOK_LOCALE_DICT_LOCALE__?: string
  __ALOOK_LOCALE_DICT_READY__?: Promise<void>
  __ALOOK_LOCALE_DICT_FAILED__?: number | boolean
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
    delete (window as BootWindow).__ALOOK_LOCALE_DICT_LOCALE__
    delete (window as BootWindow).__ALOOK_LOCALE_DICT_READY__
    delete (window as BootWindow).__ALOOK_LOCALE_DICT_FAILED__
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
        pathname: "/sign-in",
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

      // Public SEO pages lock runtimeLocale to ssrLocale with source="url" and BCP-47 lang.
      Object.defineProperty(window, "location", {
        configurable: true,
        value: {
          pathname: "/zh-tw/pricing",
          protocol: "https:",
          reload: reloadSpy,
        },
      })
      new Function(buildLocaleBootstrapScript("zh-TW", ["en", "zh-CN", "zh-TW", "ja", "ko"]))()
      expect(reloadSpy).not.toHaveBeenCalled()
      expect(document.documentElement.getAttribute(SSR_LOCALE_ATTR)).toBe("zh-TW")
      expect(document.documentElement.lang).toBe("zh-Hant")
      expect((window as BootWindow).__ALOOK_LOCALE__).toBe("zh-TW")
      expect((window as BootWindow).__ALOOK_LOCALE_BOOT__).toEqual({
        locale: "zh-TW",
        desired: "zh-TW",
        source: "url",
        outcome: "ok",
      })

      // Restore en bootstrap before hydrating English SSR fixture below.
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { pathname: "/sign-in", protocol: "https:", reload: reloadSpy },
      })
      new Function(script)()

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

  it("reports N-locale boot telemetry slugs (zh-tw, ja, ko) cleanly", () => {
    for (const [locale, expectedSlug] of [
      ["zh-TW", "zh-tw"],
      ["ja", "ja"],
      ["ko", "ko"],
    ] as const) {
      resetLocaleBootTelemetryForTests()
      ;(window as BootWindow).__ALOOK_LOCALE_BOOT__ = {
        locale,
        desired: locale,
        source: "navigator",
        outcome: "ok",
      }
      const events: Array<Record<string, unknown>> = []
      const res = reportLocaleBootTelemetry((event) => {
        expect(parseAnalyticsEvent(event)).not.toBeNull()
        events.push(event)
      })
      expect(res?.locale).toBe(locale)
      expect(events).toHaveLength(1)
      expect(events[0]?.target).toBe(expectedSlug)
    }
  })

  it("loads client-shell dict script on SW en shell and resolves useLocaleDictReady on load or error", async () => {
    const win = window as BootWindow
    document.documentElement.setAttribute(SSR_LOCALE_ATTR, "zh-CN")
    expect(getDocumentSsrLocale()).toBe("zh-CN")
    document.documentElement.setAttribute(SSR_LOCALE_ATTR, "en")
    expect(getDocumentSsrLocale()).toBe("en")

    // 1. Synchronous ready on en or when dict already loaded.
    win.__ALOOK_LOCALE__ = "en"
    expect(isLocaleDictReadySync()).toBe(true)
    win.__ALOOK_LOCALE__ = "zh-CN"
    win.__ALOOK_LOCALE_DICT_LOCALE__ = "zh-CN"
    expect(isLocaleDictReadySync()).toBe(true)

    // 2. Client-shell dict bootstrap skips injection when dict already loaded.
    const dictUrl = "/_next/static/i18n/zh-CN.0123456789ab.js"
    const shellScript = buildClientShellDictBootstrapScript({ "zh-CN": dictUrl })
    new Function(shellScript)()
    expect(win.__ALOOK_LOCALE_DICT_READY__).toBeUndefined()

    // 3. SW-cached en shell for zh-CN user: injects <script> and gates useLocaleDictReady until onload/onerror.
    delete win.__ALOOK_LOCALE_DICT_LOCALE__
    new Function(shellScript)()
    expect(win.__ALOOK_LOCALE_DICT_READY__).toBeInstanceOf(Promise)
    expect(isLocaleDictReadySync()).toBe(false)

    const injected = document.head.querySelector<HTMLScriptElement>(`script[src="${dictUrl}"]`)
    expect(injected).not.toBeNull()

    function DictGateProbe() {
      const ready = useLocaleDictReady()
      return <span data-ready={String(ready)}>{ready ? "ready" : "pending"}</span>
    }

    const view = render(<DictGateProbe />)
    expect(view.container.textContent).toBe("pending")

    await act(async () => {
      injected!.onerror?.(new Event("error"))
      await win.__ALOOK_LOCALE_DICT_READY__
    })
    expect(view.container.textContent).toBe("ready")
    expect(win.__ALOOK_LOCALE_DICT_FAILED__).toBe(1)

    // 4. Already-failed dict script emits dict_load_failed synchronously on reportLocaleBootTelemetry.
    resetLocaleBootTelemetryForTests()
    win.__ALOOK_LOCALE_BOOT__ = {
      locale: "zh-CN",
      desired: "zh-CN",
      source: "cookie",
      outcome: "ok",
    }
    const syncFailedEvents: Array<Record<string, unknown>> = []
    reportLocaleBootTelemetry((event) => {
      expect(parseAnalyticsEvent(event)).not.toBeNull()
      syncFailedEvents.push(event)
    })
    expect(syncFailedEvents).toEqual([
      expect.objectContaining({
        kind: "operation",
        name: "i18n.boot_locale",
        surface: "web_boot",
        target: "zh-cn",
        entrySource: "cookie",
        outcome: "error",
        errorCode: "dict_load_failed",
      }),
    ])

    view.unmount()
    injected?.remove()

    // 5. Pending dict script when reportLocaleBootTelemetry runs: defers single emit until onerror.
    resetLocaleBootTelemetryForTests()
    delete win.__ALOOK_LOCALE_DICT_FAILED__
    delete win.__ALOOK_LOCALE_DICT_LOCALE__
    win.__ALOOK_LOCALE__ = "ja"
    win.__ALOOK_LOCALE_BOOT__ = {
      locale: "ja",
      desired: "ja",
      source: "navigator",
      outcome: "ok",
    }
    const jaUrl = "/_next/static/i18n/ja.abcdef012345.js"
    new Function(buildClientShellDictBootstrapScript({ ja: jaUrl }))()
    const jaScript = document.head.querySelector<HTMLScriptElement>(`script[src="${jaUrl}"]`)
    expect(jaScript).not.toBeNull()
    const deferredErrEvents: Array<Record<string, unknown>> = []
    const firstPending = reportLocaleBootTelemetry((event) => {
      expect(parseAnalyticsEvent(event)).not.toBeNull()
      deferredErrEvents.push(event)
    })
    const duplicatePending = reportLocaleBootTelemetry((event) => deferredErrEvents.push(event))
    expect(firstPending?.locale).toBe("ja")
    expect(duplicatePending).toBeNull()
    expect(deferredErrEvents).toHaveLength(0)

    const pendingErrPromise = win.__ALOOK_LOCALE_DICT_READY__
    jaScript!.onerror?.(new Event("error"))
    await pendingErrPromise
    await Promise.resolve()
    expect(deferredErrEvents).toEqual([
      expect.objectContaining({
        kind: "operation",
        name: "i18n.boot_locale",
        surface: "web_boot",
        target: "ja",
        entrySource: "navigator",
        outcome: "error",
        errorCode: "dict_load_failed",
      }),
    ])
    jaScript?.remove()

    // 6. Pending dict script resolving via onload emits single ok event with zero errorCode.
    resetLocaleBootTelemetryForTests()
    delete win.__ALOOK_LOCALE_DICT_FAILED__
    delete win.__ALOOK_LOCALE_DICT_LOCALE__
    win.__ALOOK_LOCALE__ = "ko"
    win.__ALOOK_LOCALE_BOOT__ = {
      locale: "ko",
      desired: "ko",
      source: "local_storage",
      outcome: "ok",
    }
    const koUrl = "/_next/static/i18n/ko.123456abcdef.js"
    new Function(buildClientShellDictBootstrapScript({ ko: koUrl }))()
    const koScript = document.head.querySelector<HTMLScriptElement>(`script[src="${koUrl}"]`)
    expect(koScript).not.toBeNull()
    const deferredOkEvents: Array<Record<string, unknown>> = []
    reportLocaleBootTelemetry((event) => {
      expect(parseAnalyticsEvent(event)).not.toBeNull()
      deferredOkEvents.push(event)
    })
    const pendingOkPromise = win.__ALOOK_LOCALE_DICT_READY__
    koScript!.onload?.(new Event("load"))
    await pendingOkPromise
    await Promise.resolve()
    expect(deferredOkEvents).toEqual([
      {
        kind: "operation",
        name: "i18n.boot_locale",
        surface: "web_boot",
        target: "ko",
        entrySource: "local_storage",
        outcome: "ok",
      },
    ])
    koScript?.remove()
  })

  it("matches Safari BCP-47 tags consistently in inline bootstrap and normalizeLocaleTag", () => {
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => "",
      set: () => {},
    })
    const origLocation = window.location
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { pathname: "/c", protocol: "https:", reload: vi.fn() },
    })

    const allActive = ["en", "zh-CN", "zh-TW", "ja", "ko"] as const
    const cases: ReadonlyArray<readonly [string, "zh-TW" | "zh-CN" | "ja" | "ko" | "en"]> = [
      ["zh-Hant-TW", "zh-TW"],
      ["zh-Hant-HK", "zh-TW"],
      ["zh-CHT", "zh-TW"],
      ["zh-Hans-CN", "zh-CN"],
      ["zh-Hans-SG", "zh-CN"],
      ["ja-JP", "ja"],
      ["ko-KR", "ko"],
      ["en-US", "en"],
    ]

    try {
      const script = buildLocaleBootstrapScript("en", allActive)
      for (const [tag, expected] of cases) {
        expect(normalizeLocaleTag(tag), `normalizeLocaleTag(${tag})`).toBe(expected)
        Object.defineProperty(window.navigator, "languages", {
          configurable: true,
          value: [tag],
        })
        new Function(script)()
        expect((window as BootWindow).__ALOOK_LOCALE__, `bootstrap ${tag}`).toBe(expected)
        expect((window as BootWindow).__ALOOK_LOCALE_BOOT__?.desired, `desired ${tag}`).toBe(
          expected,
        )
        expect((window as BootWindow).__ALOOK_LOCALE_BOOT__?.source, `source ${tag}`).toBe(
          "navigator",
        )
      }
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: origLocation,
      })
    }
  })
})
