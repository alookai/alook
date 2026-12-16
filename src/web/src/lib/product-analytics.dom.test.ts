import { runInNewContext } from "node:vm"
import analyticsDocument from "../../public/analytics-events.html?raw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent } from "@/test/react-dom-harness"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { createStore } from "@tanstack/store"
import { drainCommunityFunnelEvents, drainInvitedHumanJoined, _resetCommunityFunnelAnalyticsForTesting } from "./community/funnel-analytics"
import { QueryClient } from "@tanstack/react-query"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { advanceCommunityOnboarding, finishCommunityOnboardingAgentSetup, completeCommunityOnboarding, readCommunityOnboardingState, startCommunityOnboarding, updateCommunityOnboardingInitialization, skipCommunityOnboarding } from "./community-onboarding"
const mocks = vi.hoisted(() => ({ consent: null as string | null }))
vi.mock("@/lib/analytics-consent", async original => ({ ...await original<typeof import("@/lib/analytics-consent")>(), readAnalyticsConsent: () => mocks.consent }))
import { GOOGLE_ADS_SIGNUP_DESTINATION, GOOGLE_ADS_TRACKING_ENABLED, ONBOARDING_ANALYTICS_STAGES } from "./product-analytics-contract"
import { beginOnboardingAnalytics, captureOnboardingFirstMessage, captureProductAnalytics, type ProductAnalyticsInput } from "./product-analytics"
import { trackCommunityRuntimeConnected, trackFirstAgentReplyPersisted, trackLandingCtaClicked, trackPricingCtaClick, trackBeginCheckout } from "./analytics"
import { GOOGLE_ADS_SIGNUP_FRAME_ID } from "./analytics-consent"
import { takeLandingSignInCta } from "./landing-sign-in-cta"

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
    expect(send).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", params: { method: "email" } })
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
      expect(send).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", params: { method: "email" } })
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
      { event: "runtime_connected", params: { surface: "community", connection_type: "local_daemon" } },
      { event: "first_agent_reply_persisted", params: { surface: "community", conversation_type: "thread" } },
    ])
    expect(window.dataLayer).toEqual([])
    expect(document.cookie).toBe(identity)
    expect(JSON.stringify(send.mock.calls)).not.toContain("private-")
  })
  it("sends the safe authentication reason through the existing analytics document", async () => {
    await captureProductAnalytics({ event: "sign_in_failed", method: "google", failureStage: "social_start", error: { code: "INVALID_ORIGIN", status: 403, message: "private@example.test token=secret" } })
    const { send } = loadFrame()
    expect(send).toHaveBeenCalledExactlyOnceWith({ event: "sign_in_failed", params: { method: "google", failure_stage: "social_start", error_code: "INVALID_ORIGIN", error_reason: "Invalid origin", http_status: "403" } })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("sends normalized provider_callback failures and omits unknown methods", async () => {
    await captureProductAnalytics({ event: "sign_in_failed", method: "google", failureStage: "provider_callback", error: { code: "access_denied" } })
    const { send } = loadFrame()
    await captureProductAnalytics({ event: "sign_in_failed", method: "", failureStage: "provider_callback", error: { code: "private@example.test" } })
    expect(send.mock.calls).toEqual([
      [{ event: "sign_in_failed", params: { method: "google", failure_stage: "provider_callback", error_code: "ACCESS_DENIED", error_reason: "Access denied" } }],
      [{ event: "sign_in_failed", params: { failure_stage: "provider_callback", error_code: "UNKNOWN_ERROR", error_reason: "No recognized error detail returned" } }],
    ])
    expect(JSON.stringify(send.mock.calls)).not.toContain("private@example.test")
    expect(fetch).not.toHaveBeenCalled()
  })

  it("uses only a static GA4 document and never the backend collection endpoint", async () => {
    await captureProductAnalytics({ event: "login_page_view" })
    const { frame, send } = loadFrame()
    expect(frame.getAttribute("src")).toBe("/analytics-events.html")
    expect(frame.referrerPolicy).toBe("no-referrer")
    expect(send).toHaveBeenCalledWith({ event: "login_page_view", params: {} })
    expect(fetch).not.toHaveBeenCalled()
  })
  it("reuses the existing public Google tag without loading another document", async () => {
    window.history.replaceState(null, "", "/")
    await captureProductAnalytics({ event: "landing_cta_clicked", ctaName: "get_started" })
    expect(Array.from(window.dataLayer![0])).toEqual(["event", "landing_cta_clicked", { cta_name: "get_started", send_to: "G-STBCL8F4ZY" }])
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
    expect(send).toHaveBeenCalledExactlyOnceWith({ event: "landing_cta_clicked", params: { cta_name: "get_started", source_path: "/blog/introducing-alook" } })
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
    expect(window.dataLayer?.map(command => Array.from(command))).toEqual([
      ["event", "landing_cta_clicked", { cta_name: "get_started", send_to: "G-STBCL8F4ZY" }],
      ["event", "landing_cta_clicked", { cta_name: "get_started", send_to: "G-STBCL8F4ZY" }],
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
      expect(Array.from(window.dataLayer![0])).toEqual(["event", "landing_cta_clicked", { cta_name: "get_started", send_to: "G-STBCL8F4ZY" }])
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
    expect(send.mock.calls.map(([event]) => event.params)).toEqual([{}, {}, {}])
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
  it("reports only the current onboarding room's first successful message", () => {
    beginOnboardingAnalytics("owner", "onboarding-server")
    const { send } = loadFrame()
    captureOnboardingFirstMessage("owner", "other-server")
    captureOnboardingFirstMessage("other", "onboarding-server")
    expect(send).toHaveBeenCalledOnce()
    captureOnboardingFirstMessage("owner", "onboarding-server")
    captureOnboardingFirstMessage("owner", "onboarding-server")
    expect(send.mock.calls.map(([input]) => input.event)).toEqual(["onboarding_enter_clicked", "onboarding_first_message"])
  })
  it("carries allowlisted onboarding context into onboarding_enter_clicked and DM onboarding_first_message", () => {
    beginOnboardingAnalytics("owner", "dm-butler", undefined, { setupMode: "agent", harness: "claude" })
    const { send } = loadFrame()
    captureOnboardingFirstMessage("owner", "dm-butler")
    expect(send.mock.calls).toEqual([
      [{ event: "onboarding_enter_clicked", params: { setup_mode: "agent", harness: "claude" } }],
      [{ event: "onboarding_first_message", params: { setup_mode: "agent", harness: "claude" } }],
    ])
  })
  it("allows another session or onboarding journey for the same user to emit again", () => {
    beginOnboardingAnalytics("owner", "server")
    const { send } = loadFrame()
    captureOnboardingFirstMessage("owner", "server")
    sessionStorage.clear()
    beginOnboardingAnalytics("owner", "server")
    captureOnboardingFirstMessage("owner", "server")
    expect(send.mock.calls.map(([input]) => input.event)).toEqual(["onboarding_enter_clicked", "onboarding_first_message", "onboarding_enter_clicked", "onboarding_first_message"])
  })
})

const addedEvents = ["community_onboarding_completed", "human_invitation_sent", "human_invitation_copied", "invited_human_joined"] as const
it.each(addedEvents)("sends only the finite %s name, without private or unrelated business fields", async (event) => {
  await captureProductAnalytics({ event, method: "email", serverId: "private-id", token: "private-token" } as ProductAnalyticsInput)
  const { send } = loadFrame()
  expect(send).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith({ event, params: {} })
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

describe.each(["agent", "manual"] as const)("%s onboarding completion", mode => {
  it.each(["active", "retired", "reactivated"] as const)("qualifies delayed onboarding completion against its %s original owner", async ownership => {
    const client = new QueryClient()
    const registry = createCommunityDbRegistry(client, "onboarding-owner")
    const retire = registerCommunityDbRegistry(registry)
    const pathname = "/c/me/dm-butler"
    window.history.replaceState(null, "", pathname)
    try {
      startCommunityOnboarding(registry.runtime)
      const finish = () => mode === "agent" ? finishCommunityOnboardingAgentSetup(registry.runtime) : completeCommunityOnboarding(registry.runtime, pathname)
      if (mode === "agent") {
        advanceCommunityOnboarding(registry.runtime, "harness", "machine", { harness: "codex", setupMode: "agent" })
      } else {
        advanceCommunityOnboarding(registry.runtime, "harness", "initializing")
        const result = { dmChannelId: "dm-butler", botId: "bot-1", botName: "Mireille" }
        updateCommunityOnboardingInitialization(registry.runtime, current => ({ ...current, result, pendingDestination: pathname }))
      }

      expect(finish()).toBeNull()
      expect(readCommunityOnboardingState(registry.runtime)).toBeNull()
      expect(document.getElementById("alook-product-events")).not.toBeNull()
      expect(document.getElementById("alook-product-events")?.getAttribute("data-ready")).toBeNull()
      finish()

      if (ownership !== "active") retire()
      if (ownership === "reactivated") registerCommunityDbRegistry(registry)
      const { send } = loadFrame()
      const completions = send.mock.calls.filter(([input]) => input.event === "community_onboarding_completed")
      expect(completions).toEqual(
        ownership === "active"
          ? [[{ event: "community_onboarding_completed", params: mode === "agent" ? { setup_mode: "agent", harness: "codex" } : { setup_mode: "manual" } }]]
          : [],
      )
    } finally {
      await registry.cleanup()
      client.clear()
    }
  })

})

it.each([
  { event: "sign_up", method: "email" },
  { event: "sign_in_success", method: "google" },
  { event: "sign_in_failed", method: "github", failureStage: "social_start", error: { code: "PROVIDER_NOT_FOUND", status: 404 } },
] as const)("retains the existing $event dimensions", async input => {
  await captureProductAnalytics(input)
  const { send } = loadFrame()
  expect(send).toHaveBeenCalledWith({ event: input.event, params: { method: input.method, ...("failureStage" in input ? { failure_stage: input.failureStage, error_code: "PROVIDER_NOT_FOUND", error_reason: "Provider not found", http_status: "404" } : {}) } })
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
    [{ event: "community_onboarding_stage_completed", params: { stage } }],
    [{ event: "community_onboarding_skipped", params: { stage } }],
  ])
  window.history.replaceState(null, "", "/")
  await captureProductAnalytics({ event: "community_onboarding_stage_completed", stage })
  expect(Array.from(window.dataLayer![0])).toEqual(["event", "community_onboarding_stage_completed", { stage, send_to: "G-STBCL8F4ZY" }])
})

it.each([undefined, "complete", "identity", "bot", "dm", "server", "private@example.test"])("drops unsupported or missing %s stage before either transport", async stage => {
  for (const path of ["/c/me", "/"]) {
    window.history.replaceState(null, "", path)
    for (const event of ["community_onboarding_stage_completed", "community_onboarding_skipped"] as const) await captureProductAnalytics({ event, stage } as ProductAnalyticsInput)
  }
  expect(document.getElementById("alook-product-events")).toBeNull()
  expect(window.dataLayer).toEqual([])
})

it("reports actual onboarding transitions through the private safe sender once per accepted action", async () => {
  window.history.replaceState(null, "", "/c/me/machines")
  const client = new QueryClient()
  const registry = createCommunityDbRegistry(client, "stage-owner")
  registerCommunityDbRegistry(registry)
  try {
    startCommunityOnboarding(registry.runtime)
    startCommunityOnboarding(registry.runtime)
    const { send } = loadFrame()
    advanceCommunityOnboarding(registry.runtime, "harness", "machine")
    advanceCommunityOnboarding(registry.runtime, "harness", "machine")
    skipCommunityOnboarding(registry.runtime)
    skipCommunityOnboarding(registry.runtime)
    expect(readCommunityOnboardingState(registry.runtime)).toBeNull()
    expect(send.mock.calls).toEqual([
      [{ event: "community_onboarding_started", params: {} }],
      [{ event: "community_onboarding_stage_completed", params: { stage: "harness" } }],
      [{ event: "community_onboarding_skipped", params: { stage: "machine" } }],
    ])
    send.mockImplementation(() => { throw new Error("blocked collector") })
    expect(startCommunityOnboarding(registry.runtime)?.stage).toBe("harness")
    expect(advanceCommunityOnboarding(registry.runtime, "harness", "machine")?.stage).toBe("machine")
    expect(skipCommunityOnboarding(registry.runtime)).toBeNull()
  } finally {
    await registry.cleanup()
    client.clear()
  }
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
    { event: "pricing_cta_click", params: { plan_id: "studio", cta_id: "billing_studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet" } },
    { event: "begin_checkout", params: { currency: "USD", value: 20, items: [{ item_id: "studio", item_name: "Studio", price: 20, quantity: 1 }], entry_point: "billing_sheet" } },
  ])
  expect(window.dataLayer).toEqual([])
})

it.each(["start", "stage", "skip"] as const)("fences delayed onboarding %s events after owner retirement", async action => {
  const registry = createCommunityDbRegistry(new QueryClient(), "onboarding-owner")
  const retire = registerCommunityDbRegistry(registry)
  window.history.replaceState(null, "", "/c/me/machines")
  try {
    startCommunityOnboarding(registry.runtime)
    if (action === "stage") advanceCommunityOnboarding(registry.runtime, "harness", "machine")
    if (action === "skip") skipCommunityOnboarding(registry.runtime)
    retire()
    const { send } = loadFrame()
    expect(send).not.toHaveBeenCalled()
  } finally { await registry.cleanup() }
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

it.each(["enter", "first_message"] as const)("fences the active legacy onboarding %s helper at delayed document load", phase => {
  let active = true
  const guard = () => { if (!active) throw new DOMException("retired", "AbortError") }
  beginOnboardingAnalytics("owner", "server", guard)
  if (phase === "first_message") captureOnboardingFirstMessage("owner", "server", guard)
  active = false
  const { send } = loadFrame()
  expect(send).not.toHaveBeenCalled()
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
  const commands = target.dataLayer!.map(command => Array.from(command))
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
      ["event", "sign_up", expect.objectContaining({ method: "email", send_to: "G-STBCL8F4ZY" })],
    ])
    expect(sessionStorage.getItem(key)).toBeNull()
    expect(window.dataLayer).toEqual([])
  })

  it("blocks a Web signup conversion loading after a switch to Desktop", async () => {
    await captureProductAnalytics({ event: "sign_up", method: "email" }, undefined, { googleAdsEnabled: true })
    setNative("windows")
    expect(loadEventDocument(document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID) as HTMLIFrameElement)).toEqual({ events: [], scripts: [] })
    expect(loadEventDocument(document.getElementById("alook-product-events") as HTMLIFrameElement).events)
      .toEqual([["event", "sign_up", expect.objectContaining({ method: "email" })]])
  })

  it("discards native landing attribution even without signup and sends the matching first message once", () => {
    setNative("linux")
    mocks.consent = "granted"
    sessionStorage.setItem("alook:landing-attribution", "stale")
    beginOnboardingAnalytics("owner", "room")
    expect(sessionStorage.getItem("alook:landing-attribution")).toBeNull()
    captureOnboardingFirstMessage("owner", "room")
    captureOnboardingFirstMessage("owner", "room")
    const { events } = loadEventDocument(document.getElementById("alook-product-events") as HTMLIFrameElement)
    expect(events.map(([, event]) => event)).toEqual(["onboarding_enter_clicked", "onboarding_first_message"])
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
})
