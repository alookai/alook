import { afterEach, describe, expect, it } from "vitest"
import { getLocale, overwriteGetLocale, setLocale } from "../../web/.cache/paraglide/runtime"
import { resetStoryLocaleState } from "./story-locale-reset"

describe("resetStoryLocaleState", () => {
  afterEach(() => {
    resetStoryLocaleState()
  })

  it("clears leaked locale overrides, document lang, cookies, storage, and CJK font link between stories", () => {
    overwriteGetLocale(() => "zh-CN")
    document.documentElement.lang = "zh-CN"
    ;(globalThis as { __ALOOK_LOCALE__?: string }).__ALOOK_LOCALE__ = "zh-CN"
    document.cookie = "alook_locale=zh-CN; Path=/; SameSite=Lax"
    window.localStorage.setItem("alook-locale", "zh-CN")
    const link = document.createElement("link")
    link.id = "alook-brand-cjk-font"
    link.rel = "stylesheet"
    document.head.appendChild(link)

    expect(getLocale()).toBe("zh-CN")

    resetStoryLocaleState()

    expect(getLocale()).toBe("en")
    expect(document.documentElement.lang).toBe("en")
    expect((globalThis as { __ALOOK_LOCALE__?: string }).__ALOOK_LOCALE__).toBeUndefined()
    expect(document.cookie).not.toContain("alook_locale=zh-CN")
    expect(window.localStorage.getItem("alook-locale")).toBeNull()
    expect(document.getElementById("alook-brand-cjk-font")).toBeNull()
  })

  it("resets explicit setLocale overrides back to base English", () => {
    void setLocale("zh-CN")
    expect(getLocale()).toBe("zh-CN")

    resetStoryLocaleState()

    expect(getLocale()).toBe("en")
  })
})
