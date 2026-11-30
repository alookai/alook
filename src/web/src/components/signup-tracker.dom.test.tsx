import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { skipCommunityOnboarding } from "@/lib/community-onboarding"
import { SignupTracker } from "./signup-tracker"

const mocks = vi.hoisted(() => ({ breakpoint: "desktop", pathname: "/c/me", replace: vi.fn(), track: vi.fn() }))
vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ replace: mocks.replace }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => mocks.breakpoint }))
vi.mock("@/lib/analytics", () => ({
  trackCommunityOnboardingStarted: vi.fn(),
  trackCommunityOnboardingSkipped: vi.fn(),
}))
vi.mock("@/lib/product-analytics", () => ({ captureProductAnalytics: mocks.track }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.replace.mockReset()
  mocks.breakpoint = "desktop"
  mocks.pathname = "/c/me"
  document.cookie = "is_new_signup=; max-age=0; path=/"
  document.cookie = "is_sign_in=; max-age=0; path=/"
  document.cookie = "is_pending_onboarding=; max-age=0; path=/"
})

function mount(redirectTo?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, "viewer")
  const view = render(<CommunityTestProvider client={client}><SignupTracker redirectTo={redirectTo} /></CommunityTestProvider>)
  return { registry, rerender: () => view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo={redirectTo} /></CommunityTestProvider>) }
}

describe("SignupTracker account-owned initiation", () => {
  it.each(["unknown", "mobile", "desktop"])("starts ordinary signup once before navigation with a %s breakpoint", (breakpoint) => {
    mocks.breakpoint = breakpoint
    mocks.pathname = "/c"
    document.cookie = "is_new_signup=email; path=/"
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "viewer")
    mocks.replace.mockImplementation(() => expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" }))
    render(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "email" }, expect.any(Function))
    expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" })
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/machines")
  })

  it("does not restart mobile onboarding when the viewport changes", () => {
    mocks.breakpoint = "mobile"
    mocks.pathname = "/c/me"
    document.cookie = "is_new_signup=email; path=/"
    const { registry, rerender } = mount("/c/me/machines")
    mocks.breakpoint = "desktop"; rerender()
    mocks.breakpoint = "mobile"; rerender()
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "email" }, expect.any(Function))
    expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" })
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/machines")
  })

  it.each([
    ["unknown", "/c/channels/server-invited"],
    ["mobile", "/c/channels/server-invited/ch-general"],
    ["desktop", "/c/channels/server-invited"],
  ])("defers invitation signup onboarding to start in place on %s at %s without duplicating sign_up", (breakpoint, destination) => {
    mocks.breakpoint = breakpoint
    mocks.pathname = "/c/invite/tok-123"
    document.cookie = "is_new_signup=email; path=/"
    const view = render(<SignupTracker deferOnboarding />)
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).toContain("is_pending_onboarding=1")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "email" })
    expect(mocks.replace).not.toHaveBeenCalled()

    // Re-rendering on the public invite page must not duplicate sign_up or clear pending onboarding.
    view.rerender(<SignupTracker deferOnboarding />)
    expect(document.cookie).toContain("is_pending_onboarding=1")
    expect(mocks.track).toHaveBeenCalledOnce()

    mocks.pathname = destination
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "viewer")
    view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" })
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.track).toHaveBeenCalledOnce()

    // Dismissing onboarding leaves the invited user on the invited server route without redirecting.
    skipCommunityOnboarding(registry.runtime)
    view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(registry.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.track).toHaveBeenCalledOnce()
  })

  it("redirects deferred invite onboarding to /c/me/machines when falling back to /c/me", () => {
    mocks.pathname = "/c/invite/expired-tok"
    document.cookie = "is_new_signup=google; path=/"
    const view = render(<SignupTracker deferOnboarding />)
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "google" })
    expect(document.cookie).toContain("is_pending_onboarding=1")

    mocks.pathname = "/c/me"
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "viewer")
    view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" })
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/machines")
    expect(mocks.track).toHaveBeenCalledOnce()
  })

  it.each(["/c/channels/server-1", "/c/channels/server-1/channel-1", "/c/me/dm-1", "/c/messages/msg-1"])("starts onboarding in place without redirecting when landing directly on %s", (destination) => {
    mocks.pathname = destination
    document.cookie = "is_new_signup=github; path=/"
    const { registry } = mount("/c/me/machines")
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "github" }, expect.any(Function))
    expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" })
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("clears a stale pending onboarding marker on subsequent sign-in", () => {
    document.cookie = "is_pending_onboarding=1; path=/"
    document.cookie = "is_sign_in=email_otp; path=/"
    const { registry } = mount("/c/me/machines")
    expect(document.cookie).not.toContain("is_sign_in=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_in_success", method: "email_otp" }, expect.any(Function))
    expect(registry.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("deduplicates repeated resolved renders through cookie consumption", () => {
    document.cookie = "is_new_signup=email; path=/"
    const { rerender } = mount("/c/me/machines")
    rerender()
    expect(mocks.track).toHaveBeenCalledWith({ event: "sign_up", method: "email" }, expect.any(Function))
    expect(mocks.replace).toHaveBeenCalledOnce()
  })

  it("reports an existing signup success marker even without an onboarding owner", () => {
    document.cookie = "is_new_signup=github; path=/"
    render(<SignupTracker />)
    expect(mocks.track).toHaveBeenCalledWith({ event: "sign_up", method: "github" })
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("does nothing when the signup cookie is absent", () => {
    const { registry } = mount("/c/me/machines")
    expect(mocks.track).not.toHaveBeenCalled()
    expect(registry.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("starts once and redirects when sessionStorage rejects all writes", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked") })
    document.cookie = "is_new_signup=email; path=/"
    const { registry, rerender } = mount("/c/me/machines")
    rerender()
    expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" })
    expect(write).not.toHaveBeenCalled()
    expect(mocks.replace).toHaveBeenCalledOnce()
    write.mockRestore()
  })

  it("defers invitation signup without touching sessionStorage when storage writes are blocked", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked") })
    mocks.pathname = "/c/invite/tok-blocked"
    document.cookie = "is_new_signup=email; path=/"
    const view = render(<SignupTracker deferOnboarding />)
    expect(write).not.toHaveBeenCalled()
    expect(document.cookie).toContain("is_pending_onboarding=1")
    mocks.pathname = "/c/channels/server-invited"
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "viewer")
    view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" })
    expect(write).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
    write.mockRestore()
  })

  it("reports existing sign-in success and leaves onboarding untouched", () => {
    document.cookie = "is_sign_in=email_otp; path=/"
    const { registry, rerender } = mount("/c/me/machines")
    rerender()
    expect(mocks.track).toHaveBeenCalledOnce()
    expect(mocks.track).toHaveBeenCalledWith({ event: "sign_in_success", method: "email_otp" }, expect.any(Function))
    expect(document.cookie).not.toContain("is_sign_in=")
    expect(registry.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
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
