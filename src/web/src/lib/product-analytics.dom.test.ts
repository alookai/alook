import { runInNewContext } from "node:vm"
import analyticsDocument from "../../public/analytics-events.html?raw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent } from "@/test/react-dom-harness"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { createStore } from "@tanstack/store"
import { drainCommunityFunnelEvents, drainInvitedHumanJoined, _resetCommunityFunnelAnalyticsForTesting } from "./community/funnel-analytics"
const mocks = vi.hoisted(() => ({ consent: null as string | null }))
vi.mock("@/lib/analytics-consent", async original => ({ ...await original<typeof import("@/lib/analytics-consent")>(), readAnalyticsConsent: () => mocks.consent }))
import { GOOGLE_ADS_SIGNUP_DESTINATION, GOOGLE_ADS_TRACKING_ENABLED, ONBOARDING_ANALYTICS_STAGES } from "./product-analytics-contract"
import { armFirstHumanMessageActivation, bindPendingFirstHumanMessageAccount, captureFirstHumanMessage, captureProductAnalytics, clearUnboundFirstHumanMessageActivation, hydratePendingFirstHumanMessageActivation, markAuthSignInStart, type ProductAnalyticsInput } from "./product-analytics"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "./analytics-foundation"
import { trackCommunityRuntimeConnected, trackFirstAgentReplyPersisted, trackLandingCtaClicked, trackPricingCtaClick, trackPricingView, trackBeginCheckout } from "./analytics"
import { GOOGLE_ADS_SIGNUP_FRAME_ID } from "./analytics-consent"
import { handoffLandingSignInCta, takeLandingSignInCta } from "./landing-sign-in-cta"

function setOrigin(origin: string) {
  Reflect.get(globalThis, "jsdom").reconfigure({ url: origin })
}

beforeEach(() => {
  setOrigin("https://alook.ai")
  window.history.replaceState(null, "", "/sign-in")
  window.dataLayer = []
  document.getElementById("alook-product-events")?.remove()
  document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID)?.remove()
  document.cookie = "_ga=; Max-Age=0; Path=/"
  sessionStorage.clear()
  _resetCommunityFunnelAnalyticsForTesting()
  mocks.consent = null
  vi.stubGlobal("fetch", vi.fn())
})
afterEach(() => vi.unstubAllGlobals())
function loadFrame() {
  const frame = document.getElementById("alook-product-events") as HTMLIFrameElement
  const send = vi.fn()
  Object.defineProperty(frame.contentWindow, "sendProductEvent", { value: send, configurable: true })
  fireEvent.load(frame)
  return { frame, send }
}

it.each(["denied", "native", "retired", "reactivated"] as const)("suppresses both claimed conversion events when the iframe loads after %s", async change => {
  window.history.replaceState(null, "", "/c/me")
  const lifecycle = createStore({ active: true, generation: 1 })
  vi.mocked(fetch).mockResolvedValue(Response.json({ events: [
    { event: "runtime_connected", surface: "community", connection_type: "local_daemon" },
    { event: "first_agent_reply_persisted", surface: "community", conversation_type: "dm" },
  ] }, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } }))
  await drainCommunityFunnelEvents(lifecycle)
  expect(fetch).toHaveBeenCalledOnce()
  expect(document.getElementById("alook-product-events")).not.toBeNull()
  if (change === "denied") mocks.consent = "denied"
  else if (change === "native") vi.stubGlobal("__TAURI__", {})
  else {
    lifecycle.setState(state => ({ active: false, generation: state.generation + 1 }))
    if (change === "reactivated") lifecycle.setState(state => ({ ...state, active: true }))
  }
  const { send } = loadFrame()
  expect(send).not.toHaveBeenCalled()
  expect(window.dataLayer).toEqual([])
})

