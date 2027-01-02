import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

const mocks = vi.hoisted(() => ({
  product: vi.fn(),
  hasAnalyticsConsent: vi.fn(() => true),
  sendGTMEvent: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
}))
vi.mock("@/lib/product-analytics", () => ({ captureProductAnalytics: mocks.product }))
vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (...args: unknown[]) => mocks.trackAnalyticsEvent(...args),
}))
vi.mock("@next/third-parties/google", () => ({
  sendGTMEvent: (...args: unknown[]) => mocks.sendGTMEvent(...args),
}))
vi.mock("./analytics-consent", async importOriginal => ({
  ...await importOriginal<typeof import("./analytics-consent")>(),
  hasAnalyticsConsent: () => mocks.hasAnalyticsConsent(),
}))

const mockSendGTMEvent = mocks.sendGTMEvent

import {
  trackCommunityRuntimeConnected, trackCommunityOnboardingSkipped, trackCommunityOnboardingStageCompleted,
  trackCommunityOnboardingStarted, trackContactHandleCopied, trackDesktopDownloadClicked, trackFirstAgentReplyPersisted,
  trackGithubOutboundClicked,
  trackLandingCtaClicked,
  trackSolutionCardClicked,
  trackBlogNewsletterSubscribed,
  trackWebDesktopPromptAction,
  toAnalyticsCurrentPlan, toAnalyticsPlanId, trackBeginCheckout, trackPricingCtaClick, trackPricingView,
} from "./analytics"

afterEach(() => vi.unstubAllGlobals())

