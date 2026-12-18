import { afterEach, describe, expect, it, vi } from "vitest"
import {
  commitCommunityApplicationHistory,
  notifyCommunityApplicationLocation,
  readCommunityApplicationHref,
  readCommunityApplicationLocationSnapshot,
  readCommunityApplicationPathname,
  subscribeCommunityApplicationLocation,
} from "./application-location"

describe("application-location (Node SSR safety & equality guards)", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("publishes slot-only history changes, preserving local state and keeping slot data out of the URL", () => {
    const location = new URL("https://alook.test/c/me/dm?view=full")
    const history = {
      state: { appKey: "keep" } as Record<string, unknown>,
      pushState(data: Record<string, unknown>, _unused: string, href: string) {
        this.state = data
        location.href = new URL(href, location).href
      },
      replaceState(data: Record<string, unknown>, unused: string, href: string) {
        this.pushState(data, unused, href)
      },
    }
    const target = Object.assign(new EventTarget(), { location, history })
    vi.stubGlobal("window", target)
    const listener = vi.fn()
    const unsubscribe = subscribeCommunityApplicationLocation(listener)
    try {
      const slot = { accountId: "account", tabId: "content" }
      const href = "/c/me/dm?view=full"
      commitCommunityApplicationHistory("push", href, slot)
      const focused = history.state
      expect(focused.appKey).toBe("keep")
      expect(location.href).toBe("https://alook.test/c/me/dm?view=full")
      expect(readCommunityApplicationLocationSnapshot()?.desktopSlot).toEqual(slot)
      commitCommunityApplicationHistory("replace", href, { ...slot })
      expect(listener).toHaveBeenCalledTimes(1)
      commitCommunityApplicationHistory("push", href, null)
      expect(readCommunityApplicationLocationSnapshot()?.desktopSlot).toBeUndefined()
      expect(history.state).toEqual({ appKey: "keep" })
      history.state = focused
      target.dispatchEvent(new Event("popstate"))
      expect(listener).toHaveBeenCalledTimes(3)
      expect(readCommunityApplicationLocationSnapshot()?.desktopSlot).toEqual(slot)
      commitCommunityApplicationHistory("push", "/c/me/dm?view=other&seq=6")
      commitCommunityApplicationHistory("replace", "/c/me/dm?view=other")
      expect(readCommunityApplicationLocationSnapshot()?.desktopSlot).toEqual(slot)
      commitCommunityApplicationHistory("push", "/c/me/another")
      expect(readCommunityApplicationLocationSnapshot()?.desktopSlot).toBeUndefined()
    } finally {
      unsubscribe()
    }
  })

  it("returns null without touching window when rendered on the server", () => {
    expect(typeof window).toBe("undefined")
    expect(readCommunityApplicationLocationSnapshot()).toBeNull()
    expect(readCommunityApplicationPathname()).toBeNull()
    expect(readCommunityApplicationHref()).toBeNull()
  })

  it("no-ops notify when snapshot is unchanged (null -> null) and notifies once on real changes", () => {
    const listener = vi.fn()
    const unsubscribe = subscribeCommunityApplicationLocation(listener)
    notifyCommunityApplicationLocation()
    expect(listener).not.toHaveBeenCalled()

    const currentLocation = { pathname: "/c/me/friends", search: "" }
    const fakeWindow = {
      location: currentLocation,
      history: {
        pushState: (_data: unknown, _unused: string, url: string) => {
          const parsed = new URL(url, "https://alook.test")
          currentLocation.pathname = parsed.pathname
          currentLocation.search = parsed.search
        },
        replaceState: (_data: unknown, _unused: string, url: string) => {
          const parsed = new URL(url, "https://alook.test")
          currentLocation.pathname = parsed.pathname
          currentLocation.search = parsed.search
        },
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }
    vi.stubGlobal("window", fakeWindow)

    notifyCommunityApplicationLocation()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(readCommunityApplicationHref()).toBe("/c/me/friends")

    notifyCommunityApplicationLocation()
    expect(listener).toHaveBeenCalledTimes(1)

    commitCommunityApplicationHistory("push", "/c/me/dm-1?seq=5")
    expect(listener).toHaveBeenCalledTimes(2)
    expect(readCommunityApplicationHref()).toBe("/c/me/dm-1?seq=5")

    commitCommunityApplicationHistory("replace", "/c/me/dm-1?seq=5")
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribe()
    commitCommunityApplicationHistory("push", "/c/me/dm-2")
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("caches pre-subscribe snapshot object identity across repeated reads", () => {
    const currentLocation = { pathname: "/c/channels/s1/c1", search: "?seq=3" }
    vi.stubGlobal("window", { location: currentLocation })

    const first = readCommunityApplicationLocationSnapshot()
    const second = readCommunityApplicationLocationSnapshot()
    expect(first).toEqual({ pathname: "/c/channels/s1/c1", href: "/c/channels/s1/c1?seq=3" })
    expect(second).toBe(first)

    currentLocation.search = ""
    const third = readCommunityApplicationLocationSnapshot()
    expect(third).toEqual({ pathname: "/c/channels/s1/c1", href: "/c/channels/s1/c1" })
    expect(third).not.toBe(first)
    expect(readCommunityApplicationLocationSnapshot()).toBe(third)
  })
})