describe("frontend product analytics", () => {
  it("keeps GA4 sign_up active while pausing the Google Ads signup iframe by default", async () => {
    expect(GOOGLE_ADS_TRACKING_ENABLED).toBe(false)
    window.history.replaceState(null, "", "/c/me?token=private-token")
    await captureProductAnalytics({ event: "sign_up", method: "email" })
    expect(document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID)).toBeNull()
    const { send } = loadFrame()
    expect(send).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", params: { client_type: "web", method: "email" } })
    expect(window.dataLayer).toEqual([])
  })

  it.each(["allowed", "denied", "retired"] as const)("routes a completed signup with Google Ads re-enabled when %s", async state => {
    window.history.replaceState(null, "", "/c/me?token=private-token")
    const assertCurrent = vi.fn()
    await captureProductAnalytics({ event: "sign_up", method: "email" }, assertCurrent, { googleAdsEnabled: true })
    const adsFrame = document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID) as HTMLIFrameElement
    expect(adsFrame.getAttribute("src")).toBe("/analytics-events.html#signup")
    expect(adsFrame.referrerPolicy).toBe("no-referrer")
    const sendAds = vi.fn()
    Object.defineProperty(adsFrame.contentWindow, "sendSignupConversion", { value: sendAds })
    if (state === "denied") mocks.consent = "denied"
    if (state === "retired") assertCurrent.mockImplementation(() => { throw new Error("retired") })
    fireEvent.load(adsFrame)
    const { send } = loadFrame()
    if (state === "allowed") {
      expect(sendAds).toHaveBeenCalledExactlyOnceWith(GOOGLE_ADS_SIGNUP_DESTINATION)
      expect(send).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", params: { client_type: "web", method: "email" } })
    } else {
      expect(sendAds).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    }
    expect(window.dataLayer).toEqual([])
  })
  it("carries the actual connection and reply helpers through the private-page document", () => {
    window.history.replaceState(null, "", "/c/channels/private-server/private-channel?token=private-token")
    document.cookie = "_ga=GA1.1.100.200; Path=/"
    const identity = document.cookie
    trackCommunityRuntimeConnected()
    trackFirstAgentReplyPersisted("thread")
    expect(document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID)).toBeNull()
    expect(document.getElementById("alook-product-events")).not.toBeNull()
    const { send } = loadFrame()
    expect(send.mock.calls.map(([event]) => event)).toEqual([
      { event: "runtime_connected", params: { client_type: "web", surface: "community", connection_type: "local_daemon" } },
      { event: "first_agent_reply_persisted", params: { client_type: "web", surface: "community", conversation_type: "thread" } },
    ])
    expect(window.dataLayer).toEqual([])
    expect(document.cookie).toBe(identity)
    expect(JSON.stringify(send.mock.calls)).not.toContain("private-")
  })
  it("sends the safe authentication reason through the existing analytics document", async () => {
    await captureProductAnalytics({ event: "sign_in_failed", method: "google", failureStage: "social_start", error: { code: "INVALID_ORIGIN", status: 403, message: "private@example.test token=secret" } })
    const { send } = loadFrame()
    expect(send).toHaveBeenCalledExactlyOnceWith({ event: "sign_in_failed", params: { client_type: "web", method: "google", failure_stage: "social_start", error_code: "INVALID_ORIGIN", error_reason: "Invalid origin", http_status: "403" } })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("sends normalized provider_callback failures and omits unknown methods", async () => {
    await captureProductAnalytics({ event: "sign_in_failed", method: "google", failureStage: "provider_callback", error: { code: "access_denied" } })
    const { send } = loadFrame()
    await captureProductAnalytics({ event: "sign_in_failed", method: "", failureStage: "provider_callback", error: { code: "private@example.test" } })
    expect(send.mock.calls).toEqual([
      [{ event: "sign_in_failed", params: { client_type: "web", method: "google", failure_stage: "provider_callback", error_code: "ACCESS_DENIED", error_reason: "Access denied" } }],
      [{ event: "sign_in_failed", params: { client_type: "web", failure_stage: "provider_callback", error_code: "UNKNOWN_ERROR", error_reason: "No recognized error detail returned" } }],
    ])
    expect(JSON.stringify(send.mock.calls)).not.toContain("private@example.test")
    expect(fetch).not.toHaveBeenCalled()
  })

  it("uses only a static GA4 document and never the backend collection endpoint", async () => {
    await captureProductAnalytics({ event: "login_page_view" })
    const { frame, send } = loadFrame()
    expect(frame.getAttribute("src")).toBe("/analytics-events.html")
    expect(frame.referrerPolicy).toBe("no-referrer")
    expect(send).toHaveBeenCalledWith({ event: "login_page_view", params: { client_type: "web" } })
    expect(fetch).not.toHaveBeenCalled()
  })
  it("reuses the existing public Google tag without loading another document", async () => {
    window.history.replaceState(null, "", "/")
    await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "get_started" })
    expect(Array.from(window.dataLayer![0] as ArrayLike<unknown>)).toEqual([
      "event",
      "landing_cta_clicked",
      { client_type: "web", cta_name: "get_started", send_to: "G-STBCL8F4ZY" },
    ])
    expect(document.getElementById("alook-product-events")).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })
  it("carries a cold signup click through document navigation to the finite sender once", () => {
    window.history.replaceState(null, "", "/blog/introducing-alook?utm_campaign=source-query")
    trackLandingCtaClicked({ cta_name: "get_started" }, "/sign-in?redirect=private-value")
    expect(window.dataLayer).toEqual([])
    expect(sessionStorage.length).toBe(1)
    expect(sessionStorage.getItem(sessionStorage.key(0)!)).not.toMatch(/source-query|private-value/)
    expect(takeLandingSignInCta()).toBeNull()
    window.history.replaceState(null, "", "/sign-in")
    const cta = takeLandingSignInCta()!
    void captureProductAnalytics({ event: "landing_cta_clicked", ...cta })
    const { send } = loadFrame()
    expect(send).toHaveBeenCalledExactlyOnceWith({ event: "landing_cta_clicked", params: { client_type: "web", cta_name: "get_started", source_path: "/blog/introducing-alook" } })
    expect(takeLandingSignInCta()).toBeNull()
    expect(sessionStorage.length).toBe(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(["before", "after"])("discards a signup click when consent is denied %s navigation", phase => {
    window.history.replaceState(null, "", "/")
    if (phase === "before") mocks.consent = "denied"
    trackLandingCtaClicked({ cta_name: "get_started" }, "/sign-in")
    expect(sessionStorage.length).toBe(phase === "before" ? 0 : 1)
    mocks.consent = "denied"
    window.history.replaceState(null, "", "/sign-in")
    expect(takeLandingSignInCta()).toBeNull()
    expect(sessionStorage.length).toBe(0)
    expect(window.dataLayer).toEqual([])
  })

  it("keeps modified clicks and other origins on the public sender", () => {
    window.history.replaceState(null, "", "/")
    const anchor = document.createElement("a")
    anchor.href = "/sign-in"
    trackLandingCtaClicked({ cta_name: "get_started" }, {
      currentTarget: anchor, button: 0, ctrlKey: true,
    } as import("react").MouseEvent<HTMLAnchorElement>)
    trackLandingCtaClicked({ cta_name: "get_started" }, "https://example.com/sign-in")
    expect(sessionStorage.length).toBe(0)
    expect(window.dataLayer?.map((command) => Array.from(command as ArrayLike<unknown>))).toEqual([
      ["event", "landing_cta_clicked", { client_type: "web", cta_name: "get_started", send_to: "G-STBCL8F4ZY" }],
      ["event", "landing_cta_clicked", { client_type: "web", cta_name: "get_started", send_to: "G-STBCL8F4ZY" }],
    ])
  })

  it("drops expired handoffs and uses the original sender if tab storage is unavailable", () => {
    window.history.replaceState(null, "", "/")
    const now = Date.now()
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    const storage = vi.spyOn(Storage.prototype, "setItem")
    try {
      trackLandingCtaClicked({ cta_name: "get_started" }, "/sign-in")
      clock.mockReturnValue(now + 60_001)
      window.history.replaceState(null, "", "/sign-in")
      expect(takeLandingSignInCta()).toBeNull()
      expect(sessionStorage.length).toBe(0)

      window.history.replaceState(null, "", "/")
      storage.mockImplementationOnce(() => { throw new Error("Storage unavailable") })
      trackLandingCtaClicked({ cta_name: "get_started" }, "/sign-in")
      expect(Array.from(window.dataLayer![0] as ArrayLike<unknown>)).toEqual([
        "event",
        "landing_cta_clicked",
        { client_type: "web", cta_name: "get_started", send_to: "G-STBCL8F4ZY" },
      ])
    } finally {
      storage.mockRestore()
      clock.mockRestore()
    }
  })

  it("does not wait for the document or network before finishing the event call", async () => {
    await expect(captureProductAnalytics({ event: "onboarding_enter_clicked", serverId: "private-server" })).resolves.toBeUndefined()
    expect(document.getElementById("alook-product-events")?.getAttribute("data-ready")).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })
  it("reuses normal browser identity and accepts repeated events without dedupe", async () => {
    document.cookie = "_ga=GA1.1.100.200; Path=/"
    await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "get_started" })
    const { send } = loadFrame()
    const identity = document.cookie
    await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "get_started" })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0])
    expect(document.cookie).toBe(identity)
  })
  it("does not pass private ids, tokens or unapproved dimension values to GA4", async () => {
    await captureProductAnalytics({ event: "onboarding_enter_clicked", serverId: "private-server" })
    const { send } = loadFrame()
    await captureProductAnalytics({ event: "invitation_link_visit", token: "private-token" })
    await captureProductAnalytics({ event: "sign_up", method: "private-email@example.test" })
    expect(JSON.stringify(send.mock.calls)).not.toContain("private-")
    expect(send.mock.calls.map(([event]) => event.params)).toEqual([{ client_type: "web" }, { client_type: "web" }, { client_type: "web" }])
  })
  it("does not load or send in unconfirmed native and explicitly denied browsers", async () => {
    vi.stubGlobal("__TAURI__", {}); await captureProductAnalytics({ event: "login_page_view" })
    Reflect.deleteProperty(window, "__TAURI__"); mocks.consent = "denied"; await captureProductAnalytics({ event: "login_page_view" })
    expect(document.getElementById("alook-product-events")).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })
  it("rechecks denial before a delayed document can send", async () => {
    sessionStorage.setItem("alook:landing-attribution", JSON.stringify({
      pageLocation: "https://alook.ai/?utm_source=google",
      pageReferrer: "https://www.google.com/",
      expiresAt: Date.now() + 60_000,
    }))
    await captureProductAnalytics({ event: "login_page_view" })
    mocks.consent = "denied"
    const { send } = loadFrame()
    expect(send).not.toHaveBeenCalled()
    expect(document.getElementById("alook-product-events")).toBeNull()
    expect(sessionStorage.getItem("alook:landing-attribution")).toBeNull()
  })
  it("isolates a failing frontend sender from product navigation", async () => {
    await captureProductAnalytics({ event: "login_page_view" })
    const { send } = loadFrame()
    send.mockImplementation(() => { throw new Error("offline") })
    await expect(captureProductAnalytics({ event: "onboarding_enter_clicked", serverId: "server" })).resolves.toBeUndefined()
  })
  it("finishes without a backend fallback when the analytics document cannot attach", async () => {
    const append = vi.spyOn(document.body, "appendChild").mockImplementationOnce(() => { throw new Error("DOM insertion blocked") })
    try {
      await expect(captureProductAnalytics({ event: "onboarding_enter_clicked", serverId: "server" })).resolves.toBeUndefined()
      expect(append).toHaveBeenCalledOnce()
      expect(document.getElementById("alook-product-events")).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
    } finally { append.mockRestore() }
  })
})