describe("analytics utility", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal("window", { location: new URL("https://alook.ai/") })
    mocks.hasAnalyticsConsent.mockReturnValue(true)
  })

  it("retains the original consent gate outside public Web", () => {
    mocks.hasAnalyticsConsent.mockReturnValue(false)
    vi.stubGlobal("window", { location: new URL("https://alook.ai/sign-in") })
    trackPricingView({ auth_state: "guest", current_plan: "none" })
    trackCommunityRuntimeConnected()
    expect(mockSendGTMEvent).not.toHaveBeenCalled()
  })


  it.each(["/", "/pricing", "/contact", "/privacy", "/usecases/public", "/blog/public"])("sends the original public payloads on %s without a grant", path => {
    mocks.hasAnalyticsConsent.mockReturnValue(false)
    vi.stubGlobal("window", { location: new URL(`https://alook.ai${path}?private=query`) })
    trackPricingView({ auth_state: "guest", current_plan: "none" })
    trackLandingCtaClicked({ cta_name: "get_started" })
    trackGithubOutboundClicked("blog")
    expect(mockSendGTMEvent.mock.calls).toEqual([
      [{ event: "pricing_view", auth_state: "guest", current_plan: "none" }],
      [{ event: "github_outbound_clicked", surface: "blog", destination: "alook_repo" }],
    ])
  })

  it.each(["/c/me", "/sign-in", "/usecases/public/child"])("does not expand denied private events on %s or replay them later", path => {
    mocks.hasAnalyticsConsent.mockReturnValue(false)
    const browser = { location: new URL(`https://alook.ai${path}`) }
    vi.stubGlobal("window", browser)
    trackCommunityRuntimeConnected()
    expect(mockSendGTMEvent).not.toHaveBeenCalled()
    browser.location = new URL("https://alook.ai/pricing")
    trackPricingView({ auth_state: "guest", current_plan: "none" })
    expect(mockSendGTMEvent.mock.calls).toEqual([[{ event: "pricing_view", auth_state: "guest", current_plan: "none" }]])
  })

  it.each(["/c", "/c/me", "/c/channels/private/channel"])("blocks granted product events on %s after public tracking", path => {
    const browser = { location: new URL("https://alook.ai/pricing") }
    vi.stubGlobal("window", browser)
    trackPricingView({ auth_state: "guest", current_plan: "none" })
    mockSendGTMEvent.mockClear()
    browser.location = new URL(`https://alook.ai${path}`)
    trackCommunityOnboardingStarted()
    trackCommunityRuntimeConnected()
    trackFirstAgentReplyPersisted("thread")
    trackCommunityOnboardingSkipped("initializing")

    expect(mockSendGTMEvent).not.toHaveBeenCalled()
  })

  it("preserves the Native Allow gate on public paths", () => {
    vi.stubGlobal("window", { __TAURI__: {}, location: new URL("https://alook.ai/") })
    mocks.hasAnalyticsConsent.mockReturnValue(false)
    trackPricingView({ auth_state: "guest", current_plan: "none" })
    expect(mockSendGTMEvent).not.toHaveBeenCalled()
    mocks.hasAnalyticsConsent.mockReturnValue(true)
    trackPricingView({ auth_state: "guest", current_plan: "none" })
    expect(mockSendGTMEvent.mock.calls).toEqual([[{ event: "pricing_view", auth_state: "guest", current_plan: "none" }]])
  })

  describe("P2 — Growth & Retention Signals", () => {

    it("sends the exact Community funnel payloads", () => {
      trackCommunityRuntimeConnected()
      trackFirstAgentReplyPersisted("thread")

      expect(mocks.product.mock.calls).toEqual([
        [{ event: "runtime_connected" }, undefined],
        [{ event: "first_agent_reply_persisted", conversationType: "thread" }, undefined],
      ])
      expect(mockSendGTMEvent).not.toHaveBeenCalled()
    })

    it("sends the exact Community onboarding payloads", () => {
      trackCommunityOnboardingStarted()
      trackCommunityOnboardingStageCompleted("harness")
      trackCommunityOnboardingSkipped("initializing")

      expect(mocks.product.mock.calls).toEqual([
        [{ event: "community_onboarding_started" }, undefined],
        [{ event: "community_onboarding_stage_completed", stage: "harness" }, undefined],
        [{ event: "community_onboarding_skipped", stage: "initializing" }, undefined],
      ])
      expect(mockSendGTMEvent).not.toHaveBeenCalled()
    })

    it("passes account ownership to the finite sender", () => {
      const guard = vi.fn()
      trackCommunityRuntimeConnected(guard)
      trackFirstAgentReplyPersisted("dm", guard)
      expect(mocks.product).toHaveBeenCalledWith({ event: "runtime_connected" }, guard)
      expect(mocks.product).toHaveBeenCalledWith({ event: "first_agent_reply_persisted", conversationType: "dm" }, guard)
    })

    it("sends the exact GitHub outbound payload without URL or identifiers", () => {
      trackGithubOutboundClicked("public_nav")

      expect(mockSendGTMEvent).toHaveBeenCalledWith({
        event: "github_outbound_clicked",
        surface: "public_nav",
        destination: "alook_repo",
      })
    })

    it("tracks contact handle copy via WAE and GA4 without exposing the raw handle", async () => {
      vi.stubGlobal("window", { location: new URL("https://alook.ai/contact") })
      trackContactHandleCopied()
      await vi.waitFor(() => {
        expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
          kind: "interaction",
          name: "contact.copy",
          surface: "contact",
          target: "alook_handle",
        })
      })
      expect(mockSendGTMEvent).toHaveBeenCalledWith({
        event: "contact_handle_copied",
        surface: "contact",
        target: "alook_handle",
      })

      mocks.trackAnalyticsEvent.mockClear()
      mockSendGTMEvent.mockClear()
      trackContactHandleCopied("invalid" as never)
      expect(mockSendGTMEvent).not.toHaveBeenCalled()
      expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalled()
    })

    it("tracks allowlisted /solutions card clicks via WAE and GA4 and ignores unknown slugs", async () => {
      vi.stubGlobal("window", { location: new URL("https://alook.ai/solutions") })
      trackSolutionCardClicked("discord-alternative")
      await vi.waitFor(() => {
        expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
          kind: "interaction",
          name: "cta.click",
          surface: "solutions",
          target: "discord-alternative",
        })
      })
      expect(mockSendGTMEvent).toHaveBeenCalledWith({
        event: "solutions_card_clicked",
        surface: "solutions",
        destination: "discord-alternative",
      })

      mocks.trackAnalyticsEvent.mockClear()
      mockSendGTMEvent.mockClear()
      trackSolutionCardClicked("unknown-slug")
      expect(mockSendGTMEvent).not.toHaveBeenCalled()
      expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalled()
    })
  })

  describe("P3 — Page-Level Behavior", () => {
    it("trackLandingCtaClicked sends landing_cta_clicked event", () => {
      vi.stubGlobal("window", { location: new URL("https://alook.ai/") })
      trackLandingCtaClicked({ cta_name: "get_started" })
      expect(mocks.product).toHaveBeenCalledWith({ event: "landing_cta_clicked", ctaName: "get_started" })
      expect(mockSendGTMEvent).not.toHaveBeenCalled()
    })

    it("forwards desktop download and web prompt events via captureProductAnalytics", () => {
      const guard = vi.fn()
      trackDesktopDownloadClicked({ surface: "hero", platform: "macos", delivery: "direct_installer" }, guard)
      trackDesktopDownloadClicked(
        { surface: "multiplayer_ai_host", platform: "macos", delivery: "download_page" },
        guard,
      )
      trackDesktopDownloadClicked(
        { surface: "chatgpt_group_chat_host", platform: "macos", delivery: "download_page" },
        guard,
      )
      trackWebDesktopPromptAction({ action: "switched_to_pair", variant: "mobile_welcome", platform: "ios" }, guard)
      expect(mocks.product.mock.calls).toEqual([
        [{ event: "desktop_download_clicked", surface: "hero", platform: "macos", delivery: "direct_installer" }, guard],
        [
          {
            event: "desktop_download_clicked",
            surface: "multiplayer_ai_host",
            platform: "macos",
            delivery: "download_page",
          },
          guard,
        ],
        [
          {
            event: "desktop_download_clicked",
            surface: "chatgpt_group_chat_host",
            platform: "macos",
            delivery: "download_page",
          },
          guard,
        ],
        [{ event: "web_desktop_prompt_action", action: "switched_to_pair", variant: "mobile_welcome", platform: "ios" }, guard],
      ])
    })

    it.each([
      ["/multiplayer-ai", "multiplayer_ai_web"],
      ["/chatgpt-group-chat", "chatgpt_group_chat_web"],
    ] as const)(
      "hands off unmodified %s /sign-in?ref=%s click and fires immediately on modifier clicks",
      (sourcePath, ctaName) => {
        const store = new Map<string, string>()
        const sessionStorage = {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => { store.set(k, v) },
          removeItem: (k: string) => { store.delete(k) },
        }
        vi.stubGlobal("window", { location: new URL(`https://alook.ai${sourcePath}`), sessionStorage })
        const makeAnchor = () => ({
          href: `https://alook.ai/sign-in?ref=${ctaName}`,
          target: "",
          hasAttribute: () => false,
        })

        trackLandingCtaClicked({ cta_name: ctaName }, {
          defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
          currentTarget: makeAnchor(),
        } as never)
        expect(mocks.product).not.toHaveBeenCalled()
        expect(store.get("alook:landing-sign-in-cta")).toContain(`"${ctaName}"`)

        for (const mod of [{ metaKey: true }, { ctrlKey: true }, { button: 1 }]) {
          mocks.product.mockClear()
          trackLandingCtaClicked({ cta_name: ctaName }, {
            defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
            ...mod,
            currentTarget: makeAnchor(),
          } as never)
          expect(mocks.product).toHaveBeenCalledWith({
            event: "landing_cta_clicked",
            ctaName,
          })
        }
      },
    )
  })

  describe("pricing checkout instrumentation", () => {
    it("pushes only the approved required pricing fields", () => {
      trackPricingView({ auth_state: "guest", current_plan: "none", email: "ignored@example.com" } as never)
      trackPricingCtaClick({
        plan_id: "house",
        cta_action: "choose_plan",
        auth_state: "signed_in",
        current_plan: "studio",
        entry_point: "pricing_page",
        user_id: "ignored",
      } as never)

      expect(mockSendGTMEvent.mock.calls).toEqual([
        [{ event: "pricing_view", auth_state: "guest", current_plan: "none" }],
        [{
          event: "pricing_cta_click",
          plan_id: "house",
          cta_id: "pricing_house",
          cta_action: "choose_plan",
          auth_state: "signed_in",
          current_plan: "studio",
          entry_point: "pricing_page",
        }],
      ])
    })

    it("uses fixed plan and current-plan enums", () => {
      expect(toAnalyticsPlanId("studio")).toBe("studio")
      expect(toAnalyticsPlanId("enterprise")).toBeNull()
      expect(toAnalyticsCurrentPlan("house")).toBe("house")
      expect(toAnalyticsCurrentPlan("enterprise")).toBe("unknown")
      expect(toAnalyticsCurrentPlan("house", true)).toBe("founder")
    })

    it("pushes a GA4-compatible checkout payload from stable plan metadata", () => {
      trackBeginCheckout({ plan_id: "studio", currency: "usd", value: 20, entry_point: "billing_sheet" })
      expect(mockSendGTMEvent).toHaveBeenCalledWith({
        event: "begin_checkout",
        currency: "USD",
        value: 20,
        items: [{ item_id: "studio", item_name: "Studio", price: 20, quantity: 1 }],
        entry_point: "billing_sheet",
      })
    })

    it.each([
      { plan_id: "studio", currency: "invalid", value: 20, entry_point: "pricing_page" },
      { plan_id: "studio", currency: "USD", value: -1, entry_point: "pricing_page" },
      { plan_id: "studio", currency: "USD", value: Number.NaN, entry_point: "pricing_page" },
    ])("drops invalid checkout data", (payload) => {
      trackBeginCheckout(payload as never)
      expect(mockSendGTMEvent).not.toHaveBeenCalled()
    })

    it("does not break the product path when GTM throws", () => {
      mockSendGTMEvent.mockImplementationOnce(() => { throw new Error("blocked") })
      expect(() => trackPricingView({ auth_state: "guest", current_plan: "none" })).not.toThrow()
    })
  })


})

