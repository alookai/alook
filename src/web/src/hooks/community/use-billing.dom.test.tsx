import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import React from "react"
import { focusManager, QueryClient, QueryClientProvider as RawQueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"
import { createApplicationOwner, retireApplicationOwner, type ApplicationOwner } from "@/lib/application-owner-core"
import { BILLING_ERROR_MAP } from "@/hooks/billing/use-billing-core"
import { usePublicBilling } from "@/hooks/billing/use-public-billing"
import { readBillingReturn, useBilling } from "./use-billing"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { ApiError, getErrorMessage } from "@/lib/errors"

const mocks = vi.hoisted(() => ({ api: vi.fn(), beginCheckout: vi.fn() }))
vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: mocks.api,
}))
vi.mock("@/lib/analytics", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/analytics")>()
  return { ...original, trackBeginCheckout: mocks.beginCheckout }
})
const free = { plan: { id: "free", displayName: "Free" }, isFounder: false, offers: [], subscription: null }

function setup(returnFrom: Parameters<typeof useBilling>[0] = null, enabled = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const invalidate = vi.spyOn(client, "invalidateQueries")
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { ...renderHook(() => useBilling(returnFrom, enabled), { wrapper }), client, invalidate }
}

describe("billing queries and redirects", () => {
  beforeEach(() => { mocks.api.mockReset(); mocks.api.mockResolvedValue(free); mocks.beginCheckout.mockReset() })
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

  it.each(["checkout", "cancel", "portal"] as const)("retains cached billing without consuming %s before account confirmation", async marker => {
    vi.useFakeTimers()
    const owner = await createCommunityQueryOwner()
    owner.registry.bindAuthentication(() => undefined, async () => {})
    owner.client.setQueryData(communityKeys.billing(), free)
    const invalidate = vi.spyOn(owner.client, "invalidateQueries")
    const view = renderHook(() => useBilling(marker, true), {
      wrapper: ({ children }: React.PropsWithChildren) => <QueryClientProvider client={owner.client} registry={owner.registry}>{children}</QueryClientProvider>,
    })
    expect(view.result.current.data).toEqual(free)
    expect(view.result.current.polling).toBe(false)
    expect(mocks.api).not.toHaveBeenCalled()
    expect(invalidate).not.toHaveBeenCalled()
    const restored = new Event("pageshow")
    Object.defineProperty(restored, "persisted", { value: true })
    act(() => window.dispatchEvent(restored))
    expect(invalidate).not.toHaveBeenCalled()
    await act(async () => { owner.registry.bindAuthentication(() => "viewer", async () => {}); owner.registry.confirmAuthentication(); await vi.advanceTimersByTimeAsync(1) })
    expect(mocks.api).toHaveBeenCalledOnce()
    expect(view.result.current.polling).toBe(marker !== "cancel")
    const botsInvalidations = () => invalidate.mock.calls.filter(([options]) => JSON.stringify(options?.queryKey) === JSON.stringify(communityKeys.bots())).length
    expect(botsInvalidations()).toBe(1)
    await act(async () => { owner.registry.bindAuthentication(() => "B", async () => {}); await vi.advanceTimersByTimeAsync(31_000) })
    expect(mocks.api).toHaveBeenCalledOnce()
    expect(botsInvalidations()).toBe(1)
  })

  it("does not load billing for the ordinary My Bots view", () => {
    const view = setup(null, false)
    expect(mocks.api).not.toHaveBeenCalled()
    view.unmount()
  })

  it("rejects arbitrary return markers and never grants from a checkout return", async () => {
    expect(readBillingReturn("success")).toBeNull()
    expect(readBillingReturn("checkout")).toBe("checkout")
    const view = setup("checkout")
    await waitFor(() => expect(view.result.current.data?.plan.id).toBe("free"))
    expect(view.client.getQueryData(communityKeys.bots())).toBeUndefined()
    expect(view.invalidate).toHaveBeenCalledWith({ queryKey: communityKeys.bots() })
    view.unmount()
  })

  it("bounds automatic return polling and still allows manual refresh", async () => {
    vi.useFakeTimers()
    const view = setup("portal")
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(view.result.current.polling).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
    expect(view.result.current.polling).toBe(false)
    const calls = mocks.api.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(mocks.api).toHaveBeenCalledTimes(calls)
    await act(async () => { view.result.current.refresh(); await vi.advanceTimersByTimeAsync(1) })
    expect(mocks.api.mock.calls.length).toBeGreaterThan(calls)
    view.unmount()
  })

  it("resumes only the remaining return window without replaying invalidations", async () => {
    vi.useFakeTimers()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const invalidate = vi.spyOn(client, "invalidateQueries")
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const view = renderHook(({ enabled }) => useBilling("portal", enabled), { wrapper, initialProps: { enabled: true } })
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(view.result.current.polling).toBe(true)
    view.rerender({ enabled: false })
    expect(view.result.current.polling).toBe(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    const calls = mocks.api.mock.calls.length
    view.rerender({ enabled: true })
    expect(view.result.current.polling).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(mocks.api.mock.calls.length).toBeGreaterThan(calls)
    await act(async () => { await vi.advanceTimersByTimeAsync(6_001) })
    expect(view.result.current.polling).toBe(false)
    view.rerender({ enabled: false })
    view.rerender({ enabled: true })
    expect(view.result.current.polling).toBe(false)
    expect(invalidate.mock.calls.filter(([args]) => JSON.stringify(args?.queryKey) === JSON.stringify(communityKeys.bots()))).toHaveLength(1)
    view.unmount()
  })

  it("keeps return polling alive through StrictMode effect replay", async () => {
    vi.useFakeTimers()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: React.ReactNode }) => <React.StrictMode><QueryClientProvider client={client}>{children}</QueryClientProvider></React.StrictMode>
    const view = renderHook(() => useBilling("portal", true), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(view.result.current.polling).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(30_001) })
    expect(view.result.current.polling).toBe(false)
    view.unmount()
  })

  it("reuses fresh billing data on focus but refreshes stale data", async () => {
    vi.useFakeTimers()
    const view = setup()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    const calls = mocks.api.mock.calls.length
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true); await vi.advanceTimersByTimeAsync(1) })
    expect(mocks.api).toHaveBeenCalledTimes(calls)
    await act(async () => { await vi.advanceTimersByTimeAsync(30_001); focusManager.setFocused(false); focusManager.setFocused(true); await vi.advanceTimersByTimeAsync(1) })
    expect(mocks.api).toHaveBeenCalledTimes(calls + 1)
    view.unmount()
    focusManager.setFocused(undefined)
  })

  it("does not poll an abandoned checkout", async () => {
    const view = setup("cancel")
    await waitFor(() => expect(view.result.current.data).toEqual(free))
    expect(view.result.current.polling).toBe(false)
    view.unmount()
  })

  it("does not reload bots for unchanged billing polls and stops when paid access is confirmed", async () => {
    vi.useFakeTimers()
    const view = setup("checkout")
    await act(async () => { await vi.advanceTimersByTimeAsync(6_001) })
    const botRefreshes = () => view.invalidate.mock.calls.filter(([args]) => JSON.stringify(args?.queryKey) === JSON.stringify(communityKeys.bots())).length
    expect(botRefreshes()).toBe(1)
    const paid = { ...free, plan: { id: "studio", displayName: "Studio" }, subscription: {
      plan: { id: "studio", displayName: "Studio" }, status: "active", currentPeriodEnd: null, cancelAt: null, scheduledChange: null,
    } }
    mocks.api.mockResolvedValue(paid)
    await act(async () => { await vi.advanceTimersByTimeAsync(2_001) })
    expect(view.result.current.data?.plan.id).toBe("studio")
    expect(botRefreshes()).toBe(2)
    expect(view.result.current.polling).toBe(false)
    const calls = mocks.api.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(mocks.api).toHaveBeenCalledTimes(calls)
    view.unmount()
  })

  it("blocks unacknowledged Founder checkout and unrelated mutations", async () => {
    mocks.api.mockResolvedValue({ ...free, isFounder: true })
    const view = setup()
    await waitFor(() => expect(view.result.current.data?.isFounder).toBe(true))
    await act(async () => { await view.result.current.checkout("price_any", false, "pricing_page"); await view.result.current.portal(); await view.result.current.cancelChange() })
    expect(mocks.api.mock.calls.every(([url]) => url === "/api/community/billing")).toBe(true)
    view.unmount()
  })

  it("sends Founder acknowledgment only on explicit confirmed checkout and serializes it", async () => {
    const founder = { ...free, isFounder: true }
    mocks.api.mockResolvedValue(founder)
    const view = setup()
    await waitFor(() => expect(view.result.current.data?.isFounder).toBe(true))
    let reject!: (error: Error) => void
    mocks.api.mockImplementation((url: string) => url.endsWith("/checkout")
      ? new Promise((_resolve, rejectPromise) => { reject = rejectPromise }) : Promise.resolve(founder))
    let request!: Promise<void>
    await act(async () => {
      request = view.result.current.checkout("price_house", true, "pricing_page")
      void view.result.current.checkout("price_studio", true, "billing_sheet")
    })
    expect(mocks.api.mock.calls.filter(([url]) => url.endsWith("/checkout"))).toHaveLength(1)
    expect(mocks.api).toHaveBeenCalledWith("/api/community/billing/checkout", expect.objectContaining({ method: "POST", body: '{"priceId":"price_house","founderAcknowledged":true}' }))
    await act(async () => { reject(new Error("cancel")); await request })
    expect(view.result.current.data?.isFounder).toBe(true)
    view.unmount()
  })

  it("serializes double clicks and allows retry after an unknown outcome", async () => {
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(free))
    let reject!: (error: Error) => void
    mocks.api.mockImplementation((url: string) => url.endsWith("/checkout")
      ? new Promise((_resolve, rejectPromise) => { reject = rejectPromise })
      : Promise.resolve(free))
    let request!: Promise<void>
    await act(async () => {
      request = view.result.current.checkout("price_one", false, "pricing_page")
      void view.result.current.checkout("price_two", false, "billing_sheet")
    })
    expect(mocks.api.mock.calls.filter(([url]) => url.endsWith("/checkout"))).toHaveLength(1)
    expect(mocks.api).toHaveBeenCalledWith("/api/community/billing/checkout", expect.objectContaining({ method: "POST", body: '{"priceId":"price_one"}' }))
    await act(async () => { reject(new Error("timeout")); await request })
    expect(view.result.current.isBusy).toBe(false)
    expect(view.result.current.actionError).toBe("Couldn't open checkout. Try again.")
    mocks.api.mockImplementation((url: string) => url.endsWith("/checkout")
      ? Promise.reject(new ApiError("Couldn't connect. Try another network.", 403, undefined, url, {
          kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false,
        }))
      : Promise.resolve(free))
    await act(async () => { await view.result.current.checkout("price_one", false, "pricing_page") })
    expect(view.result.current.actionError).toBe("Couldn't connect. Try another network.")
    expect(mocks.api.mock.calls.filter(([url]) => url.endsWith("/checkout"))).toHaveLength(2)
    await act(async () => { view.result.current.refresh() })
    expect(view.result.current.actionError).toBeNull()
    view.unmount()
  })

  it("rejects an unsafe redirect and exposes a recoverable management error", async () => {
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(free))
    mocks.api.mockImplementation((url: string) => Promise.resolve(url.endsWith("/portal") ? { url: "javascript:alert(1)" } : free))
    await act(async () => { await view.result.current.portal() })
    expect(view.result.current.actionError).toContain("billing management")
    expect(view.result.current.isBusy).toBe(false)
    view.unmount()
  })

  it("navigates to the hosted confirmation for a selected price and recovers after browser Back", async () => {
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(free))
    const originalWindow = window
    const assign = vi.fn()
    const mockWindow = new Proxy(originalWindow, {
      get: (target, key) => key === "location" ? { assign } : Reflect.get(target, key, target),
    })
    mocks.api.mockImplementation((url: string) => Promise.resolve(url.endsWith("/portal") ? { url: "https://billing.stripe.com/p/session" } : free))
    vi.stubGlobal("window", mockWindow)
    await act(async () => { await view.result.current.portal("price_target") })
    expect(mocks.api).toHaveBeenCalledWith("/api/community/billing/portal", expect.objectContaining({ method: "POST", body: '{"priceId":"price_target"}' }))
    expect(assign).toHaveBeenCalledWith("https://billing.stripe.com/p/session")
    expect(view.result.current.isBusy).toBe(true)
    vi.stubGlobal("window", originalWindow)
    const restored = new Event("pageshow")
    Object.defineProperty(restored, "persisted", { value: true })
    await act(async () => { originalWindow.dispatchEvent(restored) })
    expect(view.result.current.isBusy).toBe(false)
    expect(view.invalidate).toHaveBeenCalledWith({ queryKey: communityKeys.billing(), exact: true })
    view.unmount()
  })

  it("emits one checkout event after URL creation and before navigation", async () => {
    const offer = { priceId: "price_studio", plan: { id: "studio", displayName: "Mutable label" }, botLimit: 10, machineLimit: 5, unitAmount: 2000, currency: "usd", interval: "month", intervalCount: 1 }
    const priced = { ...free, offers: [offer] }
    mocks.api.mockResolvedValue(priced)
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(priced))
    const originalWindow = window
    const assign = vi.fn()
    vi.stubGlobal("window", new Proxy(originalWindow, { get: (target, key) => key === "location" ? { assign } : Reflect.get(target, key, target) }))
    mocks.api.mockImplementation((url: string) => Promise.resolve(url.endsWith("/checkout") ? { url: "https://checkout.stripe.com/session" } : priced))

    await act(async () => {
      const first = view.result.current.checkout("price_studio", false, "pricing_page")
      const duplicate = view.result.current.checkout("price_studio", false, "pricing_page")
      await Promise.all([first, duplicate])
    })

    expect(mocks.beginCheckout).toHaveBeenCalledOnce()
    expect(mocks.beginCheckout).toHaveBeenCalledWith({ plan_id: "studio", currency: "usd", value: 20, entry_point: "pricing_page" }, expect.any(Function))
    expect(mocks.beginCheckout.mock.invocationCallOrder[0]).toBeLessThan(assign.mock.invocationCallOrder[0]!)
    expect(assign).toHaveBeenCalledOnce()
    const guard = mocks.beginCheckout.mock.calls[0][1]
    expect(() => guard()).not.toThrow()
    view.unmount()
    expect(() => guard()).toThrow("Retired billing view")
  })

  it.each([
    { plan: { id: "custom", displayName: "Custom" }, currency: "usd" },
    { plan: { id: "studio", displayName: "Studio" }, currency: "invalid" },
  ])("keeps checkout usable without emitting invalid analytics", async ({ plan, currency }) => {
    const offer = { priceId: "price_target", plan, botLimit: 10, machineLimit: 5, unitAmount: 2000, currency, interval: "month", intervalCount: 1 }
    const priced = { ...free, offers: [offer] }
    mocks.api.mockResolvedValue(priced)
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(priced))
    const originalWindow = window
    const assign = vi.fn()
    vi.stubGlobal("window", new Proxy(originalWindow, { get: (target, key) => key === "location" ? { assign } : Reflect.get(target, key, target) }))
    mocks.api.mockImplementation((url: string) => Promise.resolve(url.endsWith("/checkout") ? { url: "https://checkout.stripe.com/session" } : priced))

    await act(async () => { await view.result.current.checkout("price_target", false, "billing_sheet") })

    expect(mocks.beginCheckout).not.toHaveBeenCalled()
    expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/session")
    view.unmount()
  })

  it.each([false, true])("uses the cancel-change response without assuming the old plan survives (crossed period: %s)", async (crossedPeriod) => {
    const house = { id: "house", displayName: "House" }
    const scheduled = { ...free, plan: house, subscription: {
      plan: house, status: "active", currentPeriodEnd: "2026-10-10T00:00:00Z", cancelAt: "2026-10-08T00:00:00Z",
      scheduledChange: { plan: free.plan, effectiveAt: "2026-10-10T00:00:00Z" },
    } }
    mocks.api.mockResolvedValue(scheduled)
    const view = setup()
    await waitFor(() => expect(view.result.current.data?.subscription?.scheduledChange).toBeTruthy())
    const response = { ...scheduled, plan: crossedPeriod ? free.plan : house, subscription: { ...scheduled.subscription, scheduledChange: null } }
    let finish!: (value: unknown) => void
    mocks.api.mockImplementation((url: string) => url.endsWith("/cancel-change") ? new Promise((resolve) => { finish = resolve }) : Promise.resolve(response))
    let request!: Promise<void>
    await act(async () => {
      request = view.result.current.cancelChange()
      void view.result.current.cancelChange()
      void view.result.current.portal()
    })
    expect(mocks.api.mock.calls.filter(([url]) => url.endsWith("/cancel-change"))).toHaveLength(1)
    expect(mocks.api).toHaveBeenLastCalledWith("/api/community/billing/cancel-change", expect.objectContaining({ method: "POST", authenticationAccount: "viewer", assertActive: expect.any(Function), onUnauthorized: expect.any(Function) }))
    await waitFor(() => expect(view.result.current.isCancelingChange).toBe(true))
    await act(async () => { finish(response); await request })
    await waitFor(() => expect(view.result.current.data).toEqual(response))
    expect(view.result.current.isBusy).toBe(false)
    expect(view.invalidate.mock.calls.filter(([args]) => JSON.stringify(args?.queryKey) === JSON.stringify(communityKeys.bots()))).toHaveLength(crossedPeriod ? 1 : 0)
    view.unmount()
  })

  it("keeps a failed cancellation recoverable without optimistic plan changes", async () => {
    const scheduled = { ...free, subscription: { plan: free.plan, status: "active", currentPeriodEnd: null, cancelAt: null, scheduledChange: { plan: free.plan, effectiveAt: "2026-10-10T00:00:00Z" } } }
    mocks.api.mockResolvedValue(scheduled)
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(scheduled))
    mocks.api.mockImplementation((url: string) => url.endsWith("/cancel-change") ? Promise.reject(new Error("timeout")) : Promise.resolve(scheduled))
    await act(async () => { await view.result.current.cancelChange() })
    expect(view.result.current.actionError).toContain("scheduled plan change")
    expect(view.result.current.data).toEqual(scheduled)
    expect(view.result.current.isBusy).toBe(false)
    await act(async () => { await view.result.current.cancelChange() })
    expect(mocks.api.mock.calls.filter(([url]) => url.endsWith("/cancel-change"))).toHaveLength(2)
    view.unmount()
  })

  it("rejects a malformed summary instead of showing fabricated plan state", async () => {
    mocks.api.mockResolvedValue({ plan: free.plan })
    const view = setup()
    await waitFor(() => expect(view.result.current.isError).toBe(true))
    expect(view.result.current.data).toBeUndefined()
    view.unmount()
  })

  it("opens Stripe checkout in the system browser in Tauri, releases busy state, and refreshes on focus return", async () => {
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(free))
    const openUrl = vi.fn().mockResolvedValue(undefined)
    const assign = vi.fn()
    const originalWindow = window
    Object.defineProperty(originalWindow, "__TAURI__", {
      value: { opener: { openUrl } },
      configurable: true,
      writable: true,
    })
    vi.stubGlobal(
      "window",
      new Proxy(originalWindow, {
        get: (target, key) => {
          if (key === "location") return { assign }
          const value = Reflect.get(target, key, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      }),
    )
    mocks.api.mockImplementation((url: string) =>
      Promise.resolve(url.endsWith("/checkout") ? { url: "https://checkout.stripe.com/c/native" } : free),
    )
    try {
      await act(async () => {
        await view.result.current.checkout("price_native", false, "billing_sheet")
      })
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://checkout.stripe.com/c/native")
      expect(assign).not.toHaveBeenCalled()
      expect(view.result.current.isBusy).toBe(false)
      expect(view.result.current.actionError).toBeNull()

      view.invalidate.mockClear()
      await act(async () => {
        originalWindow.dispatchEvent(new Event("focus"))
      })
      expect(view.invalidate).toHaveBeenCalledWith({ queryKey: communityKeys.billing(), exact: true })
      expect(view.invalidate).toHaveBeenCalledWith({ queryKey: communityKeys.bots() })
    } finally {
      vi.stubGlobal("window", originalWindow)
      delete (originalWindow as Window & { __TAURI__?: unknown }).__TAURI__
      view.unmount()
    }
  })

  it("refreshes billing once on iOS visibilitychange return without firing while hidden or double-firing on focus", async () => {
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(free))
    const openUrl = vi.fn().mockResolvedValue(undefined)
    const assign = vi.fn()
    const originalWindow = window
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibilityState: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    })
    Object.defineProperty(originalWindow, "__TAURI__", {
      value: { opener: { openUrl } },
      configurable: true,
      writable: true,
    })
    vi.stubGlobal(
      "window",
      new Proxy(originalWindow, {
        get: (target, key) => {
          if (key === "location") return { assign }
          const value = Reflect.get(target, key, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      }),
    )
    mocks.api.mockImplementation((url: string) =>
      Promise.resolve(url.endsWith("/checkout") ? { url: "https://checkout.stripe.com/c/ios" } : free),
    )
    try {
      await act(async () => {
        await view.result.current.checkout("price_ios", false, "billing_sheet")
      })
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://checkout.stripe.com/c/ios")
      expect(assign).not.toHaveBeenCalled()

      view.invalidate.mockClear()
      visibilityState = "hidden"
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
      })
      expect(view.invalidate).not.toHaveBeenCalled()

      visibilityState = "visible"
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        originalWindow.dispatchEvent(new Event("focus"))
      })
      expect(
        view.invalidate.mock.calls.filter(([args]) => JSON.stringify(args?.queryKey) === JSON.stringify(communityKeys.billing())),
      ).toHaveLength(1)
      expect(
        view.invalidate.mock.calls.filter(([args]) => JSON.stringify(args?.queryKey) === JSON.stringify(communityKeys.bots())),
      ).toHaveLength(1)
    } finally {
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility)
      } else {
        Reflect.deleteProperty(document, "visibilityState")
      }
      vi.stubGlobal("window", originalWindow)
      delete (originalWindow as Window & { __TAURI__?: unknown }).__TAURI__
      view.unmount()
    }
  })

  it("recovers with an action error when Tauri external opener is unavailable or fails", async () => {
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(free))
    const openUrl = vi.fn().mockRejectedValue(new Error("opener failed"))
    const assign = vi.fn()
    const originalWindow = window
    Object.defineProperty(originalWindow, "__TAURI__", {
      value: { opener: { openUrl } },
      configurable: true,
      writable: true,
    })
    vi.stubGlobal(
      "window",
      new Proxy(originalWindow, {
        get: (target, key) => {
          if (key === "location") return { assign }
          const value = Reflect.get(target, key, target)
          return typeof value === "function" ? value.bind(target) : value
        },
      }),
    )
    mocks.api.mockImplementation((url: string) =>
      Promise.resolve(url.endsWith("/portal") ? { url: "https://billing.stripe.com/p/native" } : free),
    )
    try {
      await act(async () => {
        await view.result.current.portal()
      })
      expect(openUrl).toHaveBeenCalledExactlyOnceWith("https://billing.stripe.com/p/native")
      expect(assign).not.toHaveBeenCalled()
      expect(view.result.current.isBusy).toBe(false)
      expect(view.result.current.actionError).toContain("billing management")
    } finally {
      vi.stubGlobal("window", originalWindow)
      delete (originalWindow as Window & { __TAURI__?: unknown }).__TAURI__
      view.unmount()
    }
  })

  it("measures billing.portal for manage and change_plan surfaces including errors", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const analytics = captureAnalyticsBeaconEvents()
    const view = setup()
    await waitFor(() => expect(view.result.current.data).toEqual(free))
    const originalWindow = window
    const assign = vi.fn()
    vi.stubGlobal("window", new Proxy(originalWindow, { get: (target, key) => key === "location" ? { assign } : Reflect.get(target, key, target) }))
    try {
      mocks.api.mockImplementation((url: string) =>
        url.endsWith("/portal") ? Promise.reject(Object.assign(new Error("portal down"), { status: 502 })) : Promise.resolve(free),
      )
      await act(async () => { await view.result.current.portal("price_studio") })

      mocks.api.mockImplementation((url: string) =>
        Promise.resolve(url.endsWith("/portal") ? { url: "https://billing.stripe.com/p/ok" } : free),
      )
      await act(async () => { await view.result.current.portal() })

      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "billing.portal", "change_plan", "error", "http_502"],
        ["operation", "billing.portal", "manage", "ok", ""],
      ])
    } finally {
      vi.stubGlobal("window", originalWindow)
      analytics.restore()
      view.unmount()
    }
  })

  it("clears transient actionError when the public billing owner key changes without unmounting", async () => {
    const ownerA = createApplicationOwner("user-a", new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }))
    const ownerB = createApplicationOwner("user-b", new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }))
    let currentOwner: ApplicationOwner = ownerA
    mocks.api.mockImplementation((url: string) =>
      url.endsWith("/checkout") ? Promise.reject(new Error("checkout failed")) : Promise.resolve(free),
    )
    const view = renderHook(
      ({ owner }: { owner: ApplicationOwner }) => usePublicBilling(true, owner),
      {
        initialProps: { owner: ownerA },
        wrapper: ({ children }: React.PropsWithChildren) => (
          <RawQueryClientProvider client={currentOwner.queryClient}>{children}</RawQueryClientProvider>
        ),
      },
    )
    try {
      await waitFor(() => expect(view.result.current.data).toEqual(free))
      await act(async () => {
        await view.result.current.checkout("price_studio", false, "pricing_page")
      })
      expect(view.result.current.actionError).toContain("Couldn't open checkout")

      retireApplicationOwner(ownerA)
      currentOwner = ownerB
      view.rerender({ owner: ownerB })
      expect(view.result.current.actionError).toBeNull()
      expect(view.result.current.isBusy).toBe(false)
      await waitFor(() => expect(view.result.current.data).toEqual(free))
      expect(view.result.current.actionError).toBeNull()
    } finally {
      ownerA.queryClient.clear()
      ownerB.queryClient.clear()
      view.unmount()
    }
  })

  it("localizes canonical billing domain codes through BILLING_ERROR_MAP", () => {
    const cases: Array<[string, number, string]> = [
      ["billing_checkout_in_progress", 409, "checkout session is already in progress"],
      ["billing_founder_protected", 403, "Founder plan accounts cannot be changed here"],
      ["billing_price_unavailable", 400, "plan option is no longer available"],
      ["billing_subscription_exists", 409, "already have an active subscription"],
      ["billing_subscription_required", 409, "active subscription is required"],
      ["billing_subscription_unsupported", 409, "subscription can't be changed here"],
      ["billing_unavailable", 503, "Billing is temporarily unavailable"],
    ]
    for (const [domainCode, status, expected] of cases) {
      const err = new ApiError("raw", status, undefined, "/api/community/billing/checkout", {
        domainCode,
      })
      expect(getErrorMessage(err, "Fallback", BILLING_ERROR_MAP)).toContain(expected)
    }
  })
})