const addedEvents = ["community_onboarding_completed", "human_invitation_sent", "human_invitation_copied", "invited_human_joined"] as const
it.each(addedEvents)("sends only the finite %s name, without private or unrelated business fields", async (event) => {
  await captureProductAnalytics({ event, method: "email", serverId: "private-id", token: "private-token" } as ProductAnalyticsInput)
  const { send } = loadFrame()
  expect(send).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith({ event, params: { client_type: "web" } })
})

it.each(addedEvents)("does not send or attach %s for unconfirmed native or explicit denial", async event => {
  vi.stubGlobal("__TAURI__", {})
  await captureProductAnalytics({ event })
  Reflect.deleteProperty(window, "__TAURI__"); mocks.consent = "denied"
  await captureProductAnalytics({ event })
  expect(document.getElementById("alook-product-events")).toBeNull()
})

it("rejects unknown event names before either public or isolated transport", async () => {
  const input: ProductAnalyticsInput = JSON.parse('{"event":"private-arbitrary-event"}')
  await captureProductAnalytics(input)
  window.history.replaceState(null, "", "/")
  await captureProductAnalytics(input)
  expect(document.getElementById("alook-product-events")).toBeNull()
  expect(window.dataLayer).toEqual([])
})

it("does not publish a queued event after its original owner retires", async () => {
  let active = true
  await captureProductAnalytics({ event: "invited_human_joined" }, () => { if (!active) throw new Error("retired") })
  active = false
  const { send } = loadFrame()
  expect(send).not.toHaveBeenCalled()
})

