import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { SignupTracker } from "./signup-tracker"

const mocks = vi.hoisted(() => ({
  breakpoint: "desktop",
  replace: vi.fn(),
  track: vi.fn(),
  armFirstHumanMessageActivation: vi.fn(),
  clearUnboundFirstHumanMessageActivation: vi.fn(),
  tauri: false,
  mobile: false,
}))
vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: () => mocks.tauri,
  isMobile: () => mocks.mobile,
}))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => mocks.breakpoint }))
vi.mock("@/lib/product-analytics", () => ({
  captureProductAnalytics: mocks.track,
  armFirstHumanMessageActivation: mocks.armFirstHumanMessageActivation,
  bindPendingFirstHumanMessageAccount: vi.fn(),
  clearUnboundFirstHumanMessageActivation: mocks.clearUnboundFirstHumanMessageActivation,
}))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.replace.mockReset()
  mocks.breakpoint = "desktop"
  mocks.tauri = false
  mocks.mobile = false
  sessionStorage.clear()
  document.cookie = "is_new_signup=; max-age=0; path=/"
  document.cookie = "is_sign_in=; max-age=0; path=/"
  document.cookie = "is_pending_onboarding=; max-age=0; path=/"
})

function mount(redirectTo?: string, skipOnboarding?: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, "viewer")
  const element = <CommunityTestProvider client={client}><SignupTracker redirectTo={redirectTo} skipOnboarding={skipOnboarding} /></CommunityTestProvider>
  const view = render(element)
  return { registry, rerender: () => view.rerender(element) }
}

