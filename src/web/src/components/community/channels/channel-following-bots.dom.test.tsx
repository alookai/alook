import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, render, renderHook, screen, waitFor } from "@/test/react-dom-harness"
import { webSdk } from "@/lib/alook-sdk"
import { tid } from "@/lib/community/testids"
import {
  applyBotFollowUpdateToCache,
  sortFollowingBots,
  useDmFollowingBots,
  useServerFollowingBots,
  type ChannelFollowingBot,
} from "@/hooks/community/use-channel-following-bots"
import { ChannelRowFollowingBots } from "./channel-following-bots"

const NOW_MS = Date.parse("2026-12-04T12:00:00.000Z")

function makeBot(index: number, overrides: Partial<ChannelFollowingBot> = {}): ChannelFollowingBot {
  return {
    id: `bot_${index}`,
    name: `Bot ${String(index).padStart(2, "0")}`,
    discriminator: String(1000 + index),
    avatar: null,
    running: false,
    lastActivityAt: new Date(NOW_MS - index * 60_000).toISOString(),
    ...overrides,
  }
}

describe("channel following bots sidebar helpers", () => {
  it("sorts running bots first, then most recent activity descending, then name and id ascending", () => {
    const bots = [
      makeBot(1, { id: "bot_z", name: "Gamma", running: false, lastActivityAt: "2026-12-04T11:59:00.000Z" }),
      makeBot(2, { name: "Beta", running: true, lastActivityAt: "2026-12-04T11:50:00.000Z" }),
      makeBot(3, { name: "Alpha", running: true, lastActivityAt: "2026-12-04T11:58:00.000Z" }),
      makeBot(4, { id: "bot_a", name: "Gamma", running: false, lastActivityAt: "2026-12-04T11:59:00.000Z" }),
      makeBot(5, { name: "Zeta", running: false, lastActivityAt: "2026-12-04T11:59:00.000Z" }),
    ]

    expect(sortFollowingBots(bots).map((bot) => `${bot.name}:${bot.id}`)).toEqual([
      "Alpha:bot_3",
      "Beta:bot_2",
      "Gamma:bot_a",
      "Gamma:bot_z",
      "Zeta:bot_5",
    ])
  })

  it("renders up to 3 running following-bot avatars with working bars on sidebar channel rows and omits avatars on 1:1 DMs", () => {
    const idleOnly = [makeBot(1, { name: "IdleBot", running: false })]
    const view = render(createElement(ChannelRowFollowingBots, {
      channelId: "ch_row_1",
      previewBots: idleOnly,
    }))
    expect(view.container).toBeEmptyDOMElement()

    const fiveRunning = [
      makeBot(1, { name: "Alli", running: true }),
      makeBot(2, { name: "Cecilia", running: true }),
      makeBot(3, { name: "Elwira", running: true }),
      makeBot(4, { name: "Maia", running: true }),
      makeBot(5, { name: "IdleOne", running: false }),
    ]
    view.rerender(createElement(ChannelRowFollowingBots, {
      channelId: "ch_row_1",
      previewBots: fiveRunning,
    }))
    const indicator = screen.getByTestId(tid.channelRowFollowingBots("ch_row_1"))
    expect(indicator).toHaveAttribute("aria-label", "Alli, Cecilia, Elwira and 1 more are running")
    expect(indicator.querySelector('[data-slot="following-bots-avatars"]')?.children).toHaveLength(3)
    expect(indicator.querySelector('[data-slot="following-bots-overflow"]')).toHaveTextContent("+1")
    expect(indicator.querySelectorAll(".following-bots-working-bar")).toHaveLength(3)
    expect(indicator.querySelector(".animate-spin")).toBeNull()

    // 1:1 DM row omits duplicate avatar and renders only the working indicator.
    view.rerender(createElement(ChannelRowFollowingBots, {
      channelId: "dm_row_1",
      showAvatars: false,
      previewBots: [makeBot(1, { name: "Alli", running: true })],
    }))
    const dmIndicator = screen.getByTestId(tid.channelRowFollowingBots("dm_row_1"))
    expect(dmIndicator.querySelector('[data-slot="following-bots-avatars"]')).toBeNull()
    expect(dmIndicator.querySelector('[data-slot="following-bots-overflow"]')).toBeNull()
    expect(dmIndicator.querySelectorAll(".following-bots-working-bar")).toHaveLength(3)
    expect(dmIndicator.querySelectorAll("img, [data-slot='avatar']")).toHaveLength(0)
  })

  it("projects canonical identities onto server and DM sidebar following-bots hooks and derives running from canonical profiles + presence", async () => {
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { CommunityTestProvider } = await import("@/test/community-owner-fixture")
    const { communityKeys } = await import("@/lib/query-keys")
    const { communityUserProfilePatch, writeCommunityProfilePatches } = await import("@/lib/community/social/profile-seed")
    const { profileResourceFixture } = await import("@/test/community-resource-fixtures")

    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me")
    writeCommunityProfilePatches([
      communityUserProfilePatch("bot_1", profileResourceFixture({
        id: "bot_1",
        name: "Renamed Alli",
        discriminator: "6011",
        avatar: null,
        kind: "bot",
        statusEmoji: "⚡",
        statusText: "Working on it",
      })),
    ], registry)
    runtime.ws.actions.setPresence("bot_1", "online")

    qc.setQueryData(communityKeys.serverFollowingBots("srv_1"), {
      channels: {
        ch_1: [{ id: "bot_1", name: "Old Alli", discriminator: "6011", avatar: "/old.png", lastActivityAt: "2026-12-04T11:55:00.000Z" }],
      },
    })
    qc.setQueryData(communityKeys.dmFollowingBots(), { channels: {} })

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

    const { result, unmount } = renderHook(() => ({
      server: useServerFollowingBots("srv_1"),
      dm: useDmFollowingBots(),
    }), { wrapper })

    expect(result.current.server.ch_1?.[0]).toMatchObject({
      id: "bot_1",
      name: "Renamed Alli",
      avatar: null,
      running: true,
    })

    act(() => {
      applyBotFollowUpdateToCache(qc, {
        type: "community:bot_follow.update",
        channelId: "dm_1",
        serverId: null,
        botId: "bot_1",
        state: "following",
        updatedAt: "2026-12-04T11:59:00.000Z",
        bot: { name: "Old Alli", discriminator: "6011", avatar: null },
      })
    })
    await waitFor(() => {
      expect(result.current.dm.dm_1?.[0]).toMatchObject({
        id: "bot_1",
        name: "Renamed Alli",
        running: true,
      })
    })

    // Updating an already-following bot without event.bot preserves metadata and advances lastActivityAt.
    act(() => {
      applyBotFollowUpdateToCache(qc, {
        type: "community:bot_follow.update",
        channelId: "dm_1",
        serverId: null,
        botId: "bot_1",
        state: "following",
        updatedAt: "2026-12-04T12:05:00.000Z",
      })
    })
    await waitFor(() => {
      expect(result.current.dm.dm_1?.[0]?.lastActivityAt).toBe("2026-12-04T12:05:00.000Z")
    })

    // Fetching from SDK normalizes and sorts server following-bots response.
    const listSpy = vi.spyOn(webSdk.servers, "listFollowingBots").mockResolvedValueOnce({
      channels: {
        ch_fetch: [
          { id: "b_old", name: "Old", discriminator: "0001", avatar: null, lastActivityAt: "2026-12-04T10:00:00.000Z" },
          { id: "b_new", name: "New", discriminator: "0002", avatar: null, lastActivityAt: "2026-12-04T11:00:00.000Z" },
        ],
      },
    })
    const fetched = renderHook(() => useServerFollowingBots("srv_fetch"), { wrapper })
    await waitFor(() => {
      expect(fetched.result.current.ch_fetch?.map((b) => b.id)).toEqual(["b_new", "b_old"])
    })
    listSpy.mockRestore()
    fetched.unmount()

    unmount()
    qc.clear()
  })

  it("renders localized multi-bot following label when multiple bots follow a channel", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    try {
      const bots = [
        makeBot(1, { id: "b1", name: "Alpha", running: true }),
        makeBot(2, { id: "b2", name: "Beta", running: true }),
      ]
      const view = render(
        createElement(ChannelRowFollowingBots, { channelId: "ch_multi", previewBots: bots }),
      )
      const indicator = view.getByTestId(tid.channelRowFollowingBots("ch_multi"))
      expect(indicator).toHaveAttribute(
        "aria-label",
        m.community_channels_following_many({ names: "Alpha, Beta" }),
      )
      view.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