it.each([
  { event: "sign_up", method: "email" },
  { event: "sign_in_success", method: "google" },
  { event: "sign_in_failed", method: "github", failureStage: "social_start", error: { code: "PROVIDER_NOT_FOUND", status: 404 } },
] as const)("retains the existing $event dimensions", async input => {
  await captureProductAnalytics(input)
  const { send } = loadFrame()
  expect(send).toHaveBeenCalledWith({ event: input.event, params: { client_type: "web", method: input.method, ...("failureStage" in input ? { failure_stage: input.failureStage, error_code: "PROVIDER_NOT_FOUND", error_reason: "Provider not found", http_status: "404" } : {}) } })
})

it("does not send a detached event frame after consent is granted again", async () => {
  await captureProductAnalytics({ event: "invited_human_joined" })
  const frame = document.getElementById("alook-product-events") as HTMLIFrameElement
  const send = vi.fn()
  Object.defineProperty(frame.contentWindow, "sendProductEvent", { value: send, configurable: true })
  frame.remove()
  mocks.consent = "granted"
  fireEvent.load(frame)
  expect(send).not.toHaveBeenCalled()
})


it.each(["http://localhost:3000", "https://preview.alook.ai", "https://alook.ai.evil.test", "http://alook.ai", "https://alook.ai:444"])("does not attach or send product events on %s", async origin => {
  setOrigin(origin)
  for (const path of ["/", "/sign-in", "/c/me"]) {
    window.history.replaceState(null, "", path)
    await captureProductAnalytics({ event: "login_page_view" })
    await captureProductAnalytics({ event: "community_onboarding_started" })
    await captureProductAnalytics({ event: "community_onboarding_stage_completed", stage: "harness" })
    await captureProductAnalytics({ event: "community_onboarding_skipped", stage: "machine" })
  }
  expect(document.getElementById("alook-product-events")).toBeNull()
  expect(window.dataLayer).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
})

it.each(ONBOARDING_ANALYTICS_STAGES)("sends safe completed and skipped %s stage through both transports", async stage => {
  for (const event of ["community_onboarding_stage_completed", "community_onboarding_skipped"] as const) {
    await captureProductAnalytics({ event, stage, token: "private" } as ProductAnalyticsInput)
  }
  const { send } = loadFrame()
  expect(send.mock.calls).toEqual([
    [{ event: "community_onboarding_stage_completed", params: { client_type: "web", stage } }],
    [{ event: "community_onboarding_skipped", params: { client_type: "web", stage } }],
  ])
  window.history.replaceState(null, "", "/")
  await captureProductAnalytics({ event: "community_onboarding_stage_completed", stage })
  expect(Array.from(window.dataLayer![0] as ArrayLike<unknown>)).toEqual([
    "event",
    "community_onboarding_stage_completed",
    { client_type: "web", stage, send_to: "G-STBCL8F4ZY" },
  ])
})

it.each([undefined, "complete", "identity", "bot", "dm", "server", "private@example.test"])("drops unsupported or missing %s stage before either transport", async stage => {
  for (const path of ["/c/me", "/"]) {
    window.history.replaceState(null, "", path)
    for (const event of ["community_onboarding_stage_completed", "community_onboarding_skipped"] as const) await captureProductAnalytics({ event, stage } as ProductAnalyticsInput)
  }
  expect(document.getElementById("alook-product-events")).toBeNull()
  expect(window.dataLayer).toEqual([])
})

it.each([
  { event: "community_onboarding_started" },
  { event: "community_onboarding_stage_completed", stage: "harness" },
  { event: "community_onboarding_skipped", stage: "machine" },
] as const)("excludes unconfirmed native and denied browsers for $event", async input => {
  vi.stubGlobal("__TAURI__", {})
  await captureProductAnalytics(input)
  Reflect.deleteProperty(window, "__TAURI__"); mocks.consent = "denied"
  await captureProductAnalytics(input)
  expect(document.getElementById("alook-product-events")).toBeNull()
})

it("carries real billing helpers through the private document with ecommerce fields", () => {
  window.history.replaceState(null, "", "/c/me/bots?settings=billing")
  trackPricingCtaClick({ plan_id: "studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet" })
  trackBeginCheckout({ plan_id: "studio", currency: "usd", value: 20, entry_point: "billing_sheet" })
  expect(document.getElementById("alook-product-events")).not.toBeNull()
  const { send } = loadFrame()
  expect(send.mock.calls.map(([input]) => input)).toEqual([
    { event: "pricing_cta_click", params: { client_type: "web", plan_id: "studio", cta_id: "billing_studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet" } },
    { event: "begin_checkout", params: { client_type: "web", currency: "USD", value: 20, items: [{ item_id: "studio", item_name: "Studio", price: 20, quantity: 1 }], entry_point: "billing_sheet" } },
  ])
  expect(window.dataLayer).toEqual([])
})

it("drops an invalid CTA instead of emitting an unqualified bare click", async () => {
  await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "private@example.test" })
  expect(document.getElementById("alook-product-events")).toBeNull()
  expect(window.dataLayer).toEqual([])
})