describe("SignupTracker account-owned initiation", () => {
  it.each(["unknown", "mobile", "desktop"])("tracks ordinary signup once and redirects with a %s breakpoint", (breakpoint) => {
    mocks.breakpoint = breakpoint
    document.cookie = "is_new_signup=email; path=/"
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    createCommunityDbRegistry(client, "viewer")
    render(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "email", entrySource: "web_direct" }, expect.any(Function))
    expect(mocks.armFirstHumanMessageActivation).toHaveBeenCalledExactlyOnceWith({ accountId: "viewer", entrySource: "web_direct" })
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/machines")
  })

  it("does not re-trigger redirect when the viewport changes", () => {
    mocks.breakpoint = "mobile"
    document.cookie = "is_new_signup=email; path=/"
    const { rerender } = mount("/c/me/machines")
    mocks.breakpoint = "desktop"; rerender()
    mocks.breakpoint = "mobile"; rerender()
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "email", entrySource: "web_direct" }, expect.any(Function))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/machines")
  })

  it.each([
    ["unknown", "email"],
    ["mobile", "google"],
    ["desktop", "github"],
  ])("tracks invitation signup once on %s (%s) without redirecting after entering community", (breakpoint, method) => {
    mocks.breakpoint = breakpoint
    document.cookie = `is_new_signup=${method}; path=/`
    const view = render(<SignupTracker skipOnboarding />)
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method, entrySource: "web_direct" })
    expect(mocks.replace).not.toHaveBeenCalled()

    view.rerender(<SignupTracker skipOnboarding />)
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledOnce()

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    createCommunityDbRegistry(client, "viewer")
    view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.track).toHaveBeenCalledOnce()
  })

  it("suppresses redirect when skipOnboarding is set even with an active owner and redirectTo", () => {
    document.cookie = "is_new_signup=google; path=/"
    mount("/c/me/machines", true)
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "google", entrySource: "web_direct" }, expect.any(Function))
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("ignores a stale legacy is_pending_onboarding cookie alone", () => {
    document.cookie = "is_pending_onboarding=1; path=/"
    mount("/c/me/machines")
    expect(mocks.track).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("ignores a stale legacy is_pending_onboarding cookie on subsequent sign-in", () => {
    document.cookie = "is_pending_onboarding=1; path=/"
    document.cookie = "is_sign_in=email_otp; path=/"
    mount("/c/me/machines")
    expect(document.cookie).not.toContain("is_sign_in=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_in_success", method: "email_otp", entrySource: "web_direct" }, expect.any(Function))
    expect(mocks.armFirstHumanMessageActivation).not.toHaveBeenCalled()
    expect(mocks.clearUnboundFirstHumanMessageActivation).toHaveBeenCalledOnce()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("deduplicates repeated resolved renders through cookie consumption", () => {
    document.cookie = "is_new_signup=email; path=/"
    const { rerender } = mount("/c/me/machines")
    rerender()
    expect(mocks.track).toHaveBeenCalledWith({ event: "sign_up", method: "email", entrySource: "web_direct" }, expect.any(Function))
    expect(mocks.replace).toHaveBeenCalledOnce()
  })

  it("reports an existing signup success marker even without an onboarding owner", () => {
    document.cookie = "is_new_signup=github; path=/"
    render(<SignupTracker />)
    expect(mocks.track).toHaveBeenCalledWith({ event: "sign_up", method: "github", entrySource: "web_direct" })
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("does nothing when the signup cookie is absent", () => {
    mount("/c/me/machines")
    expect(mocks.track).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("tracks once and redirects when sessionStorage rejects all writes", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked") })
    document.cookie = "is_new_signup=email; path=/"
    const { rerender } = mount("/c/me/machines")
    rerender()
    expect(write).not.toHaveBeenCalled()
    expect(mocks.replace).toHaveBeenCalledOnce()
    write.mockRestore()
  })

  it("skips invitation signup redirect without touching sessionStorage when storage writes are blocked", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked") })
    document.cookie = "is_new_signup=email; path=/"
    const view = render(<SignupTracker skipOnboarding />)
    expect(write).not.toHaveBeenCalled()
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    createCommunityDbRegistry(client, "viewer")
    view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(write).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
    write.mockRestore()
  })

  it("reports existing sign-in success without redirecting and clears stale first-touch attribution", () => {
    localStorage.setItem("alook:first-touch-v1", JSON.stringify({
      firstLandingPage: "/pricing",
      firstReferrerHost: "google.com",
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      firstTouchAt: new Date().toISOString(),
    }))
    document.cookie = "is_sign_in=email_otp; path=/"
    const { rerender } = mount("/c/me/machines")
    rerender()
    expect(mocks.track).toHaveBeenCalledOnce()
    expect(mocks.track).toHaveBeenCalledWith({ event: "sign_in_success", method: "email_otp", entrySource: "web_direct" }, expect.any(Function))
    expect(document.cookie).not.toContain("is_sign_in=")
    expect(localStorage.getItem("alook:first-touch-v1")).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("emits sign_up only (never sign_in_success) when both cookies coexist", () => {
    document.cookie = "is_new_signup=google; path=/"
    document.cookie = "is_sign_in=google; path=/"
    mount("/c/me", true)
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_sign_in=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "google", entrySource: "web_direct" }, expect.any(Function))
  })

  it("attributes sign_up to web_landing, invite, and desktop (Tauri) entry sources accurately", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal("fetch", fetchMock)
    try {
      localStorage.setItem("alook:first-touch-v1", JSON.stringify({
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "google.com",
        utmSource: "google",
        utmMedium: "organic",
        utmCampaign: null,
        utmContent: null,
        utmTerm: null,
        firstTouchAt: new Date().toISOString(),
      }))
      sessionStorage.setItem("alook:auth-entry-source", JSON.stringify(["web_landing", Date.now() + 60_000]))
      document.cookie = "is_new_signup=google; path=/"
      mount("/c/me", true)
      expect(mocks.track).toHaveBeenLastCalledWith({ event: "sign_up", method: "google", entrySource: "web_landing" }, expect.any(Function))
      expect(sessionStorage.getItem("alook:auth-entry-source")).toBeNull()
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
        "/api/community/analytics/attribution",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"firstLandingPage":"/blog/openclaw"'),
        }),
      ))

      const originalPath = window.location.pathname
      window.history.replaceState(null, "", "/c/invite/abc123?autojoin=1")
      try {
        document.cookie = "is_new_signup=email; path=/"
        render(<SignupTracker skipOnboarding />)
        expect(mocks.track).toHaveBeenLastCalledWith({ event: "sign_up", method: "email", entrySource: "invite" })
        expect(mocks.armFirstHumanMessageActivation).toHaveBeenLastCalledWith({ accountId: null, entrySource: "invite" })
        await vi.waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith(
          "/api/community/analytics/attribution",
          expect.objectContaining({
            method: "POST",
            body: expect.stringContaining('"entrySource":"invite"'),
          }),
        ))
      } finally {
        window.history.replaceState(null, "", originalPath)
      }

      mocks.tauri = true
      const callsBeforeNativeOauth = fetchMock.mock.calls.length
      document.cookie = "is_new_signup=github; path=/"
      mount("/c/me", true)
      expect(mocks.track).toHaveBeenLastCalledWith({ event: "sign_up", method: "github", entrySource: "desktop" }, expect.any(Function))
      // Native OAuth is already attributed server-side in /api/auth/native/exchange.
      expect(fetchMock).toHaveBeenCalledTimes(callsBeforeNativeOauth)

      document.cookie = "is_new_signup=email_otp; path=/"
      mount("/c/me", true)
      await vi.waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/community/analytics/attribution",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"clientType":"desktop"'),
        }),
      ))

      mocks.mobile = true
      document.cookie = "is_new_signup=email_otp; path=/"
      mount("/c/me", true)
      await vi.waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith(
        "/api/community/analytics/attribution",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"clientType":"mobile"'),
        }),
      ))
    } finally {
      vi.unstubAllGlobals()
      localStorage.clear()
    }
  })
})

it.each(["is_new_signup", "is_sign_in"])("keeps a delayed %s event with its original community owner", async marker => {
  document.cookie = `${marker}=email; path=/`
  const { registry } = mount()
  const guard = mocks.track.mock.calls[0]?.[1]
  expect(guard).toBeTypeOf("function")
  expect(() => guard()).not.toThrow()
  await registry.cleanup()
  expect(() => guard()).toThrow()
})
