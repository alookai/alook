import { afterEach, describe, expect, it, vi } from "vitest"
import { buildRootSitemap } from "./root-sitemap"
import {
  ANALYTICS_CONSENT_CHANGE_EVENT,
  analyticsConsentCookieValue,
  announceAnalyticsConsent,
  applyGoogleConsent,
  bootstrapGoogleAnalytics,
  isEmbeddedAnalyticsContext,
  isPublicAnalyticsPath,
  isTrackablePublicPath,
  startGoogleAds,
  updateGooglePageFields,
  hasAnalyticsConsent,
  parseAnalyticsConsentCookie,
  persistAnalyticsConsent,
  readAnalyticsConsent,
} from "./analytics-consent"

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("analytics consent browser contract", () => {
  it("accepts only the current version and bounded decisions", () => {
    expect(analyticsConsentCookieValue("granted")).toBe("v1.granted")
    expect(parseAnalyticsConsentCookie("v1.granted")).toBe("granted")
    expect(parseAnalyticsConsentCookie("v1.denied")).toBe("denied")
    expect(parseAnalyticsConsentCookie("v0.granted")).toBeNull()
    expect(parseAnalyticsConsentCookie("v1.maybe")).toBeNull()
  })

  it("reads the exact first-party cookie fail-closed across duplicate and malformed values", () => {
    expect(readAnalyticsConsent("session=x; alook_analytics_consent=v1.granted; other=y")).toBe("granted")
    expect(hasAnalyticsConsent("alook_analytics_consent=v1.denied")).toBe(false)
    expect(readAnalyticsConsent("alook_analytics_consent=%E0%A4%A")).toBeNull()
    expect(readAnalyticsConsent("other=v1.granted")).toBeNull()
    expect(readAnalyticsConsent("alook_analytics_consent=v1.denied; alook_analytics_consent=v1.granted")).toBe("denied")
    expect(readAnalyticsConsent("alook_analytics_consent=v1.granted; alook_analytics_consent=v1.denied")).toBe("denied")
    expect(readAnalyticsConsent("alook_analytics_consent=v1.denied; alook_analytics_consent=%E0%A4%A")).toBe("denied")
    expect(readAnalyticsConsent("alook_analytics_consent=%E0%A4%A; alook_analytics_consent=v1.denied")).toBe("denied")
    expect(readAnalyticsConsent("alook_analytics_consent=v1.granted; alook_analytics_consent=%E0%A4%A")).toBeNull()
    expect(hasAnalyticsConsent("alook_analytics_consent=v1.granted; alook_analytics_consent=%E0%A4%A")).toBe(false)
  })

  it("queues the exact Google Consent Mode command", () => {
    const browser = { dataLayer: [] as unknown[] }
    vi.stubGlobal("window", browser)

    applyGoogleConsent("granted", "default")

    expect(browser.dataLayer).toHaveLength(1)
    expect(Object.prototype.toString.call(browser.dataLayer[0])).toBe("[object Arguments]")
    expect(Array.from(browser.dataLayer[0] as IArguments)).toEqual([
      "consent",
      "default",
      {
        analytics_storage: "granted",
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied",
      },
    ])

    applyGoogleConsent("denied")

    expect(Array.from(browser.dataLayer[1] as IArguments)).toEqual([
      "consent",
      "update",
      {
        analytics_storage: "denied",
        ad_storage: "denied",
        ad_user_data: "denied",
        ad_personalization: "denied",
      },
    ])
  })


  it.each([undefined, "", "v0.granted", "v1.invalid", "v1.denied", "v1.granted"])("boots from the original Cookie %s before measurement", value => {
    const browser = { location: new URL("https://alook.ai/pricing?private=query#fragment"), dataLayer: [] as unknown[] }
    vi.stubGlobal("window", browser)
    vi.stubGlobal("document", { cookie: value === undefined ? "" : `alook_analytics_consent=${value}`, referrer: "https://alook.ai/c/private?secret=referrer" })
    bootstrapGoogleAnalytics()
    expect(Reflect.get(browser, "ga-disable-G-STBCL8F4ZY")).toBe(false)
    const decision = value === "v1.denied" ? "denied" : "granted"
    expect(browser.dataLayer.map(command => Array.from(command as IArguments))).toEqual([
      ["consent", "default", { analytics_storage: decision, ad_storage: decision, ad_user_data: decision, ad_personalization: "denied" }],
      ["set", { page_location: "https://alook.ai/pricing", page_referrer: "" }],
    ])
    browser.location = new URL("https://alook.ai/c/me")
    expect(Reflect.get(browser, "ga-disable-G-STBCL8F4ZY")).toBe(true)
  })

  it.each([
    "/",
    "/download",
    "/pricing",
    "/security",
    "/changelog",
    "/tools",
    "/tools/agents-md-generator",
    "/tools/claude-code-session-viewer",
    "/tools/mcp-config-converter",
    "/tools/skill-md-generator",
    "/contact",
    "/privacy",
    "/discord-alternative",
    "/multiplayer-ai",
    "/chatgpt-group-chat",
    "/claude-group-chat",
    "/ai-team-chat",
    "/slack-alternative",
    "/usecases",
    "/usecases/public",
    "/blog",
    "/blog/public/child",
  ])("retains public path %s", path => {
    expect(isPublicAnalyticsPath(path)).toBe(true)
  })

  it.each([
    "/c",
    "/c/me",
    "/sign-in",
    "/auth/callback",
    "/templates",
    "/templates/public",
    "/usecases/public/child",
    "/pricing/extra",
    "/security/extra",
    "/changelog/extra",
    "/discord-alternative/extra",
    "/multiplayer-ai/extra",
    "/chatgpt-group-chat/extra",
    "/claude-group-chat/extra",
    "/ai-team-chat/extra",
    "/slack-alternative/extra",
  ])("retains private path %s", path => {
    expect(isPublicAnalyticsPath(path)).toBe(false)
  })

  it.each(["https://outside.example/path?secret=external#private", "https://alook.ai/blog/public?secret=internal", "not a URL"])("sanitizes existing referrer %s", referrer => {
    const browser = { location: new URL("https://alook.ai/"), dataLayer: [] as unknown[] }
    vi.stubGlobal("window", browser)
    vi.stubGlobal("document", { referrer, cookie: "" })
    updateGooglePageFields("/usecases/public?secret=query#fragment")
    expect(Array.from(browser.dataLayer[0] as IArguments)).toEqual(["set", {
      page_location: "https://alook.ai/usecases/public",
      page_referrer: referrer === "not a URL" ? "" : referrer.split("?")[0],
    }])
    const count = browser.dataLayer.length
    for (const href of ["/c/me?secret=private", "https://outside.example/pricing", "http://["]) updateGooglePageFields(href)
    expect(browser.dataLayer).toHaveLength(count)
    expect(JSON.stringify(browser.dataLayer)).not.toMatch(/secret|fragment|page_view/)
  })

  it.each(["", "alook_analytics_consent=v1.denied"])("keeps only valid ad attribution fields with cookie %s", cookie => {
    const browser = { location: new URL("https://alook.ai/"), dataLayer: [] as unknown[] }
    vi.stubGlobal("window", browser)
    vi.stubGlobal("document", { referrer: "", cookie })
    updateGooglePageFields("/?gclid=Gcl_1&gbraid=Bra_1&wbraid=Wbra_1&gad_source=7&utm_medium=cpc&utm_campaign=Agent+tools&utm_content=private%40example.com&utm_unknown=private&token=private#fragment")
    expect(Array.from(browser.dataLayer[0] as IArguments)).toEqual(["set", {
      page_location: cookie ? "https://alook.ai/" : "https://alook.ai/?gclid=Gcl_1&gbraid=Bra_1&wbraid=Wbra_1&gad_source=7&utm_medium=cpc&utm_campaign=Agent+tools",
      page_referrer: "",
    }])
  })

  it("preserves gclid and utm fields on /discord-alternative", () => {
    const browser = { location: new URL("https://alook.ai/discord-alternative"), dataLayer: [] as unknown[] }
    vi.stubGlobal("window", browser)
    vi.stubGlobal("document", { referrer: "https://www.google.com/", cookie: "" })
    updateGooglePageFields("/discord-alternative?gclid=TestGclid_123&utm_source=google&utm_medium=cpc&utm_campaign=discord_alternatives")
    expect(Array.from(browser.dataLayer[0] as IArguments)).toEqual(["set", {
      page_location: "https://alook.ai/discord-alternative?gclid=TestGclid_123&utm_source=google&utm_medium=cpc&utm_campaign=discord_alternatives",
      page_referrer: "https://www.google.com/",
    }])
  })

  it.each([
    ["/multiplayer-ai", "TestGclid_456", "multiplayer_ai"],
    ["/chatgpt-group-chat", "TestGclid_789", "chatgpt_group_chat"],
    ["/claude-group-chat", "TestGclid_901", "claude_group_chat"],
    ["/ai-team-chat", "TestGclid_902", "ai_team_chat"],
    ["/slack-alternative", "TestGclid_903", "slack_alternative"],
  ])("preserves gclid and utm fields on %s", (path, gclid, campaign) => {
    const browser = { location: new URL(`https://alook.ai${path}`), dataLayer: [] as unknown[] }
    vi.stubGlobal("window", browser)
    vi.stubGlobal("document", { referrer: "https://www.google.com/", cookie: "" })
    updateGooglePageFields(`${path}?gclid=${gclid}&utm_source=google&utm_medium=cpc&utm_campaign=${campaign}`)
    expect(Array.from(browser.dataLayer[0] as IArguments)).toEqual(["set", {
      page_location: `https://alook.ai${path}?gclid=${gclid}&utm_source=google&utm_medium=cpc&utm_campaign=${campaign}`,
      page_referrer: "https://www.google.com/",
    }])
  })

  it("turns off ad consent at the start of a private route transition", () => {
    const browser = { location: new URL("https://alook.ai/"), dataLayer: [] as unknown[] }
    vi.stubGlobal("window", browser)
    vi.stubGlobal("document", { getElementById: () => ({}) })
    updateGooglePageFields("/c/channels/private?token=private-token")
    expect(browser.dataLayer.map(command => Array.from(command as IArguments))).toEqual([
      ["consent", "update", { analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" }],
    ])
  })

  it.each(["/c", "/c/me"])("keeps Google disabled at private startup on %s even with a grant", path => {
    const browser = { location: new URL(`https://alook.ai${path}`), dataLayer: [] as unknown[] }
    vi.stubGlobal("window", browser)
    vi.stubGlobal("document", { cookie: "alook_analytics_consent=v1.granted" })
    bootstrapGoogleAnalytics()
    expect(Reflect.get(browser, "ga-disable-G-STBCL8F4ZY")).toBe(true)
    expect(browser.dataLayer.map(command => Array.from(command as IArguments))).toEqual([
      ["consent", "default", expect.objectContaining({ analytics_storage: "denied" })],
    ])
  })

  it("does not initialize browser measurement on the server", () => {
    vi.stubGlobal("window", undefined)
    expect(() => bootstrapGoogleAnalytics()).not.toThrow()
    expect(() => updateGooglePageFields("/pricing")).not.toThrow()
  })

  it("persists only after the API confirms the same decision", async () => {
    const fetcher = vi.fn(async () => new Response(
      JSON.stringify({ decision: "granted" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ))
    vi.stubGlobal("fetch", fetcher)

    await persistAnalyticsConsent("granted")

    expect(fetcher).toHaveBeenCalledWith("/api/privacy/analytics-consent", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "granted" }),
    })
  })

  it("rejects a mismatched API response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ decision: "denied" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )))
    await expect(persistAnalyticsConsent("granted")).rejects.toThrow("was not saved")
  })

  it("rejects a malformed API response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })))
    await expect(persistAnalyticsConsent("granted")).rejects.toThrow("was not saved")
  })

  it("announces the exact saved decision", () => {
    const dispatchEvent = vi.fn()
    vi.stubGlobal("window", { dispatchEvent })
    vi.stubGlobal("CustomEvent", class TestCustomEvent {
      type: string
      detail: unknown
      constructor(type: string, init: { detail: unknown }) {
        this.type = type
        this.detail = init.detail
      }
    })

    announceAnalyticsConsent("denied")

    expect(dispatchEvent).toHaveBeenCalledOnce()
    expect(dispatchEvent.mock.calls[0][0]).toMatchObject({
      type: ANALYTICS_CONSENT_CHANGE_EVENT,
      detail: "denied",
    })
  })
})