it.each(["cta", "checkout"] as const)("suppresses a delayed billing %s after the captured owner retires", async event => {
  window.history.replaceState(null, "", "/c/me/bots")
  let active = true
  const guard = () => { if (!active) throw new DOMException("retired", "AbortError") }
  if (event === "cta") trackPricingCtaClick({ plan_id: "house", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet" }, guard)
  else trackBeginCheckout({ plan_id: "house", currency: "USD", value: 40, entry_point: "billing_sheet" }, guard)
  active = false
  const { send } = loadFrame()
  expect(send).not.toHaveBeenCalled()
})

it.each(["cta", "checkout"] as const)("does not create a private billing %s document under denial or unconfirmed native", async event => {
  window.history.replaceState(null, "", "/c/me/bots")
  const send = () => event === "cta"
    ? trackPricingCtaClick({ plan_id: "studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet" })
    : trackBeginCheckout({ plan_id: "studio", currency: "USD", value: 20, entry_point: "billing_sheet" })
  mocks.consent = "denied"; await send()
  mocks.consent = null; vi.stubGlobal("__TAURI__", {}); await send()
  expect(document.getElementById("alook-product-events")).toBeNull()
})

it("fences captureFirstHumanMessage at delayed document load", () => {
  localStorage.clear()
  let active = true
  const guard = () => { if (!active) throw new DOMException("retired", "AbortError") }
  armFirstHumanMessageActivation({ accountId: "owner", entrySource: "web_direct" })
  captureFirstHumanMessage("owner", "dm", guard)
  active = false
  const { send } = loadFrame()
  expect(send).not.toHaveBeenCalled()
  localStorage.clear()
})

function setNative(platform: string, formFactor = "desktop") {
  vi.stubGlobal("__TAURI__", {})
  vi.stubGlobal("__ALOOK_NATIVE_RUNTIME__", { platform, formFactor })
}

function loadEventDocument(frame: HTMLIFrameElement) {
  const openTag = "<script>"
  const closeTag = "</script>"
  const scriptStart = analyticsDocument.indexOf(openTag)
  const scriptEnd = scriptStart === -1 ? -1 : analyticsDocument.indexOf(closeTag, scriptStart + openTag.length)
  const script = scriptStart === -1 || scriptEnd === -1 ? undefined : analyticsDocument.slice(scriptStart + openTag.length, scriptEnd)
  const target = frame.contentWindow
  if (!script || !target) throw new Error("Missing analytics document")
  expect(target.location.origin).toBe(window.location.origin)
  Object.defineProperty(target, "sessionStorage", { value: window.sessionStorage, configurable: true })
  const scripts: { src: string }[] = []
  const inert = { cookie: target.document.cookie, createElement: () => ({}), head: { appendChild: (tag: { src: string }) => scripts.push(tag) } }
  runInNewContext(script, { window: target, document: inert, location: new URL(frame.src), URL })
  fireEvent.load(frame)
  const commands = target.dataLayer!.map((command) => Array.from(command as ArrayLike<unknown>))
  return { events: commands.filter(([name]) => name === "event"), scripts }
}

describe("Desktop product analytics", () => {
  it.each([
    ["legacy", "working", null],
    ["legacy", "missing", "granted"],
    ["invited", "working", "granted"],
    ["invited", "denied before load", null],
  ] as const)("observes %s claim before a %s sender with %s consent", async (scope, state, consent) => {
    window.history.replaceState(null, "", "/c/me")
    setNative("macos")
    mocks.consent = consent
    const invited = scope === "invited"
    const drain = invited ? drainInvitedHumanJoined : drainCommunityFunnelEvents
    const event = invited
      ? { event: "invited_human_joined", surface: "community" }
      : { event: "first_agent_reply_persisted", surface: "community", conversation_type: "dm" }
    const headers = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
    const order: string[] = []
    const observe = (step: string) => {
      const frame = document.getElementById("alook-product-events") as HTMLIFrameElement | null
      order.push(step, !frame ? "absent" : frame.contentWindow && "sendProductEvent" in frame.contentWindow ? "sender" : "no sender")
    }
    vi.mocked(fetch).mockImplementationOnce(async () => {
      observe("POST")
      const response = Response.json({ events: [event] }, { headers })
      const read = response.json.bind(response)
      response.json = async () => {
        const payload: unknown = await read()
        observe("JSON")
        return payload
      }
      return response
    })
    await drain(createStore({ active: true, generation: 1 }), { onResult: ok => observe(`result ${ok}`) })
    observe("resolved")
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      invited ? "/api/community/analytics/funnel-events?event=invited_human_joined" : "/api/community/analytics/funnel-events",
      expect.objectContaining({ method: "POST", headers, credentials: "same-origin", cache: "no-store" }),
    )
    expect(order).toEqual(["POST", "absent", "JSON", "absent", "result true", "no sender", "resolved", "no sender"])
    const frame = document.getElementById("alook-product-events") as HTMLIFrameElement
    const target = frame.contentWindow!
    expect(target.dataLayer).toBeUndefined()
    if (state === "missing") {
      fireEvent.load(frame)
      expect(frame.dataset.ready).toBe("true")
      expect("sendProductEvent" in target).toBe(false)
      expect(target.dataLayer).toBeUndefined()
    } else if (state === "denied before load") {
      sessionStorage.setItem("alook:landing-attribution", "stale")
      mocks.consent = "denied"
      expect(loadFrame().send).not.toHaveBeenCalled()
      expect(frame.isConnected).toBe(false)
      expect(sessionStorage.getItem("alook:landing-attribution")).toBeNull()
    } else {
      const { events } = loadEventDocument(frame)
      expect(events).toEqual([["event", event.event, expect.objectContaining({
        client_type: "desktop",
        send_to: "G-STBCL8F4ZY",
        ...(!invited && { surface: "community", conversation_type: "dm" }),
      })]])
    }
    expect(window.dataLayer).toEqual([])
  })

  it.each(["__ALOOK_NATIVE_RUNTIME__", "__TAURI_INTERNALS__"])("does not treat a lone %s marker as Web or confirmed Desktop", async marker => {
    vi.stubGlobal(marker, { platform: "macos", formFactor: "desktop" })
    await captureProductAnalytics({ event: "sign_up", method: "email" })
    await captureProductAnalytics({ event: "sign_up", method: "email" }, undefined, { googleAdsEnabled: true })
    await drainCommunityFunnelEvents(createStore({ active: true, generation: 1 }))
    expect(fetch).not.toHaveBeenCalled()
    expect(document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID)).toBeNull()
    expect(document.getElementById("alook-product-events")).toBeNull()
  })

  it.each([
    ["web", null, false],
    ["web", null, true],
    ["macos", "desktop", false],
    ["macos", "desktop", true],
    ["ios", "mobile", false],
    ["ios", "mobile", true],
    ["android", "mobile", false],
    ["android", "mobile", true],
  ] as const)("checks landing storage before %s (%s) signup attachment with googleAdsEnabled=%s", async (platform, formFactor, googleAdsEnabled) => {
    window.history.replaceState(null, "", "/c/me")
    if (formFactor) setNative(platform, formFactor)
    if (formFactor === "mobile") mocks.consent = "granted"
    const key = "alook:landing-attribution"
    const landing = JSON.stringify({ pageLocation: "https://alook.ai/?utm_source=fixture", pageReferrer: "", expiresAt: Date.now() + 60_000 })
    sessionStorage.setItem(key, landing)
    const attached: [string, string | null][] = []
    const append = document.body.appendChild.bind(document.body)
    const spy = vi.spyOn(document.body, "appendChild").mockImplementation(node => {
      if (node instanceof HTMLIFrameElement) attached.push([node.getAttribute("src")!, sessionStorage.getItem(key)])
      return append(node)
    })
    try {
      await captureProductAnalytics(
        { event: "sign_up", method: "email" },
        undefined,
        googleAdsEnabled ? { googleAdsEnabled: true } : undefined,
      )
    } finally { spy.mockRestore() }
    const ads = document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID) as HTMLIFrameElement | null
    const product = document.getElementById("alook-product-events") as HTMLIFrameElement | null
    if (formFactor === "mobile") {
      expect(attached).toEqual([])
      expect(ads).toBeNull()
      expect(product).toBeNull()
      expect(sessionStorage.getItem(key)).toBe(landing)
      expect(window.dataLayer).toEqual([])
      return
    }
    if (platform === "web") {
      if (googleAdsEnabled) {
        expect(attached).toEqual([["/analytics-events.html#signup", landing], ["/analytics-events.html", landing]])
        expect(loadEventDocument(ads!).events).toEqual([["event", "conversion", expect.objectContaining({ send_to: GOOGLE_ADS_SIGNUP_DESTINATION })]])
      } else {
        expect(attached).toEqual([["/analytics-events.html", landing]])
        expect(ads).toBeNull()
      }
    } else {
      expect(attached).toEqual([["/analytics-events.html", null]])
      expect(ads).toBeNull()
    }
    const { events, scripts } = loadEventDocument(product!)
    expect(scripts).toEqual([{ async: true, src: "https://www.googletagmanager.com/gtag/js?id=G-STBCL8F4ZY" }])
    expect(events).toEqual([
      ...(platform === "web" ? [["event", "page_view", expect.objectContaining({ page_location: "https://alook.ai/?utm_source=fixture" })]] : []),
      ["event", "sign_up", expect.objectContaining({ client_type: platform === "web" ? "web" : "desktop", method: "email", send_to: "G-STBCL8F4ZY" })],
    ])
    expect(sessionStorage.getItem(key)).toBeNull()
    expect(window.dataLayer).toEqual([])
  })

  it("blocks a Web signup conversion loading after a switch to Desktop", async () => {
    await captureProductAnalytics({ event: "sign_up", method: "email" }, undefined, { googleAdsEnabled: true })
    setNative("windows")
    expect(loadEventDocument(document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID) as HTMLIFrameElement)).toEqual({ events: [], scripts: [] })
    expect(loadEventDocument(document.getElementById("alook-product-events") as HTMLIFrameElement).events)
      .toEqual([["event", "sign_up", expect.objectContaining({ client_type: "web", method: "email" })]])
  })

  it("discards native landing attribution even without signup and sends first_human_message once", () => {
    localStorage.clear()
    setNative("linux")
    mocks.consent = "granted"
    sessionStorage.setItem("alook:landing-attribution", "stale")
    armFirstHumanMessageActivation({ accountId: "owner", entrySource: "desktop" })
    captureFirstHumanMessage("owner", "channel")
    expect(sessionStorage.getItem("alook:landing-attribution")).toBeNull()
    captureFirstHumanMessage("owner", "dm")
    const { events } = loadEventDocument(document.getElementById("alook-product-events") as HTMLIFrameElement)
    expect(events.map(([, event, params]) => [event, params])).toEqual([
      ["first_human_message", expect.objectContaining({ client_type: "desktop", conversation_type: "channel", entry_source: "desktop" })],
    ])
    localStorage.clear()
  })

  it.each([
    ["ios", "mobile", "granted"], ["android", "mobile", "granted"],
    ["android", "desktop", "granted"], ["macos", "mobile", "granted"],
    ["unknown", "desktop", "granted"], ["macos", "desktop", "denied"],
  ])("blocks capture and both scopes on %s / %s with %s consent", async (platform, formFactor, consent) => {
    setNative(platform, formFactor)
    mocks.consent = consent
    const lifecycle = createStore({ active: true, generation: 1 })
    const onResult = vi.fn()
    await captureProductAnalytics({ event: "sign_up", method: "email" })
    await captureProductAnalytics({ event: "sign_up", method: "email" }, undefined, { googleAdsEnabled: true })
    await drainCommunityFunnelEvents(lifecycle, { onResult })
    await drainInvitedHumanJoined(lifecycle, { onResult })
    expect(onResult.mock.calls).toEqual([[false], [false]])
    expect(fetch).not.toHaveBeenCalled()
    expect(document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID)).toBeNull()
    expect(document.getElementById("alook-product-events")).toBeNull()
    expect(window.dataLayer).toEqual([])
  })

  it("forwards entry_source, desktop_download_clicked, web_desktop_prompt_action, and first_human_message strictly", async () => {
    localStorage.clear()
    await captureProductAnalytics({ event: "login_page_view", entrySource: "invite" })
    await captureProductAnalytics({ event: "sign_up", method: "google", entrySource: "web_landing" })
    await captureProductAnalytics({ event: "desktop_download_clicked", surface: "web_prompt", platform: "macos", delivery: "direct_installer" })
    await captureProductAnalytics({ event: "web_desktop_prompt_action", action: "shown", variant: "desktop_download", platform: "macos" })
    await captureProductAnalytics({ event: "desktop_download_clicked", surface: "bad" as never, platform: "macos", delivery: "direct_installer" })
    const { send } = loadFrame()
    expect(send.mock.calls).toEqual([
      [{ event: "login_page_view", params: { client_type: "web", entry_source: "invite" } }],
      [{ event: "sign_up", params: { client_type: "web", method: "google", entry_source: "web_landing" } }],
      [{ event: "desktop_download_clicked", params: { client_type: "web", surface: "web_prompt", platform: "macos", delivery: "direct_installer" } }],
      [{ event: "web_desktop_prompt_action", params: { client_type: "web", action: "shown", variant: "desktop_download", platform: "macos" } }],
    ])
  })

  it("arms first_human_message only for fresh signups, isolates accounts, binds invite signups, and fires strictly once across any surface", () => {
    localStorage.clear()
    // Returning user with no pending activation marker never emits first_human_message
    captureFirstHumanMessage("returning-user", "dm")
    expect(document.getElementById("alook-product-events")).toBeNull()

    // Invite signup arms unbound marker, then binds to acct-1 upon community entry
    armFirstHumanMessageActivation({ accountId: null, entrySource: "invite" })
    bindPendingFirstHumanMessageAccount("acct-1")

    // Different account cannot consume acct-1's marker
    captureFirstHumanMessage("acct-2", "channel")
    expect(document.getElementById("alook-product-events")).toBeNull()

    // First message on channel fires once with entry_source and removes marker
    captureFirstHumanMessage("acct-1", "channel")
    captureFirstHumanMessage("acct-1", "dm")
    const { send } = loadFrame()
    expect(send.mock.calls).toEqual([
      [{ event: "first_human_message", params: { client_type: "web", conversation_type: "channel", entry_source: "invite" } }],
    ])

    // Returning sign-in clears unbound markers so they cannot leak across users
    armFirstHumanMessageActivation({ accountId: null, entrySource: "web_landing" })
    clearUnboundFirstHumanMessageActivation()
    captureFirstHumanMessage("acct-3", "thread")
    expect(send).toHaveBeenCalledOnce()

    // Cross-device hydration arms fresh localStorage, preserves existing same-account entrySource, and replaces stale foreign markers
    hydratePendingFirstHumanMessageActivation({ accountId: "acct-4", entrySource: "web_landing" })
    hydratePendingFirstHumanMessageActivation({ accountId: "acct-4", entrySource: "web_direct" })
    expect(JSON.parse(localStorage.getItem("alook:first-human-message-pending")!)).toMatchObject({
      accountId: "acct-4",
      entrySource: "web_landing",
    })
    hydratePendingFirstHumanMessageActivation({ accountId: "acct-5", entrySource: "mobile" })
    const mobilePending = JSON.parse(localStorage.getItem("alook:first-human-message-pending")!) as Record<string, unknown>
    expect(mobilePending).toMatchObject({ accountId: "acct-5" })
    expect(mobilePending.entrySource).toBeUndefined()
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ recorded: true }), { status: 200 }))
    captureFirstHumanMessage("acct-5", "dm")
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/community/analytics/first-human-message",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ conversationType: "dm" }) }),
    )
    expect(send).toHaveBeenLastCalledWith({ event: "first_human_message", params: { client_type: "web", conversation_type: "dm" } })
    localStorage.clear()
  })

  it.each([
    ["web", null, "web"],
    ["macos", "desktop", "desktop"],
    ["windows", "desktop", "desktop"],
    ["linux", "desktop", "desktop"],
  ] as const)("tags key product analytics events on %s (%s) with client_type=%s through the real event document", async (platform, formFactor, expectedClientType) => {
    localStorage.clear()
    if (formFactor) setNative(platform, formFactor)
    await captureProductAnalytics({ event: "login_page_view", entrySource: formFactor ? "desktop" : "web_direct" })
    await captureProductAnalytics({ event: "sign_up", method: "email", entrySource: formFactor ? "desktop" : "web_landing" })
    await captureProductAnalytics({ event: "sign_in_success", method: "google", entrySource: formFactor ? "desktop" : "web_direct" })
    await captureProductAnalytics({ event: "first_human_message", conversationType: "dm", entrySource: formFactor ? "desktop" : "invite" })
    await captureProductAnalytics({ event: "runtime_connected" })
    await captureProductAnalytics({ event: "desktop_download_clicked", surface: "web_prompt", platform: "macos", delivery: "direct_installer" })
    const { events } = loadEventDocument(document.getElementById("alook-product-events") as HTMLIFrameElement)
    expect(events.map(([, name, params]) => [name, (params as Record<string, unknown>).client_type])).toEqual([
      ["login_page_view", expectedClientType],
      ["sign_up", expectedClientType],
      ["sign_in_success", expectedClientType],
      ["first_human_message", expectedClientType],
      ["runtime_connected", expectedClientType],
      ["desktop_download_clicked", expectedClientType],
    ])
  })

  it("mirrors key clicks, pricing views, and auth operations to WAE while enforcing Privacy opt-out", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn<typeof navigator.sendBeacon>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

    trackPricingView({ auth_state: "guest", current_plan: "none" })
    trackPricingCtaClick({ entry_point: "pricing_page", cta_action: "choose_plan", plan_id: "studio", auth_state: "guest", current_plan: "none" })
    await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "hero_sign_in", sourcePath: "/" })
    await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "hero_sign_in", sourcePath: "/12345" })
    await captureProductAnalytics({ event: "desktop_download_clicked", surface: "download_page", platform: "macos", delivery: "direct_installer" })
    await captureProductAnalytics({
      event: "web_desktop_prompt_action",
      variant: "desktop_download",
      action: "dismissed",
    })
    await captureProductAnalytics({ event: "invitation_link_visit", token: "secret-invite-token" })
    await captureProductAnalytics({ event: "sign_in_success", method: "google", entrySource: "web_landing" })
    await captureProductAnalytics({ event: "sign_in_failed", method: "email", failureStage: "verify_code", error: { status: 400, code: "INVALID_OTP" }, entrySource: "web_direct" })
    await vi.dynamicImportSettled()
    flushAnalyticsEvents()

    const firstBatch = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
    expect(firstBatch.events.map((e) => [e.kind, e.name, e.surface, e.target, e.outcome, e.errorCode])).toEqual([
      ["interaction", "page.view", "pricing", "guest", "", ""],
      ["interaction", "cta.click", "pricing_page", "pricing_studio", "", ""],
      ["interaction", "cta.click", "home", "hero_sign_in", "", ""],
      ["interaction", "cta.click", "page", "hero_sign_in", "", ""],
      ["interaction", "download.click", "download_page", "macos_direct_installer", "", ""],
      ["interaction", "prompt.action", "desktop_download", "dismissed", "", ""],
      ["interaction", "invite.visit", "invite", "", "", ""],
      ["operation", "auth.sign_in", "google", "sign_in_success", "ok", ""],
      ["operation", "auth.sign_in", "email", "verify_code", "error", "invalid_otp"],
    ])
    expect(JSON.stringify(firstBatch)).not.toContain("secret-invite-token")

    mocks.consent = "denied"
    await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "hero_sign_in", sourcePath: "/" })
    await captureProductAnalytics({ event: "sign_in_failed", method: "email", failureStage: "send_code", error: new Error("boom"), entrySource: "web_direct" })
    await vi.dynamicImportSettled()
    flushAnalyticsEvents()

    const secondBatch = JSON.parse(await (sendBeacon.mock.calls[1]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
    expect(secondBatch.events.map((e) => [e.kind, e.name, e.outcome])).toEqual([["operation", "auth.sign_in", "error"]])
    resetAnalyticsFoundationForTests()
  })

  it("attaches elapsed durationMs to auth.sign_in success and failure events", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn<typeof navigator.sendBeacon>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

    const nowSpy = vi.spyOn(Date, "now").mockReturnValueOnce(1_000_000).mockReturnValueOnce(1_000_420)
    markAuthSignInStart()
    await captureProductAnalytics({ event: "sign_in_success", method: "google", entrySource: "web_direct" })
    window.sessionStorage.setItem("alook:wae-auth-start", "999000")
    await captureProductAnalytics({ event: "sign_in_failed", method: "email_otp", failureStage: "send_code", error: { status: 429 }, durationMs: 180 })
    await vi.dynamicImportSettled()
    flushAnalyticsEvents()
    nowSpy.mockRestore()

    const batch = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
    expect(batch.events.map((e) => [e.name, e.outcome, e.durationMs])).toEqual([
      ["auth.sign_in", "ok", 420],
      ["auth.sign_in", "error", 180],
    ])
    expect(window.sessionStorage.getItem("alook:wae-auth-start")).toBeNull()
    resetAnalyticsFoundationForTests()
  })

  it("skips WAE, GA4, and sessionStorage handoff when embedded via ?embed=1", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn<typeof navigator.sendBeacon>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })
    const previousHref = window.location.href
    window.history.replaceState(null, "", "/tools/codex-config-generator?embed=1")
    try {
      expect(handoffLandingSignInCta("get_started", "/sign-in")).toBe(false)
      trackPricingView({ auth_state: "guest", current_plan: "none" })
      trackPricingCtaClick({
        plan_id: "studio",
        cta_action: "choose_plan",
        auth_state: "guest",
        current_plan: "none",
        entry_point: "pricing_page",
      })
      trackLandingCtaClicked({ cta_name: "get_started" }, "/sign-in")
      await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "get_started" })
      await vi.dynamicImportSettled()
      flushAnalyticsEvents()
      expect(sendBeacon).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
      expect(window.dataLayer).toEqual([])
      expect(document.getElementById("alook-product-events")).toBeNull()
      expect(sessionStorage.getItem("alook:analytics-anon-id")).toBeNull()
      expect(sessionStorage.getItem("alook:landing-sign-in-cta")).toBeNull()
    } finally {
      window.history.replaceState(null, "", previousHref)
      resetAnalyticsFoundationForTests()
    }
  })
})
