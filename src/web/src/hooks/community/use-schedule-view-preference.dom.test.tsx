import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import {
  scheduleViewStorageKey,
  useScheduleViewPreference,
} from "./use-schedule-view-preference"

let mockMobile = false

function installMatchMediaMock() {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("max-width") ? mockMobile : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

describe("useScheduleViewPreference", () => {
  beforeEach(() => {
    localStorage.clear()
    mockMobile = false
    installMatchMediaMock()
  })

  it("defaults mobile to agenda and desktop to week without writing to localStorage", async () => {
    const owner = await createCommunityQueryOwner("acct_1")
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        CommunityTestProvider,
        { client: owner.client, registry: owner.registry, userId: "acct_1", retainOwner: true },
        children,
      )

    mockMobile = true
    const mobileView = renderHook(() => useScheduleViewPreference(), { wrapper })
    expect(mobileView.result.current.view).toBe("agenda")
    expect(mobileView.result.current.ready).toBe(true)
    expect(localStorage.getItem(scheduleViewStorageKey("acct_1"))).toBeNull()
    mobileView.unmount()

    mockMobile = false
    const desktopView = renderHook(() => useScheduleViewPreference(), { wrapper })
    expect(desktopView.result.current.view).toBe("week")
    expect(desktopView.result.current.ready).toBe(true)
    expect(localStorage.getItem(scheduleViewStorageKey("acct_1"))).toBeNull()
    desktopView.unmount()
  })

  it("persists explicit view toggles per account and clears them on account storage reset", async () => {
    const owner = await createCommunityQueryOwner("acct_2")
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        CommunityTestProvider,
        { client: owner.client, registry: owner.registry, userId: "acct_2", retainOwner: true },
        children,
      )

    mockMobile = true
    const first = renderHook(() => useScheduleViewPreference(), { wrapper })
    expect(first.result.current.view).toBe("agenda")

    act(() => {
      first.result.current.setView("week")
    })
    expect(first.result.current.view).toBe("week")
    expect(localStorage.getItem(scheduleViewStorageKey("acct_2"))).toBe("week")
    first.unmount()

    // Persisted explicit toggle survives remount even on mobile.
    const second = renderHook(() => useScheduleViewPreference(), { wrapper })
    expect(second.result.current.view).toBe("week")

    act(() => {
      clearAccountLocalStorage("acct_2")
    })
    expect(localStorage.getItem(scheduleViewStorageKey("acct_2"))).toBeNull()
    expect(second.result.current.view).toBe("agenda")
    second.unmount()
  })
})