it("does not queue public business events after explicit denial", () => {
  vi.clearAllMocks()
  vi.stubGlobal("window", { location: new URL("https://alook.ai/pricing") })
  vi.stubGlobal("document", { cookie: "alook_analytics_consent=v1.denied" })
  trackPricingView({ auth_state: "guest", current_plan: "none" })
  trackGithubOutboundClicked("blog")
  trackContactHandleCopied()
  expect(mockSendGTMEvent).not.toHaveBeenCalled()
  expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalled()
})

it.each(["http://localhost:3000", "https://preview.alook.ai"])("does not queue production public GA events on %s", origin => {
  vi.clearAllMocks()
  vi.stubGlobal("window", { location: new URL(origin + "/pricing") })
  trackPricingView({ auth_state: "guest", current_plan: "none" })
  expect(mockSendGTMEvent).not.toHaveBeenCalled()
})

it("keeps checkout behavior fail-open if currency validation throws", () => {
  const supported = vi.spyOn(Intl, "supportedValuesOf").mockImplementation(() => { throw new Error("unavailable") })
  try {
    expect(() => trackBeginCheckout({ plan_id: "studio", currency: "USD", value: 20, entry_point: "pricing_page" })).not.toThrow()
  } finally { supported.mockRestore() }
})

it("skips GTM, WAE, and CTA events inside ?embed=1 or iframe contexts", () => {
  vi.clearAllMocks()
  vi.stubGlobal("window", { location: new URL("https://alook.ai/pricing?embed=1") })
  trackPricingView({ auth_state: "guest", current_plan: "none" })
  trackPricingCtaClick({
    plan_id: "studio",
    cta_action: "choose_plan",
    auth_state: "guest",
    current_plan: "none",
    entry_point: "pricing_page",
  })
  trackLandingCtaClicked({ cta_name: "get_started" }, "/sign-in")
  trackBlogNewsletterSubscribed({ placement: "end" })
  vi.stubGlobal("window", { self: {}, top: {}, location: new URL("https://alook.ai/pricing") })
  trackGithubOutboundClicked("blog")
  trackContactHandleCopied()
  expect(mockSendGTMEvent).not.toHaveBeenCalled()
  expect(mocks.product).not.toHaveBeenCalled()
  expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalled()
})