it.each(["/terms", "/compare", "/compare/alook-vs-myclaw", "/agents", "/agents/claude-code", "/tutorials", "/tutorials/first-agent", "/usecases", "/usecases/team-updates"])("recognizes the published public route %s", path => {
  expect(isPublicAnalyticsPath(path)).toBe(true)
})

it.each(["http://localhost:3000", "https://preview.alook.ai", "https://alook.ai.evil.test"])("disables production GA bootstrap on %s", origin => {
  const browser = { location: new URL(origin + "/pricing"), dataLayer: [] as unknown[] }
  vi.stubGlobal("window", browser)
  vi.stubGlobal("document", { cookie: "alook_analytics_consent=v1.granted", referrer: "" })
  bootstrapGoogleAnalytics()
  expect(Reflect.get(browser, "ga-disable-G-STBCL8F4ZY")).toBe(true)
})

it("keeps a direct visit referrer empty instead of inventing a home referral", () => {
  const browser = { location: new URL("https://alook.ai/tutorials"), dataLayer: [] as unknown[] }
  vi.stubGlobal("window", browser)
  vi.stubGlobal("document", { cookie: "", referrer: "" })
  updateGooglePageFields(browser.location.href)
  expect(Array.from(browser.dataLayer[0] as IArguments)).toEqual(["set", { page_location: "https://alook.ai/tutorials", page_referrer: "" }])
})

