import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  FIRST_TOUCH_ATTRIBUTION_KEY,
  clearFirstTouchAttribution,
  readFirstTouchAttribution,
  recordFirstTouchAttribution,
  syncSignupAttribution,
} from "./first-touch-attribution"

function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() { return store.size },
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    removeItem: (key) => { store.delete(key) },
    setItem: (key, value) => { store.set(key, value) },
  }
}

describe("first-touch-attribution", () => {
  let storage: Storage

  beforeEach(() => {
    storage = createMemoryStorage()
    vi.stubGlobal("window", { localStorage: storage })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("captures sanitized first-touch once, preserves it across navigations, and strips same-origin referrers", () => {
    recordFirstTouchAttribution({
      pathname: "/blog/openclaw/",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=chatgpt&utm_medium=referral&utm_campaign=launch&token=secret"),
      referrer: "https://chatgpt.com/c/private-thread?code=123",
      origin: "https://alook.ai",
    })
    const first = readFirstTouchAttribution()
    expect(first).toEqual({
      firstLandingPage: "/blog/openclaw",
      firstReferrerHost: "chatgpt.com",
      utmSource: "chatgpt",
      utmMedium: "referral",
      utmCampaign: "launch",
      utmContent: null,
      utmTerm: null,
      firstTouchAt: expect.any(String),
    })

    recordFirstTouchAttribution({
      pathname: "/pricing",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=overwrite"),
      referrer: "https://google.com/",
      origin: "https://alook.ai",
    })
    expect(readFirstTouchAttribution()).toEqual(first)
  })

  it("collapses invite links to /c/invite without leaking tokens and ignores private /c routes", () => {
    recordFirstTouchAttribution({
      pathname: "/c/srv_123/ch_456",
      isPublicPath: false,
      referrer: "https://alook.ai/c/me",
      origin: "https://alook.ai",
    })
    expect(readFirstTouchAttribution()).toBeNull()

    recordFirstTouchAttribution({
      pathname: "/c/invite/super-secret-token-xyz",
      isPublicPath: false,
      referrer: "https://x.com/alook_ai/status/123",
      origin: "https://alook.ai",
    })
    expect(readFirstTouchAttribution()).toMatchObject({
      firstLandingPage: "/c/invite",
      firstReferrerHost: "x.com",
    })
    expect(storage.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)).not.toContain("super-secret-token")
  })

  it("clears stored first-touch when consent is denied or native runtime is active", () => {
    recordFirstTouchAttribution({
      pathname: "/",
      isPublicPath: true,
      referrer: "https://github.com/alookai/alook",
      origin: "https://alook.ai",
    })
    expect(readFirstTouchAttribution()?.firstLandingPage).toBe("/")

    recordFirstTouchAttribution({
      pathname: "/download",
      isPublicPath: true,
      referrer: "",
      origin: "https://alook.ai",
      consentDenied: true,
    })
    expect(readFirstTouchAttribution()).toBeNull()

    clearFirstTouchAttribution()
    expect(storage.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)).toBeNull()
  })

  it("posts signup attribution once and clears localStorage on HTTP 200", async () => {
    recordFirstTouchAttribution({
      pathname: "/tools/agents-md-generator",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=google&utm_medium=organic"),
      referrer: "https://www.google.com/search?q=agents+md",
      origin: "https://alook.ai",
    })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchMock)

    await syncSignupAttribution({
      entrySource: "web_landing",
      signupMethod: "google",
    })

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/community/analytics/attribution",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
      }),
    )
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string)
    expect(body).toMatchObject({
      entrySource: "web_landing",
      clientType: "web",
      signupMethod: "google",
      firstLandingPage: "/tools/agents-md-generator",
      firstReferrerHost: "www.google.com",
      utmSource: "google",
      utmMedium: "organic",
    })
    expect(readFirstTouchAttribution()).toBeNull()
  })

  it("omits marketing fields when consent is denied or native desktop signs up", async () => {
    recordFirstTouchAttribution({
      pathname: "/blog/test",
      isPublicPath: true,
      referrer: "https://google.com",
      origin: "https://alook.ai",
    })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchMock)

    await syncSignupAttribution({
      entrySource: "web_landing",
      signupMethod: "email_otp",
      isNative: true,
    })

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string)
    expect(body).toEqual({
      entrySource: "desktop",
      clientType: "desktop",
      signupMethod: "email",
    })
    expect(readFirstTouchAttribution()).toBeNull()
  })
})
