import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  COMMUNITY_COLD_ENTRY_FALLBACK,
  canonicalCommunityLeafPathname,
  clearCommunityColdEntryAttempts,
  commitLastCommunityRoute,
  commitCommunityChannelRoute,
  consumeCommunityColdEntryFailure,
  getLastCommunityRoute,
  getRecentCommunityRoutes,
  lastCommunityRouteKey,
  recentCommunityRoutesKey,
  recordRecentCommunityRoute,
  retireCommunityColdEntryAttempt,
  resolveCommunityColdEntryDestination,
} from "./last-community-route"
import { getLastChannel } from "./last-channel"

describe("last-community-route", () => {
  let storage: Record<string, string>

  beforeEach(() => {
    storage = {}
    clearCommunityColdEntryAttempts()
    vi.unstubAllGlobals()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      getItem: vi.fn((key: string) => storage[key] ?? null),
      setItem: vi.fn((key: string, value: string) => { storage[key] = value }),
      removeItem: vi.fn((key: string) => { delete storage[key] }),
    })
  })

  it("keeps route memory account-scoped", () => {
    expect(COMMUNITY_COLD_ENTRY_FALLBACK).toBe("/c/me/bots")
    expect(lastCommunityRouteKey("user/a")).toBe("community:lastRoute:user%2Fa")
    expect(getLastCommunityRoute("")).toBeNull()
    commitLastCommunityRoute("user-a", "/c/me/bots")
    commitLastCommunityRoute("user-b", "/c/me/machines")
    expect(getLastCommunityRoute("user-a")).toBe("/c/me/bots")
    expect(getLastCommunityRoute("user-b")).toBe("/c/me/machines")
    expect(getRecentCommunityRoutes("user-a")).toEqual(["/c/me/bots"])
    expect(getRecentCommunityRoutes("user-b")).toEqual(["/c/me/machines"])
  })

  it("tracks deduplicated MRU recent routes per account up to 20 entries", () => {
    expect(recentCommunityRoutesKey("user/a")).toBe("community:recentRoutes:user%2Fa")
    commitLastCommunityRoute("user-a", "/c/channels/s1/c1")
    commitLastCommunityRoute("user-a", "/c/me/dm1?seq=9")
    commitLastCommunityRoute("user-a", "/c/me/bots")
    commitLastCommunityRoute("user-a", "/c/channels/s1/c1")
    expect(getRecentCommunityRoutes("user-a")).toEqual([
      "/c/channels/s1/c1",
      "/c/me/bots",
      "/c/me/dm1",
    ])
    for (let i = 0; i < 25; i += 1) {
      recordRecentCommunityRoute("user-a", `/c/channels/s1/ch_${i}`)
    }
    const recent = getRecentCommunityRoutes("user-a")
    expect(recent).toHaveLength(20)
    expect(recent[0]).toBe("/c/channels/s1/ch_24")
    expect(recent[19]).toBe("/c/channels/s1/ch_5")
  })

  it("commits the qualified target to both account and scope navigation memories", () => {
    expect(commitCommunityChannelRoute("user-a", null, "dm_1")).toBe("/c/me/dm_1")
    expect(getLastCommunityRoute("user-a")).toBe("/c/me/dm_1")
    expect(getLastChannel("me")).toBe("dm_1")
    expect(commitCommunityChannelRoute("user-b", "server_1", "channel_1")).toBe("/c/channels/server_1/channel_1")
    expect(getLastCommunityRoute("user-a")).toBe("/c/me/dm_1")
    expect(getLastChannel("server_1")).toBe("channel_1")
    expect(commitCommunityChannelRoute("", null, "dm_2")).toBeNull()
    expect(getLastChannel("me")).toBe("dm_1")
  })

  it.each([
    ["/c/me/friends", "/c/me/friends"],
    ["/c/me/machines?reconnect=1#daemon", "/c/me/machines"],
    ["/c/me/bots#owned", "/c/me/bots"],
    ["/c/me/dm_1?seq=42", "/c/me/dm_1"],
    ["/c/channels/server_1/channel_1?msg=message_1", "/c/channels/server_1/channel_1"],
  ])("canonicalizes a supported leaf %s", (href, expected) => {
    expect(canonicalCommunityLeafPathname(href)).toBe(expected)
  })

  it.each([
    "/c",
    "/c/me",
    "/c/channels/server_1",
    "/c/channels/server_1/settings",
    "/c/invite/token",
    "/sign-in",
  ])("rejects non-leaf or excluded route %s", (href) => {
    expect(canonicalCommunityLeafPathname(href)).toBeNull()
  })

  it("stores only the canonical pathname and ignores unsupported commits", () => {
    expect(commitLastCommunityRoute("user-a", "/c/me/dm_1?seq=42#context"))
      .toBe("/c/me/dm_1")
    expect(storage[lastCommunityRouteKey("user-a")]).toBe("/c/me/dm_1")
    expect(commitLastCommunityRoute("user-a", "/c/me")).toBeNull()
    expect(storage[lastCommunityRouteKey("user-a")]).toBe("/c/me/dm_1")
  })

  it("repairs a query-bearing supported value and clears an invalid value", () => {
    storage[lastCommunityRouteKey("user-a")] = "/c/me/bots?temporary=1"
    expect(getLastCommunityRoute("user-a")).toBe("/c/me/bots")
    expect(storage[lastCommunityRouteKey("user-a")]).toBe("/c/me/bots")

    storage[lastCommunityRouteKey("user-a")] = "/c/invite/token"
    expect(getLastCommunityRoute("user-a")).toBeNull()
    expect(storage[lastCommunityRouteKey("user-a")]).toBeUndefined()
  })

  it("reads memory only for the exact community root", () => {
    commitLastCommunityRoute("user-a", "/c/me/friends")
    const getItem = vi.mocked(localStorage.getItem)
    getItem.mockClear()

    expect(resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "?ref=1", hash: "",
    })).toBe(COMMUNITY_COLD_ENTRY_FALLBACK)
    expect(resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "#ref",
    })).toBe(COMMUNITY_COLD_ENTRY_FALLBACK)
    expect(resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c/me", search: "", hash: "",
    })).toBe(COMMUNITY_COLD_ENTRY_FALLBACK)
    expect(getItem).not.toHaveBeenCalled()

    expect(resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "",
    })).toBe("/c/me/friends")
    expect(getItem).toHaveBeenCalledTimes(1)
  })

  it.each([
    "?__alook_schema_update=7%3Anext-build",
    "?__alook_schema_update=old&__alook_schema_update=next",
    "?__alook_schema_update=7%3Anext-build&__alook_update_budget=1",
    "?__alook_update_budget=2",
  ])("restores an account route through metadata-only update search %s", search => {
    commitLastCommunityRoute("user-a", "/c/channels/server-a/channel-a")
    commitLastCommunityRoute("user-b", "/c/me/bots")
    expect(resolveCommunityColdEntryDestination({ accountId: "user-a", pathname: "/c", search, hash: "" }))
      .toBe("/c/channels/server-a/channel-a")
    expect(getLastCommunityRoute("user-a")).toBe("/c/channels/server-a/channel-a")
    expect(getLastCommunityRoute("user-b")).toBe("/c/me/bots")
    expect(consumeCommunityColdEntryFailure("user-b", "/c/me/bots")).toBe(false)
  })

  it.each([
    ["/c", "?__alook_schema_update=next&msg=message-a", ""],
    ["/c", "?ref=1&__alook_schema_update=next", ""],
    ["/c", "?__alook_schema_update=next", "#message-a"],
    ["/c/me/dm-a", "?__alook_schema_update=next&seq=42", "#message-a"],
  ])("keeps explicit entry intent outside metadata-only restoration: %s %s %s", (pathname, search, hash) => {
    commitLastCommunityRoute("user-a", "/c/me/bots")
    vi.mocked(localStorage.getItem).mockClear()
    expect(resolveCommunityColdEntryDestination({ accountId: "user-a", pathname, search, hash })).toBe(COMMUNITY_COLD_ENTRY_FALLBACK)
    expect(localStorage.getItem).not.toHaveBeenCalled()
    expect(getLastCommunityRoute("user-a")).toBe("/c/me/bots")
  })

  it("falls back when exact root has no valid memory", () => {
    expect(resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "",
    })).toBe(COMMUNITY_COLD_ENTRY_FALLBACK)
  })

  it("clears only the matching account's one-shot failed restoration", () => {
    commitLastCommunityRoute("user-a", "/c/me/dm_missing")
    commitLastCommunityRoute("user-b", "/c/me/bots")
    resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "",
    })

    expect(consumeCommunityColdEntryFailure("user-b", "/c/me/bots")).toBe(false)
    expect(consumeCommunityColdEntryFailure("user-a", "/c/me/other")).toBe(false)
    expect(consumeCommunityColdEntryFailure("user-a", "/c/me/dm_missing")).toBe(true)
    expect(getLastCommunityRoute("user-a")).toBeNull()
    expect(getLastCommunityRoute("user-b")).toBe("/c/me/bots")
    expect(consumeCommunityColdEntryFailure("user-a", "/c/me/dm_missing")).toBe(false)
  })

  it("a verified commit ends the active restore attempt", () => {
    commitLastCommunityRoute("user-a", "/c/me/dm_1")
    resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "",
    })
    commitLastCommunityRoute("user-a", "/c/me/friends")
    expect(consumeCommunityColdEntryFailure("user-a", "/c/me/dm_1")).toBe(false)
    expect(getLastCommunityRoute("user-a")).toBe("/c/me/friends")
  })

  it("retires an abandoned pending restore before a later ordinary deep link", () => {
    commitLastCommunityRoute("user-a", "/c/me/dm_missing")
    resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "",
    })

    expect(retireCommunityColdEntryAttempt("user-a", "/c")).toBe(false)
    expect(retireCommunityColdEntryAttempt("user-a", "/c/me/dm_missing?pending=1"))
      .toBe(false)
    expect(retireCommunityColdEntryAttempt("user-a", "/c/me")).toBe(true)
    expect(retireCommunityColdEntryAttempt("user-a", "/c/me")).toBe(false)
    delete storage[lastCommunityRouteKey("user-a")]

    expect(consumeCommunityColdEntryFailure("user-a", "/c/me/dm_missing")).toBe(false)
  })

  it("retires an abandoned restore when a later exact root has no memory", () => {
    commitLastCommunityRoute("user-a", "/c/me/dm_missing")
    resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "",
    })
    delete storage[lastCommunityRouteKey("user-a")]

    expect(resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "",
    })).toBe(COMMUNITY_COLD_ENTRY_FALLBACK)
    expect(consumeCommunityColdEntryFailure("user-a", "/c/me/dm_missing")).toBe(false)
  })

  it("degrades without throwing when browser storage is unavailable", () => {
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => { throw new Error("blocked") }),
      setItem: vi.fn(() => { throw new Error("blocked") }),
      removeItem: vi.fn(() => { throw new Error("blocked") }),
    })
    expect(() => commitLastCommunityRoute("user-a", "/c/me/friends")).not.toThrow()
    expect(getLastCommunityRoute("user-a")).toBeNull()
    expect(resolveCommunityColdEntryDestination({
      accountId: "user-a", pathname: "/c", search: "", hash: "",
    })).toBe(COMMUNITY_COLD_ENTRY_FALLBACK)
  })
})
