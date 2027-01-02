import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ACTIVE_LOCALES,
  BASE_LOCALE,
  LOCALE_COOKIE_NAME,
  LOCALE_ENDONYMS,
  buildClientShellDictBootstrapScript,
  buildLocaleBootstrapScript,
  buildLocaleCookieHeader,
  evaluateClientLocaleBootstrap,
  getBuildTimeLocale,
  getDocumentSsrLocale,
  isAuthNegotiatedPath,
  isClientShellPath,
  isLocalePreference,
  isSupportedLocale,
  normalizeLocaleTag,
  parseLocaleCookie,
  resolveLocaleFromAcceptLanguage,
  resolveLocaleFromLanguages,
  resolveRequestLocale,
  subscribeLocalePreference,
  toAnalyticsLocaleSlug,
} from "./locale"

describe("i18n locale resolver", () => {
  const originalBuildLocale = process.env.ALOOK_BUILD_LOCALE

  afterEach(() => {
    if (originalBuildLocale === undefined) {
      delete process.env.ALOOK_BUILD_LOCALE
    } else {
      process.env.ALOOK_BUILD_LOCALE = originalBuildLocale
    }
  })

  it("maps BCP-47 variants across all 5 supported locales while clamping negotiation to active locales", () => {
    for (const tag of ["zh", "zh-CN", "zh-cn", "zh_CN", "zh-SG", "zh-Hans", "zh-Hans-CN", "zh-Hans-SG", "zh-chs"]) {
      expect(normalizeLocaleTag(tag), tag).toBe("zh-CN")
    }
    for (const tag of ["zh-TW", "zh-HK", "zh-MO", "zh-CHT", "zh-cht", "zh-Hant", "zh-Hant-TW", "zh-Hant-HK"]) {
      expect(normalizeLocaleTag(tag), tag).toBe("zh-TW")
    }
    expect(ACTIVE_LOCALES).toContain("en")
    expect(ACTIVE_LOCALES).toContain("zh-CN")
    for (const tag of ["ja", "ja-JP", "JA_jp"]) {
      expect(normalizeLocaleTag(tag), tag).toBe("ja")
    }
    for (const tag of ["ko", "ko-KR", "KO_kr"]) {
      expect(normalizeLocaleTag(tag), tag).toBe("ko")
    }
    for (const tag of ["en", "en-US", "en_GB", "EN-au"]) {
      expect(normalizeLocaleTag(tag), tag).toBe("en")
    }
    for (const tag of ["fr-FR", "de-DE", "", "   "]) {
      expect(normalizeLocaleTag(tag), tag).toBeNull()
    }
    expect(normalizeLocaleTag(null)).toBeNull()
    expect(normalizeLocaleTag(123)).toBeNull()
    expect(isSupportedLocale("en")).toBe(true)
    expect(isSupportedLocale("zh-CN")).toBe(true)
    expect(isSupportedLocale("zh-TW")).toBe(true)
    expect(isSupportedLocale("ja")).toBe(true)
    expect(isSupportedLocale("ko")).toBe(true)
    expect(isSupportedLocale("fr")).toBe(false)
    expect(isLocalePreference("auto")).toBe(true)
    expect(isLocalePreference("zh-CN")).toBe(true)
    expect(isLocalePreference("ja")).toBe(true)
    expect(isLocalePreference("de")).toBe(false)
    expect(LOCALE_ENDONYMS.auto).toBe("Auto")
    expect(LOCALE_ENDONYMS.en).toBe("English")
    expect(LOCALE_ENDONYMS["zh-CN"]).toBe("\u7b80\u4f53\u4e2d\u6587")
    expect(LOCALE_ENDONYMS["zh-TW"]).toBe("\u7e41\u9ad4\u4e2d\u6587")
    expect(LOCALE_ENDONYMS.ja).toBe("\u65e5\u672c\u8a9e")
    expect(LOCALE_ENDONYMS.ko).toBe("\ud55c\uad6d\uc5b4")
  })

  it("parses alook_locale cookies and negotiates Accept-Language with q-values", () => {
    expect(parseLocaleCookie(null)).toBeNull()
    expect(parseLocaleCookie("theme=dark; alook_locale=zh-CN; other=1")).toBe("zh-CN")
    expect(parseLocaleCookie("alook_locale=zh%2DCN")).toBe("zh-CN")
    expect(parseLocaleCookie("alook_locale=%E0%A4%A")).toBeNull()
    expect(parseLocaleCookie("alook_locale=fr-FR")).toBeNull()
    expect(parseLocaleCookie("broken-pair; alook_locale=en")).toBe("en")

    expect(resolveLocaleFromAcceptLanguage("zh-Hans-CN,zh;q=0.9,en;q=0.8")).toBe("zh-CN")
    expect(resolveLocaleFromAcceptLanguage("zh-TW,zh-HK;q=0.9,en-US;q=0.8")).toBe("zh-TW")
    expect(resolveLocaleFromAcceptLanguage("zh-TW,zh-HK;q=0.9,en-US;q=0.8", ["en", "zh-CN"])).toBe("en")
    expect(resolveLocaleFromAcceptLanguage("zh-TW,zh-HK;q=0.9,en-US;q=0.8", ["en", "zh-CN", "zh-TW"])).toBe("zh-TW")
    expect(resolveLocaleFromAcceptLanguage("ja-JP,en;q=0.8", ["en", "zh-CN", "ja"])).toBe("ja")
    expect(resolveLocaleFromAcceptLanguage("ko-KR,en;q=0.8", ["en", "zh-CN", "ko"])).toBe("ko")
    expect(resolveLocaleFromAcceptLanguage("zh-CN;q=0,en;q=0.5")).toBe("en")
    expect(resolveLocaleFromAcceptLanguage("zh-SG;q=invalid,en;q=0.5")).toBe("en")
    expect(resolveLocaleFromAcceptLanguage("fr-FR,de-DE;q=0.8")).toBeNull()
    expect(resolveLocaleFromAcceptLanguage("zh-CN", ["en"])).toBeNull()
    expect(resolveLocaleFromAcceptLanguage(null)).toBeNull()

    expect(resolveLocaleFromLanguages(["zh-Hant-TW", "zh-SG", "en-US"])).toBe("zh-TW")
    expect(resolveLocaleFromLanguages(["zh-Hant-TW", "zh-SG", "en-US"], ["en", "zh-CN"])).toBe("zh-CN")
    expect(resolveLocaleFromLanguages(["fr-FR"], ["en", "zh-CN"])).toBeNull()
    expect(resolveLocaleFromLanguages([])).toBeNull()
  })

  it("resolves request locale with cookie precedence over Accept-Language and clamps to active locales", () => {
    const fromCookie = resolveRequestLocale(
      new Headers({
        cookie: `${LOCALE_COOKIE_NAME}=zh-CN`,
        "accept-language": "en-US,en;q=0.9",
      }),
    )
    expect(fromCookie).toEqual({ locale: "zh-CN", source: "cookie", hasExplicitCookie: true })

    const clamped = resolveRequestLocale(
      new Headers({ cookie: `${LOCALE_COOKIE_NAME}=zh-CN` }),
      ["en"],
    )
    expect(clamped).toEqual({ locale: "en", source: "cookie", hasExplicitCookie: true })

    const fromHeader = resolveRequestLocale(
      new Headers({ "accept-language": "zh-SG,en;q=0.7" }),
    )
    expect(fromHeader).toEqual({ locale: "zh-CN", source: "accept_language", hasExplicitCookie: false })

    const fallback = resolveRequestLocale(new Headers({ "accept-language": "fr-FR" }))
    expect(fallback).toEqual({ locale: BASE_LOCALE, source: "default", hasExplicitCookie: false })
  })

  it("handles build-time locale, client shell paths, cookie headers, and analytics slugs", () => {
    delete process.env.ALOOK_BUILD_LOCALE
    expect(getBuildTimeLocale()).toBe("en")
    process.env.ALOOK_BUILD_LOCALE = "zh-CN"
    expect(getBuildTimeLocale()).toBe("zh-CN")
    process.env.ALOOK_BUILD_LOCALE = "fr"
    expect(getBuildTimeLocale()).toBe("en")

    expect(isClientShellPath("/c")).toBe(true)
    expect(isClientShellPath("/c/channels/s1/c1")).toBe(true)
    expect(isClientShellPath("/d/token")).toBe(true)
    expect(isClientShellPath("/pricing")).toBe(false)
    expect(isAuthNegotiatedPath("/sign-in")).toBe(true)
    expect(isAuthNegotiatedPath("/sign-in/mobile")).toBe(true)
    expect(isAuthNegotiatedPath("/pricing")).toBe(false)

    expect(toAnalyticsLocaleSlug("auto")).toBe("auto")
    expect(toAnalyticsLocaleSlug("en")).toBe("en")
    expect(toAnalyticsLocaleSlug("zh-CN")).toBe("zh-cn")
    expect(toAnalyticsLocaleSlug("zh-TW")).toBe("zh-tw")
    expect(toAnalyticsLocaleSlug("ja")).toBe("ja")
    expect(toAnalyticsLocaleSlug("ko")).toBe("ko")

    expect(buildClientShellDictBootstrapScript({})).toBe("")
    expect(buildClientShellDictBootstrapScript({ en: "/_next/static/i18n/en.0123456789ab.js" })).toBe("")
    const shellDictScript = buildClientShellDictBootstrapScript({
      "zh-CN": "/_next/static/i18n/zh-CN.0123456789ab.js",
    })
    expect(shellDictScript).toContain("__ALOOK_LOCALE_DICT_READY__")
    expect(shellDictScript).toContain("__ALOOK_LOCALE_DICT_FAILED__")
    expect(shellDictScript).toContain("dict_load_failed")
    expect(shellDictScript).toContain("/_next/static/i18n/zh-CN.0123456789ab.js")
    expect(getDocumentSsrLocale()).toBe("en")

    expect(buildLocaleCookieHeader("zh-CN", true)).toContain("alook_locale=zh-CN")
    expect(buildLocaleCookieHeader("zh-CN", true)).toContain("Secure")
    expect(buildLocaleCookieHeader(null, false)).toContain("Max-Age=0")
    expect(buildLocaleCookieHeader(null, false)).not.toContain("Secure")
    expect(buildLocaleBootstrapScript("en")).toContain("data-alook-ssr-locale")
    expect(buildLocaleBootstrapScript("zh-CN", ["en"])).toContain('d.lang="zh-Hans"')
    expect(buildLocaleBootstrapScript("en", ["en"])).toContain("data-alook-ssr-locale")
    expect(buildLocaleBootstrapScript("en", ["en"]).length).toBeLessThan(280)
  })

  it("locks public SEO routes to URL ssrLocale while preventing reload loops on /sign-in", () => {
    const reload = vi.fn()

    // 1. Client shell (/c) applies desired locale directly without reload.
    const shell = evaluateClientLocaleBootstrap({
      ssrLocale: "en",
      pathname: "/c/me",
      activeLocales: ["en", "zh-CN"],
      cookieHeader: "",
      writeCookie: () => {},
      readCookie: () => "",
      readLocalStorage: () => "zh-CN",
      readSessionGuard: () => null,
      writeSessionGuard: () => {},
      languages: ["en-US"],
      isHttps: true,
      reload,
    })
    expect(shell.runtimeLocale).toBe("zh-CN")
    expect(shell.didReload).toBe(false)
    expect(shell.bootRecord.outcome).toBe("ok")

    // 2. Public SEO routes stay locked to URL ssrLocale even when cookie/storage/navigator differ.
    const publicLocked = evaluateClientLocaleBootstrap({
      ssrLocale: "en",
      pathname: "/pricing",
      activeLocales: ["en", "zh-CN"],
      cookieHeader: "alook_locale=zh-CN",
      writeCookie: () => {},
      readCookie: () => "alook_locale=zh-CN",
      readLocalStorage: () => "zh-CN",
      readSessionGuard: () => null,
      writeSessionGuard: () => {},
      languages: ["zh-Hans-CN"],
      isHttps: true,
      reload,
    })
    expect(publicLocked).toEqual({
      runtimeLocale: "en",
      didReload: false,
      bootRecord: {
        locale: "en",
        desired: "en",
        source: "url",
        outcome: "ok",
      },
    })
    expect(reload).not.toHaveBeenCalled()

    // 3. Negotiated /sign-in page matching cookie hydrates cleanly.
    const matched = evaluateClientLocaleBootstrap({
      ssrLocale: "zh-CN",
      pathname: "/sign-in",
      activeLocales: ["en", "zh-CN"],
      cookieHeader: "alook_locale=zh-CN",
      writeCookie: () => {},
      readCookie: () => "alook_locale=zh-CN",
      readLocalStorage: () => null,
      readSessionGuard: () => null,
      writeSessionGuard: () => {},
      languages: ["en-US"],
      isHttps: true,
      reload,
    })
    expect(matched.runtimeLocale).toBe("zh-CN")
    expect(matched.didReload).toBe(false)
    expect(matched.bootRecord.outcome).toBe("ok")

    // 4. Explicit localStorage override on /sign-in with writable cookie triggers at most 1 reload.
    let cookieStore = ""
    let guardStore: string | null = null
    const firstSync = evaluateClientLocaleBootstrap({
      ssrLocale: "en",
      pathname: "/sign-in",
      activeLocales: ["en", "zh-CN"],
      cookieHeader: "",
      writeCookie: (val) => { cookieStore = val },
      readCookie: () => cookieStore,
      readLocalStorage: () => "zh-CN",
      readSessionGuard: () => guardStore,
      writeSessionGuard: (val) => { guardStore = val },
      languages: ["en-US"],
      isHttps: true,
      reload,
    })
    expect(firstSync.didReload).toBe(true)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(guardStore).toBe("en->zh-CN")

    // Second pass with guard already set does not reload again.
    const guardedSecond = evaluateClientLocaleBootstrap({
      ssrLocale: "en",
      pathname: "/sign-in",
      activeLocales: ["en", "zh-CN"],
      cookieHeader: "",
      writeCookie: (val) => { cookieStore = val },
      readCookie: () => cookieStore,
      readLocalStorage: () => "zh-CN",
      readSessionGuard: () => guardStore,
      writeSessionGuard: (val) => { guardStore = val },
      languages: ["en-US"],
      isHttps: true,
      reload,
    })
    expect(guardedSecond.didReload).toBe(false)
    expect(guardedSecond.runtimeLocale).toBe("en")
    expect(guardedSecond.bootRecord.errorCode).toBe("ssr_cookie_drift")
    expect(reload).toHaveBeenCalledTimes(1)

    // 5. Cookie-blocked browser on /sign-in: 0 reloads, hydrates safely with ssrLocale.
    const blocked = evaluateClientLocaleBootstrap({
      ssrLocale: "en",
      pathname: "/sign-in/mobile",
      activeLocales: ["en", "zh-CN"],
      cookieHeader: "",
      writeCookie: () => {},
      readCookie: () => "",
      readLocalStorage: () => "zh-CN",
      readSessionGuard: () => null,
      writeSessionGuard: () => {},
      languages: ["zh-Hans-CN"],
      isHttps: true,
      reload,
    })
    expect(blocked.didReload).toBe(false)
    expect(blocked.runtimeLocale).toBe("en")
    expect(blocked.bootRecord).toEqual({
      locale: "en",
      desired: "zh-CN",
      source: "local_storage",
      outcome: "error",
      errorCode: "cookie_blocked",
    })
    expect(reload).toHaveBeenCalledTimes(1)

    // 6. Cookie setter throws on /sign-in: caught cleanly, 0 reloads.
    const throwingCookie = evaluateClientLocaleBootstrap({
      ssrLocale: "en",
      pathname: "/sign-in",
      activeLocales: ["en", "zh-CN"],
      cookieHeader: "",
      writeCookie: () => { throw new Error("SecurityError") },
      readCookie: () => "",
      readLocalStorage: () => "zh-CN",
      readSessionGuard: () => null,
      writeSessionGuard: () => {},
      languages: ["zh-Hans-CN"],
      isHttps: true,
      reload,
    })
    expect(throwingCookie.didReload).toBe(false)
    expect(throwingCookie.bootRecord.errorCode).toBe("cookie_blocked")

    // 7. Auto-detected navigator mismatch on /sign-in without localStorage does not reload.
    const navMismatch = evaluateClientLocaleBootstrap({
      ssrLocale: "en",
      pathname: "/sign-in",
      activeLocales: ["en", "zh-CN"],
      cookieHeader: "",
      writeCookie: () => {},
      readCookie: () => "",
      readLocalStorage: () => null,
      readSessionGuard: () => null,
      writeSessionGuard: () => {},
      languages: ["zh-Hans"],
      isHttps: true,
      reload,
    })
    expect(navMismatch.didReload).toBe(false)
    expect(navMismatch.runtimeLocale).toBe("en")
    expect(navMismatch.bootRecord.source).toBe("navigator")
    expect(navMismatch.bootRecord.errorCode).toBe("ssr_cookie_drift")
  })

  it("returns a safe no-op unsubscribe for subscribeLocalePreference outside a browser window", () => {
    const unsubscribe = subscribeLocalePreference(() => {})
    expect(typeof unsubscribe).toBe("function")
    expect(() => unsubscribe()).not.toThrow()
  })
})
