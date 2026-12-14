import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { SignupTracker } from "./signup-tracker"

const mocks = vi.hoisted(() => ({ breakpoint: "desktop", replace: vi.fn(), track: vi.fn() }))
vi.mock("next/navigation", () => ({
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
  it.each(["unknown", "mobile", "desktop"])("starts ordinary signup once before navigation with a %s breakpoint", (breakpoint) => {
    mocks.breakpoint = breakpoint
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
    document.cookie = "is_new_signup=email; path=/"
    const { registry, rerender } = mount("/c/me/machines")
    mocks.breakpoint = "desktop"; rerender()
    mocks.breakpoint = "mobile"; rerender()
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "email" }, expect.any(Function))
    expect(registry.runtime.ui.get().onboardingState).toMatchObject({ stage: "harness" })
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/machines")
  })

  it.each([
    ["unknown", "email"],
    ["mobile", "google"],
    ["desktop", "github"],
  ])("tracks invitation signup once on %s (%s) without opening onboarding after entering community", (breakpoint, method) => {
    mocks.breakpoint = breakpoint
    document.cookie = `is_new_signup=${method}; path=/`
    const view = render(<SignupTracker skipOnboarding />)
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method })
    expect(mocks.replace).not.toHaveBeenCalled()

    view.rerender(<SignupTracker skipOnboarding />)
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledOnce()

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "viewer")
    view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(registry.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.track).toHaveBeenCalledOnce()
  })

  it("suppresses onboarding and redirect when skipOnboarding is set even with an active owner and redirectTo", () => {
    document.cookie = "is_new_signup=google; path=/"
    const { registry } = mount("/c/me/machines", true)
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "google" }, expect.any(Function))
    expect(registry.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("ignores a stale legacy is_pending_onboarding cookie alone", () => {
    document.cookie = "is_pending_onboarding=1; path=/"
    const { registry } = mount("/c/me/machines")
    expect(mocks.track).not.toHaveBeenCalled()
    expect(registry.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("ignores a stale legacy is_pending_onboarding cookie on subsequent sign-in", () => {
    document.cookie = "is_pending_onboarding=1; path=/"
    document.cookie = "is_sign_in=email_otp; path=/"
    const { registry } = mount("/c/me/machines")
    expect(document.cookie).not.toContain("is_sign_in=")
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

  it("skips invitation signup onboarding without touching sessionStorage when storage writes are blocked", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked") })
    document.cookie = "is_new_signup=email; path=/"
    const view = render(<SignupTracker skipOnboarding />)
    expect(write).not.toHaveBeenCalled()
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "viewer")
    view.rerender(<CommunityTestProvider client={client}><SignupTracker redirectTo="/c/me/machines" /></CommunityTestProvider>)
    expect(registry.runtime.ui.get().onboardingState).toBeNull()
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
