import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import * as analytics from "@/lib/analytics-foundation"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { communityKeys } from "@/lib/query-keys"
import { resolveChannelSwitchTarget, startChannelSwitchTimer } from "./channel-switch-telemetry"

describe("resolveChannelSwitchTarget", () => {
  it("returns cold for missing client, empty channelId, or uncached/errored queries", () => {
    const client = new QueryClient()
    expect(resolveChannelSwitchTarget(null, "c1")).toBe("cold")
    expect(resolveChannelSwitchTarget(undefined, "c1")).toBe("cold")
    expect(resolveChannelSwitchTarget(client, "")).toBe("cold")
    expect(resolveChannelSwitchTarget(client, "c1", "channel")).toBe("cold")
    expect(resolveChannelSwitchTarget(client, "dm1", "dm")).toBe("cold")
    expect(resolveChannelSwitchTarget(client, "f1", "forum")).toBe("cold")
    expect(resolveChannelSwitchTarget(client, "c1")).toBe("cold")
  })

  it("returns warm when channel messages, DM messages, or forum feeds are cached", () => {
    const client = new QueryClient()
    client.setQueryData(communityKeys.channelMessages("c1"), { pages: [{ messages: [] }], pageParams: [] })
    client.setQueryData(communityKeys.dmMessages("dm1"), { pages: [{ messages: [] }], pageParams: [] })
    client.setQueryData(communityKeys.forumFeed("f1", null), { pages: [{ threads: [] }], pageParams: [] })

    expect(resolveChannelSwitchTarget(client, "c1", "channel")).toBe("warm")
    expect(resolveChannelSwitchTarget(client, "dm1", "dm")).toBe("warm")
    expect(resolveChannelSwitchTarget(client, "f1", "forum")).toBe("warm")
    expect(resolveChannelSwitchTarget(client, "f1")).toBe("warm")
    expect(resolveChannelSwitchTarget(client, "c1")).toBe("warm")
    expect(resolveChannelSwitchTarget(client, "c1", "forum")).toBe("cold")
  })

  it("starts channel.switch timers with forum detection and warm/cold target via startChannelSwitchTimer", () => {
    const client = new QueryClient()
    client.setQueryData(communityKeys.forumFeed("f1", null), { pages: [{ threads: [] }], pageParams: [] })
    const registry = {
      collections: { channels: { get: (id: string) => (id === "f1" ? { type: "forum" } : { type: "text" }) } },
    } as unknown as CommunityDbRegistry
    const spy = vi.spyOn(analytics, "startAnalyticsTimer")
    try {
      startChannelSwitchTimer(client, "channel", "f1", { registry })
      expect(spy).toHaveBeenLastCalledWith("nav", "channel.switch", {
        surface: "forum",
        target: "warm",
        matchId: "f1",
        preservePointerDown: true,
      })
      startChannelSwitchTimer(client, "desktop_tab", "f1", { registry })
      expect(spy).toHaveBeenLastCalledWith("nav", "channel.switch", {
        surface: "desktop_tab",
        target: "warm",
        matchId: "f1",
        preservePointerDown: true,
      })
      startChannelSwitchTimer(client, "dm", "dm-cold", { kind: "dm" })
      expect(spy).toHaveBeenLastCalledWith("nav", "channel.switch", {
        surface: "dm",
        target: "cold",
        matchId: "dm-cold",
        preservePointerDown: true,
      })
    } finally {
      spy.mockRestore()
      analytics.resetAnalyticsFoundationForTests()
    }
  })
})