it("covers every public route published by buildRootSitemap", () => {
  const entries = buildRootSitemap({
    version: 1,
    posts: [
      {
        slug: "first-post",
        title: "First post",
        date: "2026-01-01",
        author: "Alook Team",
        excerpt: "Summary",
      },
    ],
  })
  expect(entries.length).toBeGreaterThan(0)
  const uncovered = entries
    .map((entry) => new URL(entry.url).pathname)
    .filter((pathname) => !isPublicAnalyticsPath(pathname))
  expect(uncovered).toEqual([])
})

function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() { return store.size },
    clear: () => store.clear(),
    getItem: key => store.get(key) ?? null,
    key: index => Array.from(store.keys())[index] ?? null,
    removeItem: key => { store.delete(key) },
    setItem: (key, value) => { store.set(key, value) },
  }
}

describe("landing attribution sessionStorage handoff", () => {
  it("records sanitized first-touch attribution, preserves it across navigations, and refreshes after 30m TTL", () => {
    const storage = createMemoryStorage()
    const now = 1_700_000_000_000
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    try {
      const browser = {
        location: new URL("https://alook.ai/discord-alternative?gclid=Gcl_1&utm_source=google&utm_medium=cpc&token=secret#frag"),
        dataLayer: [] as unknown[],
        sessionStorage: storage,
      }
      vi.stubGlobal("window", browser)
      vi.stubGlobal("document", { cookie: "", referrer: "https://www.google.com/search?q=private" })

      bootstrapGoogleAnalytics()

      const saved = JSON.parse(storage.getItem("alook:landing-attribution") ?? "null")
      expect(saved).toEqual({
        pageLocation: "https://alook.ai/discord-alternative?gclid=Gcl_1&utm_source=google&utm_medium=cpc",
        pageReferrer: "https://www.google.com/search",
        expiresAt: now + 30 * 60 * 1000,
      })
      expect(JSON.stringify(saved)).not.toMatch(/secret|frag|private/)

      updateGooglePageFields("/pricing?utm_source=other")
      expect(JSON.parse(storage.getItem("alook:landing-attribution") ?? "null")).toEqual(saved)

      updateGooglePageFields("/sign-in")
      expect(JSON.parse(storage.getItem("alook:landing-attribution") ?? "null")).toEqual(saved)

      clock.mockReturnValue(now + 30 * 60 * 1000 + 1)
      updateGooglePageFields("/pricing?utm_source=newsletter")
      expect(JSON.parse(storage.getItem("alook:landing-attribution") ?? "null")).toEqual({
        pageLocation: "https://alook.ai/pricing?utm_source=newsletter",
        pageReferrer: "https://www.google.com/search",
        expiresAt: now + 60 * 60 * 1000 + 1,
      })
    } finally {
      clock.mockRestore()
    }
  })

  it("skips and clears landing attribution when consent is denied or inside Tauri", () => {
    const storage = createMemoryStorage()
    const seed = () => storage.setItem("alook:landing-attribution", JSON.stringify({
      pageLocation: "https://alook.ai/?utm_source=google",
      pageReferrer: "https://www.google.com/",
      expiresAt: Date.now() + 60_000,
    }))

    seed()
    vi.stubGlobal("window", { location: new URL("https://alook.ai/?utm_source=google"), dataLayer: [] as unknown[], sessionStorage: storage })
    vi.stubGlobal("document", { cookie: "alook_analytics_consent=v1.denied", referrer: "https://www.google.com/" })
    bootstrapGoogleAnalytics()
    expect(storage.getItem("alook:landing-attribution")).toBeNull()

    seed()
    vi.stubGlobal("window", { __TAURI__: {}, location: new URL("https://alook.ai/?utm_source=google"), dataLayer: [] as unknown[], sessionStorage: storage })
    vi.stubGlobal("document", { cookie: "", referrer: "https://www.google.com/" })
    bootstrapGoogleAnalytics()
    expect(storage.getItem("alook:landing-attribution")).toBeNull()
  })

  it.each(["http://localhost:3000", "https://preview.alook.ai"])("does not record landing attribution on non-production origin %s", origin => {
    const storage = createMemoryStorage()
    vi.stubGlobal("window", { location: new URL(`${origin}/?utm_source=google`), dataLayer: [] as unknown[], sessionStorage: storage })
    vi.stubGlobal("document", { cookie: "", referrer: "https://www.google.com/" })
    bootstrapGoogleAnalytics()
    expect(storage.getItem("alook:landing-attribution")).toBeNull()
  })
})

