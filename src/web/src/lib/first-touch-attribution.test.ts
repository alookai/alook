import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import {
  FIRST_TOUCH_COOKIE,
  HOST_FIRST_TOUCH_COOKIE,
  extractRawCookieValue,
  parseFirstTouchCookie,
} from "@alook/shared/attribution-validation"
import { COMMUNITY_CONTRACT_HEADER } from "@alook/shared/community-contract"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { postFirstHumanMessage, postSignupAttribution } from "./alook-sdk-keepalive"
import {
  FIRST_TOUCH_ATTRIBUTION_KEY,
  clearFirstTouchAttribution,
  readFirstTouchAttribution,
  recordFirstTouchAttribution,
  syncFirstHumanMessage,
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
  let cookieWrites: string[]
  let activeCookie: string

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-31T14:34:05.686Z"))
    storage = createMemoryStorage()
    cookieWrites = []
    activeCookie = ""
    vi.stubGlobal("window", {
      localStorage: storage,
      location: { protocol: "https:" },
    })
    const doc = {
      get cookie() { return activeCookie },
      set cookie(value: string) {
        cookieWrites.push(value)
        activeCookie = value.includes("Max-Age=0") ? "" : value.split(";", 1)[0]!
      },
    }
    vi.stubGlobal("document", doc)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("captures sanitized first-touch once, preserves it across navigations, and rejects internal/IP/single-label referrers", () => {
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

    for (const badRef of ["https://www.alook.ai/blog", "https://localhost:3000/", "http://127.0.0.1/"]) {
      clearFirstTouchAttribution()
      recordFirstTouchAttribution({
        pathname: "/pricing/",
        isPublicPath: true,
        referrer: badRef,
        origin: "https://alook.ai",
      })
      expect(readFirstTouchAttribution()).toMatchObject({
        firstLandingPage: "/pricing",
        firstReferrerHost: null,
      })
    }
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
    expect(cookieWrites.at(-1)).toBe("__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure")
  })

  it(
    "mirrors __Host-alook_ft on HTTPS and alook_ft on HTTP, suppresses invalid/denied/native, and expires on clear",
    () => {
    recordFirstTouchAttribution({
      pathname: "/blog/openclaw/",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=chatgpt&utm_medium=referral"),
      referrer: "https://chatgpt.com/c/private",
      origin: "https://alook.ai",
    })
    expect(cookieWrites).toHaveLength(1)
    expect(cookieWrites[0]).toMatch(
      /^__Host-alook_ft=[^;]+; Path=\/; Max-Age=7776000; SameSite=Lax; Secure$/,
    )
    expect(cookieWrites[0]).not.toContain("Domain=")
    const raw = extractRawCookieValue(cookieWrites[0]!.split(";", 1)[0]!, HOST_FIRST_TOUCH_COOKIE)
    expect(parseFirstTouchCookie(raw)).toEqual(readFirstTouchAttribution())

    clearFirstTouchAttribution()
    expect(cookieWrites.at(-1)).toBe("__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure")

    cookieWrites.length = 0
    recordFirstTouchAttribution({
      pathname: "/blog/bad\r\npath",
      isPublicPath: true,
      referrer: "https://google.com",
      origin: "https://alook.ai",
    })
    expect(readFirstTouchAttribution()).toBeNull()
    expect(cookieWrites).toEqual([])

    recordFirstTouchAttribution({
      pathname: "/pricing",
      isPublicPath: true,
      referrer: "https://google.com",
      origin: "https://alook.ai",
    })
    recordFirstTouchAttribution({
      pathname: "/pricing",
      isPublicPath: true,
      referrer: "https://google.com",
      origin: "https://alook.ai",
      isNative: true,
    })
    expect(readFirstTouchAttribution()).toBeNull()
    expect(cookieWrites.at(-1)).toBe("__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure")

    cookieWrites.length = 0
    vi.stubGlobal("window", { localStorage: storage, location: { protocol: "http:" } })
    recordFirstTouchAttribution({
      pathname: "/pricing",
      isPublicPath: true,
      referrer: "https://google.com",
      origin: "http://localhost:3000",
    })
    expect(cookieWrites[0]).toMatch(/^alook_ft=[^;]+; Path=\/; Max-Age=7776000; SameSite=Lax$/)
    expect(cookieWrites[0]).not.toContain("Domain=")
    expect(
      parseFirstTouchCookie(extractRawCookieValue(cookieWrites[0]!.split(";", 1)[0]!, FIRST_TOUCH_COOKIE)),
    ).toEqual(readFirstTouchAttribution())
    clearFirstTouchAttribution()
    expect(cookieWrites.at(-1)).toBe("alook_ft=; Path=/; Max-Age=0; SameSite=Lax")
  })

  it(
    "purges stale localStorage when callback clears __Host-alook_ft, prevents Account B leak, "
      + "allows fresh capture, preserves cookie-disabled browsers, and migrates legacy records once",
    async () => {
    // 1) Fresh capture -> callback clears cookie -> /sign-in purges localStorage & never resurrects cookie
    recordFirstTouchAttribution({
      pathname: "/blog/openclaw",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=chatgpt&utm_medium=referral"),
      referrer: "https://chatgpt.com/",
      origin: "https://alook.ai",
    })
    expect(cookieWrites).toHaveLength(1)
    expect(cookieWrites[0]).toMatch(/^__Host-alook_ft=/)

    // Simulate /auth/native/callback expiring __Host-alook_ft while browser localStorage still remains
    activeCookie = ""
    cookieWrites.length = 0
    recordFirstTouchAttribution({
      pathname: "/sign-in",
      isPublicPath: false,
      referrer: "",
      origin: "https://alook.ai",
    })
    expect(cookieWrites).toEqual([])
    expect(storage.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)).toBeNull()
    expect(readFirstTouchAttribution()).toBeNull()

    // 2) After callback clears cookie, Account B's Web syncSignupAttribution sends NO stale first-touch
    recordFirstTouchAttribution({
      pathname: "/blog/openclaw",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=chatgpt&utm_campaign=acct_a"),
      referrer: "https://chatgpt.com/",
      origin: "https://alook.ai",
    })
    activeCookie = ""
    cookieWrites.length = 0
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal("fetch", fetchMock)
    await syncSignupAttribution({ entrySource: "web_direct", signupMethod: "google" })
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toEqual({
      entrySource: "web_direct",
      clientType: "web",
      signupMethod: "google",
    })
    expect(storage.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)).toBeNull()
    expect(cookieWrites).toEqual([])

    // 3) After callback clears cookie, Account B visiting a new campaign URL captures fresh first-touch cleanly
    recordFirstTouchAttribution({
      pathname: "/blog/openclaw",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=chatgpt&utm_campaign=acct_a"),
      referrer: "https://chatgpt.com/",
      origin: "https://alook.ai",
    })
    activeCookie = ""
    cookieWrites.length = 0
    recordFirstTouchAttribution({
      pathname: "/pricing",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=google&utm_campaign=acct_b"),
      referrer: "https://google.com/",
      origin: "https://alook.ai",
    })
    expect(readFirstTouchAttribution()).toMatchObject({
      firstLandingPage: "/pricing",
      firstReferrerHost: "google.com",
      utmSource: "google",
      utmCampaign: "acct_b",
    })
    expect(cookieWrites).toHaveLength(1)
    expect(
      parseFirstTouchCookie(extractRawCookieValue(activeCookie, HOST_FIRST_TOUCH_COOKIE)),
    ).toMatchObject({ firstLandingPage: "/pricing", utmSource: "google", utmCampaign: "acct_b" })

    // 4) Legacy pre-deploy localStorage record (no cookieMirrored flag) migrates once, then purges after clear
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
    const seedLegacy = () => {
      activeCookie = ""
      cookieWrites.length = 0
      storage.setItem(
        FIRST_TOUCH_ATTRIBUTION_KEY,
        JSON.stringify({
          firstLandingPage: "/blog/openclaw",
          firstReferrerHost: "chatgpt.com",
          utmSource: "chatgpt",
          utmMedium: "referral",
          utmCampaign: "pre-deploy",
          utmContent: null,
          utmTerm: null,
          firstTouchAt: thirtyDaysAgo,
        }),
      )
    }

    seedLegacy()
    recordFirstTouchAttribution({
      pathname: "/c/me",
      isPublicPath: false,
      referrer: "",
      origin: "https://alook.ai",
    })
    expect(cookieWrites).toEqual([])

    recordFirstTouchAttribution({
      pathname: "/download",
      isPublicPath: true,
      referrer: "",
      origin: "https://alook.ai",
    })
    expect(cookieWrites).toHaveLength(1)
    const maxAgeMatch = /Max-Age=(\d+)/.exec(cookieWrites[0]!)
    expect(Number(maxAgeMatch?.[1])).toBeGreaterThan(59 * 86400)
    expect(Number(maxAgeMatch?.[1])).toBeLessThanOrEqual(60 * 86400)
    expect(
      parseFirstTouchCookie(extractRawCookieValue(activeCookie, HOST_FIRST_TOUCH_COOKIE)),
    ).toMatchObject({
      firstLandingPage: "/blog/openclaw",
      firstReferrerHost: "chatgpt.com",
      utmSource: "chatgpt",
      utmCampaign: "pre-deploy",
      firstTouchAt: thirtyDaysAgo,
    })

    // Callback clears cookie after one-shot migration -> revisit /sign-in purges localStorage & never resurrects
    activeCookie = ""
    cookieWrites.length = 0
    recordFirstTouchAttribution({
      pathname: "/sign-in",
      isPublicPath: false,
      referrer: "",
      origin: "https://alook.ai",
    })
    expect(cookieWrites).toEqual([])
    expect(storage.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)).toBeNull()

    // Legacy pre-deploy record on /sign-in migrates once, and denied/native clear without backfilling
    seedLegacy()
    recordFirstTouchAttribution({
      pathname: "/sign-in",
      isPublicPath: false,
      referrer: "",
      origin: "https://alook.ai",
    })
    expect(cookieWrites).toHaveLength(1)
    activeCookie = ""
    cookieWrites.length = 0
    recordFirstTouchAttribution({
      pathname: "/sign-in",
      isPublicPath: false,
      referrer: "",
      origin: "https://alook.ai",
    })
    expect(cookieWrites).toEqual([])
    expect(storage.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)).toBeNull()

    seedLegacy()
    recordFirstTouchAttribution({
      pathname: "/download",
      isPublicPath: true,
      referrer: "",
      origin: "https://alook.ai",
      consentDenied: true,
    })
    expect(cookieWrites).toEqual([])
    expect(readFirstTouchAttribution()).toBeNull()

    seedLegacy()
    recordFirstTouchAttribution({
      pathname: "/download",
      isPublicPath: true,
      referrer: "",
      origin: "https://alook.ai",
      isNative: true,
    })
    expect(cookieWrites).toEqual([])
    expect(readFirstTouchAttribution()).toBeNull()

    // 5) Cookie-disabled browser (document.cookie refuses writes) preserves localStorage without false-purge
    storage.clear()
    cookieWrites.length = 0
    vi.stubGlobal("document", {
      get cookie() { return "" },
      set cookie(value: string) { cookieWrites.push(value) },
    })
    recordFirstTouchAttribution({
      pathname: "/blog/openclaw",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=chatgpt"),
      referrer: "https://chatgpt.com/",
      origin: "https://alook.ai",
    })
    expect(readFirstTouchAttribution()).toMatchObject({
      firstLandingPage: "/blog/openclaw",
      utmSource: "chatgpt",
    })
    expect(storage.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)).not.toContain("cookieMirrored")
    fetchMock.mockClear()
    await syncSignupAttribution({ entrySource: "web_landing", signupMethod: "email" })
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toMatchObject({
      entrySource: "web_landing",
      clientType: "web",
      signupMethod: "email",
      firstLandingPage: "/blog/openclaw",
      utmSource: "chatgpt",
    })

    // 6) clearFirstTouchAttribution still expires when duplicate cookies are present in document.cookie,
    // and malformed localStorage records are purged on read
    cookieWrites.length = 0
    storage.setItem(FIRST_TOUCH_ATTRIBUTION_KEY, "{not-valid-json")
    vi.stubGlobal("document", {
      get cookie() { return "__Host-alook_ft=a; __Host-alook_ft=b" },
      set cookie(value: string) { cookieWrites.push(value) },
    })
    expect(readFirstTouchAttribution()).toBeNull()
    expect(storage.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)).toBeNull()
    expect(cookieWrites).toEqual(["__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure"])
  })

  it("sends COMMUNITY_CONTRACT_HEADER on signup attribution & first_human_message and clears storage on 2xx or 4xx (not 5xx)", async () => {
    recordFirstTouchAttribution({
      pathname: "/tools/agents-md-generator",
      isPublicPath: true,
      searchParams: new URLSearchParams("utm_source=google&utm_medium=organic"),
      referrer: "https://www.google.com/search?q=agents+md",
      origin: "https://alook.ai",
    })
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 })
    vi.stubGlobal("fetch", fetchMock)

    await syncSignupAttribution({ entrySource: "web_landing", signupMethod: "google" })
    expect(readFirstTouchAttribution()?.firstLandingPage).toBe("/tools/agents-md-generator")

    fetchMock.mockResolvedValueOnce({ ok: false, status: 400 })
    await syncSignupAttribution({ entrySource: "web_landing", signupMethod: "google" })
    expect(readFirstTouchAttribution()).toBeNull()

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/community/analytics/attribution",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
    )

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200 })
    await syncFirstHumanMessage("channel")
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/community/analytics/first-human-message",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ conversationType: "channel" }),
      }),
    )
  })

  it("maps desktop and mobile native clients accurately and strips web marketing fields", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal("fetch", fetchMock)

    for (const nativeClient of ["desktop", "mobile"] as const) {
      recordFirstTouchAttribution({
        pathname: "/blog/test",
        isPublicPath: true,
        referrer: "https://google.com",
        origin: "https://alook.ai",
      })
      await syncSignupAttribution({
        entrySource: "web_landing",
        signupMethod: "email_otp",
        nativeClient,
      })
      const body = JSON.parse(fetchMock.mock.calls.at(-1)![1].body as string)
      expect(body).toEqual({
        entrySource: nativeClient,
        clientType: nativeClient,
        signupMethod: "email",
      })
      expect(readFirstTouchAttribution()).toBeNull()
    }
  })

  it("locks POST, keepalive, same-origin, and contract header in alook-sdk-keepalive", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal("fetch", fetchMock)
    const malicious = {
      method: "DELETE",
      keepalive: false,
      credentials: "omit",
      headers: { [COMMUNITY_CONTRACT_HEADER]: "0", "X-Trace": "t1" },
    } as unknown as Parameters<typeof postSignupAttribution>[1]

    await postSignupAttribution({ entrySource: "web_landing", clientType: "web", signupMethod: "email" }, malicious)
    expect(fetchMock).toHaveBeenCalledWith("/api/community/analytics/attribution", expect.objectContaining({
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: {
        "X-Trace": "t1",
        "Content-Type": "application/json",
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
    }))

    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("offline") }))
    expect(await postFirstHumanMessage({ conversationType: "dm" })).toBeNull()
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("aborted")))
    expect(await postFirstHumanMessage({ conversationType: "thread" })).toBeNull()
    vi.stubGlobal("window", undefined)
    expect(await postFirstHumanMessage({ conversationType: "channel" })).toBeNull()
  })
})