describe("embedded analytics context gating", () => {
  it("detects SSR, top-level, ?embed=1, iframe, and throwing window.top fail-closed", () => {
    vi.stubGlobal("window", undefined)
    expect(isEmbeddedAnalyticsContext()).toBe(false)
    vi.stubGlobal("window", { location: { pathname: "/c/channels/s1/c1" } })
    expect(isEmbeddedAnalyticsContext()).toBe(false)
    vi.stubGlobal("window", { location: new URL("https://alook.ai/tools/codex-config-generator") })
    expect(isEmbeddedAnalyticsContext()).toBe(false)
    expect(isTrackablePublicPath("/tools/codex-config-generator")).toBe(true)
    expect(isEmbeddedAnalyticsContext("?embed=1")).toBe(true)
    expect(isTrackablePublicPath("/tools/codex-config-generator", "?embed=1")).toBe(false)
    const selfRef = {}
    vi.stubGlobal("window", { self: selfRef, top: {}, location: new URL("https://alook.ai/") })
    expect(isEmbeddedAnalyticsContext()).toBe(true)
    const throwingWin = { location: new URL("https://alook.ai/") }
    Object.defineProperty(throwingWin, "top", {
      get() { throw new DOMException("Blocked a frame with origin", "SecurityError") },
    })
    vi.stubGlobal("window", throwingWin)
    expect(isEmbeddedAnalyticsContext()).toBe(true)
  })

  it("blocks bootstrap, page fields, attribution storage, ads, and revokes active ads when embedded", () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const browser = {
      location: new URL("https://alook.ai/tools/codex-config-generator?embed=1&utm_source=blog"),
      dataLayer: [] as unknown[],
      localStorage: local,
      sessionStorage: session,
    }
    vi.stubGlobal("window", browser)
    vi.stubGlobal("document", { cookie: "", referrer: "https://outside.example/", getElementById: () => null })
    bootstrapGoogleAnalytics()
    expect(Reflect.get(browser, "ga-disable-G-STBCL8F4ZY")).toBe(true)
    expect(browser.dataLayer.map(cmd => Array.from(cmd as IArguments))).toEqual([
      ["consent", "default", {
        analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied",
      }],
    ])
    expect(local.getItem("alook:first-touch-v1")).toBeNull()
    expect(session.getItem("alook:landing-attribution")).toBeNull()
    startGoogleAds(true)
    updateGooglePageFields("/tools/codex-config-generator?embed=1")
    expect(browser.dataLayer).toHaveLength(1)

    vi.stubGlobal("document", { cookie: "", referrer: "", getElementById: () => ({}) })
    updateGooglePageFields("/tools/codex-config-generator?embed=1")
    expect(Array.from(browser.dataLayer[1] as IArguments)).toEqual([
      "consent", "update", {
        analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied",
      },
    ])
  })

  it(
    "synchronously clears first-touch storage and expires __Host-alook_ft when consent switches to denied",
    async () => {
    const local = createMemoryStorage()
    const session = createMemoryStorage()
    const cookieWrites: string[] = []
    local.setItem("alook:first-touch-v1", JSON.stringify({ firstLandingPage: "/pricing" }))
    vi.stubGlobal("window", {
      location: new URL("https://alook.ai/privacy"),
      localStorage: local,
      sessionStorage: session,
      dispatchEvent: vi.fn(),
    })
    vi.stubGlobal("document", {
      get cookie() { return cookieWrites.at(-1) ?? "__Host-alook_ft=existing" },
      set cookie(value: string) { cookieWrites.push(value) },
    })
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ decision: "denied" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )))

    const pending = persistAnalyticsConsent("denied")
    expect(local.getItem("alook:first-touch-v1")).toBeNull()
    expect(cookieWrites).toContain("__Host-alook_ft=; Path=/; Max-Age=0; SameSite=Lax; Secure")
    await pending
  })

  it("blocks writing first-touch cookie and storage when duplicate/malformed consent cookies include denied", () => {
    for (const cookie of [
      "alook_analytics_consent=v1.denied; alook_analytics_consent=v1.granted",
      "alook_analytics_consent=v1.denied; alook_analytics_consent=%E0%A4%A",
      "alook_analytics_consent=%E0%A4%A; alook_analytics_consent=v1.denied",
    ]) {
      const local = createMemoryStorage()
      const cookieWrites: string[] = []
      vi.stubGlobal("window", {
        location: new URL("https://alook.ai/blog/openclaw"),
        dataLayer: [] as unknown[],
        localStorage: local,
      })
      vi.stubGlobal("document", {
        referrer: "https://chatgpt.com/",
        get cookie() { return cookie },
        set cookie(value: string) { cookieWrites.push(value) },
      })

      updateGooglePageFields("/blog/openclaw?utm_source=chatgpt")
      expect(local.getItem("alook:first-touch-v1")).toBeNull()
      expect(cookieWrites).toEqual([])
    }
  })
})
