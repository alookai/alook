import { createElement, useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import {
  formatFollowingBotRelativeTime,
  sortFollowingBots,
  type ChannelFollowingBot,
  type FollowingBotsFilter,
} from "@/hooks/community/use-channel-following-bots"
import {
  ChannelRowFollowingBots,
  FollowingBotsToggleButton,
  FollowingBotsTray,
} from "./channel-following-bots"
import { ChannelHeader } from "./channel-header"
import { DmHeader } from "./dm/dm-header"
import { ConversationSurface } from "./conversation-surface"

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

describe("channel following bots helpers", () => {
  it("sorts running bots first, then most recent activity descending, then name ascending", () => {
    const bots = [
      makeBot(1, { name: "Zeta", running: false, lastActivityAt: "2026-12-04T11:59:00.000Z" }),
      makeBot(2, { name: "Beta", running: true, lastActivityAt: "2026-12-04T11:50:00.000Z" }),
      makeBot(3, { name: "Alpha", running: true, lastActivityAt: "2026-12-04T11:58:00.000Z" }),
      makeBot(4, { name: "Gamma", running: false, lastActivityAt: "2026-12-04T11:59:00.000Z" }),
    ]

    expect(sortFollowingBots(bots).map((bot) => bot.name)).toEqual([
      "Alpha",
      "Beta",
      "Gamma",
      "Zeta",
    ])
  })

  it("formats compact relative activity timestamps across seconds, minutes, hours, and days", () => {
    expect(formatFollowingBotRelativeTime("2026-12-04T11:59:55.000Z", NOW_MS)).toBe("just now")
    expect(formatFollowingBotRelativeTime("2026-12-04T11:59:32.000Z", NOW_MS)).toBe("28s ago")
    expect(formatFollowingBotRelativeTime("2026-12-04T11:54:00.000Z", NOW_MS)).toBe("6m ago")
    expect(formatFollowingBotRelativeTime("2026-12-04T09:00:00.000Z", NOW_MS)).toBe("3h ago")
    expect(formatFollowingBotRelativeTime("2026-12-02T12:00:00.000Z", NOW_MS)).toBe("2d ago")
  })
})

describe("FollowingBotsToggleButton + FollowingBotsTray", () => {
  it("toggles hanging shelf under ChannelHeader without altering header height", () => {
    const bots = [
      makeBot(1, { name: "Alli", running: true, lastActivityAt: "2026-12-04T11:59:45.000Z" }),
      makeBot(2, { name: "Elwira", running: false, lastActivityAt: "2026-12-04T11:48:00.000Z" }),
    ]

    function Harness() {
      const [open, setOpen] = useState(false)
      const [filter, setFilter] = useState<FollowingBotsFilter | null>(null)
      return createElement(ConversationSurface, {
        channelId: "ch_1",
        subtype: "text",
        header: createElement(ChannelHeader, {
          channel: "gus-issues",
          rightPanel: null,
          onToggle: vi.fn(),
          extraActions: createElement(FollowingBotsToggleButton, {
            open,
            totalCount: bots.length,
            runningCount: 1,
            onToggle: () => setOpen((v) => !v),
          }),
        }),
        headerTray: createElement(FollowingBotsTray, {
          open,
          bots,
          runningCount: 1,
          filter,
          nowMs: NOW_MS,
          onFilterChange: setFilter,
          onClose: () => setOpen(false),
        }),
        footer: null,
      })
    }

    render(createElement(Harness))
    const toggle = screen.getByTestId(tid.followingBotsToggle)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(toggle).toHaveTextContent("2")
    expect(screen.queryByTestId(tid.followingBotsTray)).toBeNull()

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    const tray = screen.getByTestId(tid.followingBotsTray)
    expect(tray).toBeInTheDocument()
    expect(screen.getByTestId(tid.followingBotsRow("bot_1"))).toHaveTextContent("AlliRunning15s ago")
    expect(screen.queryByTestId(tid.followingBotsRow("bot_2"))).toBeNull()

    fireEvent.click(screen.getByTestId(tid.followingBotsFilterIdle))
    expect(screen.getByTestId(tid.followingBotsRow("bot_2"))).toHaveTextContent("ElwiraIdle12m ago")
    expect(screen.queryByTestId(tid.followingBotsRow("bot_1"))).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Hide following bots" }))
    expect(screen.queryByTestId(tid.followingBotsTray)).toBeNull()
  })

  it("renders uniformly inside DmHeader + ConversationSurface", () => {
    const bots = [
      makeBot(1, { name: "Alli", running: true, lastActivityAt: "2026-12-04T11:59:55.000Z" }),
    ]

    render(createElement(ConversationSurface, {
      channelId: "dm_1",
      subtype: "dm",
      header: createElement(DmHeader, {
        dm: {
          id: "dm_1",
          userId: "bot_1",
          name: "Alli",
          discriminator: "6011",
          avatar: "A",
          avatarVersion: 0,
          status: "online",
          preview: "ready",
        },
        extraActions: createElement(FollowingBotsToggleButton, {
          open: true,
          totalCount: 1,
          runningCount: 1,
          onToggle: vi.fn(),
        }),
      }),
      headerTray: createElement(FollowingBotsTray, {
        open: true,
        bots,
        runningCount: 1,
        nowMs: NOW_MS,
        onClose: vi.fn(),
      }),
      footer: null,
    }))

    expect(screen.getByTestId(tid.dmHeader)).toBeInTheDocument()
    expect(screen.getByTestId(tid.followingBotsToggle)).toHaveAttribute("aria-expanded", "true")
    const row = screen.getByTestId(tid.followingBotsRow("bot_1"))
    expect(row).toHaveTextContent("AlliRunningjust now")
    expect(row.querySelector('[data-slot="badge"]')).toHaveTextContent("Running")
  })

  it("scales cleanly to 20 bots with Running default and Idle tab switching", () => {
    const bots = sortFollowingBots(
      Array.from({ length: 20 }, (_, i) =>
        makeBot(i + 1, {
          name: `Agent-${String(i + 1).padStart(2, "0")}`,
          running: i < 5,
        }),
      ),
    )

    function FilterHarness() {
      const [filter, setFilter] = useState<FollowingBotsFilter | null>(null)
      return createElement(FollowingBotsTray, {
        open: true,
        bots,
        runningCount: 5,
        filter,
        nowMs: NOW_MS,
        onFilterChange: setFilter,
        onClose: vi.fn(),
      })
    }

    render(createElement(FilterHarness))
    expect(screen.getByTestId(tid.followingBotsFilterRunning)).toHaveAttribute("aria-selected", "true")
    expect(screen.getAllByRole("listitem")).toHaveLength(5)

    fireEvent.click(screen.getByTestId(tid.followingBotsFilterIdle))
    expect(screen.getByTestId(tid.followingBotsFilterIdle)).toHaveAttribute("aria-selected", "true")
    expect(screen.getAllByRole("listitem")).toHaveLength(15)

    fireEvent.click(screen.getByTestId(tid.followingBotsFilterRunning))
    expect(screen.getAllByRole("listitem")).toHaveLength(5)
  })

  it("hides the toggle button completely when no bots are following", () => {
    const { container } = render(createElement(FollowingBotsToggleButton, {
      open: false,
      totalCount: 0,
      runningCount: 0,
      onToggle: vi.fn(),
    }))
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByTestId(tid.followingBotsToggle)).toBeNull()
  })

  it("renders empty and retryable error states", () => {
    const onRetry = vi.fn()
    const view = render(createElement(FollowingBotsTray, {
      open: true,
      bots: [],
      runningCount: 0,
      error: true,
      nowMs: NOW_MS,
      onRetry,
      onClose: vi.fn(),
    }))

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledOnce()

    view.rerender(createElement(FollowingBotsTray, {
      open: true,
      bots: [],
      runningCount: 0,
      nowMs: NOW_MS,
      onClose: vi.fn(),
    }))
    expect(screen.getByText("No bots are following this conversation.")).toBeInTheDocument()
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

    // 1:1 DM toggle & tray omit redundant single-bot count and render Running badge.
    view.rerender(createElement(
      "div",
      null,
      createElement(FollowingBotsToggleButton, {
        open: true,
        totalCount: 1,
        runningCount: 1,
        showCount: false,
        onToggle: vi.fn(),
      }),
      createElement(FollowingBotsTray, {
        open: true,
        bots: [makeBot(1, { name: "Alli", running: true })],
        runningCount: 1,
        showCount: false,
        nowMs: NOW_MS,
        onClose: vi.fn(),
      }),
    ))
    const dmToggle = screen.getByTestId(tid.followingBotsToggle)
    expect(dmToggle).not.toHaveTextContent("1")
    expect(dmToggle.querySelector('[data-slot="following-bots-working"]')).toHaveAttribute("data-active", "true")
    const dmTray = screen.getByTestId(tid.followingBotsTray)
    expect(dmTray.querySelector('[data-slot="badge"]')).toHaveTextContent("Running")
  })

  it("syncs authoritative channel following-bots payloads back into server and DM sidebar caches without redundant writes", async () => {
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { ingestDms, ingestServerDetail } = await import("@/lib/community-db/sync")
    const { communityKeys } = await import("@/lib/query-keys")
    const { syncChannelFollowingBotsToSidebarCaches } = await import("@/hooks/community/use-channel-following-bots")
    const { dmListRowFixture, serverDirectoryFixture } = await import("@/test/community-resource-fixtures")

    const { client: qc, registry } = await createCommunityQueryOwner("u_me")
    ingestServerDetail(registry, serverDirectoryFixture({
      id: "srv_sync",
      name: "Sync Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "u_me",
      categories: [{ id: "cat_1", name: "Text", channels: [{ id: "ch_sync", name: "general", active: false, unread: false }] }],
    }))
    ingestDms(registry, {
      conversations: [dmListRowFixture({
        id: "dm_sync",
        userId: "bot_1",
        name: "Alli",
        discriminator: "6011",
        avatar: "",
        status: "online",
        preview: "",
      }, "u_me")],
    })

    const srvKey = communityKeys.serverFollowingBots("srv_sync")
    const dmKey = communityKeys.dmFollowingBots()
    qc.setQueryData(srvKey, { channels: {} })
    qc.setQueryData(dmKey, { channels: {} })

    const relationBot = {
      id: "bot_1",
      name: "Alli",
      discriminator: "1001",
      avatar: null,
      lastActivityAt: "2026-12-04T11:59:00.000Z",
    }
    syncChannelFollowingBotsToSidebarCaches(qc, "ch_sync", [relationBot])
    syncChannelFollowingBotsToSidebarCaches(qc, "dm_sync", [relationBot])

    const srvSnap1 = qc.getQueryData(srvKey)
    const dmSnap1 = qc.getQueryData(dmKey)
    expect(srvSnap1).toEqual({ channels: { ch_sync: [relationBot] } })
    expect(dmSnap1).toEqual({ channels: { dm_sync: [relationBot] } })

    // Re-syncing identical data must be a reference-preserving no-op.
    syncChannelFollowingBotsToSidebarCaches(qc, "ch_sync", [relationBot])
    syncChannelFollowingBotsToSidebarCaches(qc, "dm_sync", [relationBot])
    expect(qc.getQueryData(srvKey)).toBe(srvSnap1)
    expect(qc.getQueryData(dmKey)).toBe(dmSnap1)

    // Syncing an empty list removes the channel key cleanly from sidebar maps.
    syncChannelFollowingBotsToSidebarCaches(qc, "ch_sync", [])
    syncChannelFollowingBotsToSidebarCaches(qc, "dm_sync", [])
    expect(qc.getQueryData(srvKey)).toEqual({ channels: {} })
    expect(qc.getQueryData(dmKey)).toEqual({ channels: {} })
    qc.clear()
  })

  it("projects canonical identities onto channel, server, and DM following-bots hooks and clears avatar to null", async () => {
    const { act, renderHook, waitFor } = await import("@/test/react-dom-harness")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { CommunityTestProvider } = await import("@/test/community-owner-fixture")
    const { communityKeys } = await import("@/lib/query-keys")
    const { profileSchema } = await import("@/lib/community-db/schema")
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    const {
      useChannelFollowingBots,
      useDmFollowingBots,
      useServerFollowingBots,
    } = await import("@/hooks/community/use-channel-following-bots")

    const { client: qc, registry } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    const initialBot = makeBot(1, { name: "StaleBot", avatar: "/api/community/users/bot_1/avatar?v=1" })
    qc.setQueryData(communityKeys.channelFollowingBots("ch_1"), { bots: [initialBot] })
    qc.setQueryData(communityKeys.serverFollowingBots("srv_1"), { channels: { ch_1: [initialBot] } })
    qc.setQueryData(communityKeys.dmFollowingBots(), { channels: { dm_1: [initialBot] } })

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

    const view = renderHook(() => ({
      channel: useChannelFollowingBots("ch_1"),
      server: useServerFollowingBots("srv_1"),
      dm: useDmFollowingBots(),
    }), { wrapper })

    await waitFor(() => {
      expect(view.result.current.channel.bots[0]?.name).toBe("StaleBot")
      expect(view.result.current.server.ch_1?.[0]?.avatar).toBe("/api/community/users/bot_1/avatar?v=1")
      expect(view.result.current.dm.dm_1?.[0]?.avatar).toBe("/api/community/users/bot_1/avatar?v=1")
    })

    // Updating canonical profile with a new name and avatar: null must clear rendered avatar everywhere
    await act(async () => {
      await writeCommunityCollectionRows(
        registry,
        "profiles",
        [profileSchema.parse({ id: "bot_1", name: "RenamedBot", discriminator: "6011", avatar: null, avatarVersion: 2, kind: "bot" })],
        (row) => row.id,
      )
    })

    await waitFor(() => {
      expect(view.result.current.channel.bots[0]).toMatchObject({ name: "RenamedBot", avatar: null })
      expect(view.result.current.server.ch_1?.[0]).toMatchObject({ name: "RenamedBot", avatar: null })
      expect(view.result.current.dm.dm_1?.[0]).toMatchObject({ name: "RenamedBot", avatar: null })
    })

    view.unmount()
    qc.clear()
  })

  it("derives running purely from canonical profiles + presence across channel, server, and DM caches regardless of BOT_FOLLOW_UPDATE order", async () => {
    const { act, renderHook, waitFor } = await import("@/test/react-dom-harness")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { CommunityTestProvider } = await import("@/test/community-owner-fixture")
    const { projectCommunityWsEventToDb } = await import("@/lib/community-db/sync")
    const { communityKeys } = await import("@/lib/query-keys")
    const {
      applyBotFollowUpdateToCache,
      useChannelFollowingBots,
      useDmFollowingBots,
      useServerFollowingBots,
    } = await import("@/hooks/community/use-channel-following-bots")

    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })
    qc.setQueryData(communityKeys.channelFollowingBots("ch_race"), { bots: [] })
    qc.setQueryData(communityKeys.serverFollowingBots("srv_race"), { channels: {} })
    qc.setQueryData(communityKeys.dmFollowingBots(), { channels: {} })

    const wrapper = ({ children }: { children?: React.ReactNode }) =>
      createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

    const view = renderHook(() => ({
      channel: useChannelFollowingBots("ch_race"),
      server: useServerFollowingBots("srv_race"),
      dm: useDmFollowingBots(),
    }), { wrapper })

    // STATUS_UPDATE(running) arrives BEFORE BOT_FOLLOW_UPDATE.
    act(() => {
      projectCommunityWsEventToDb(qc, {
        type: "community:status.update",
        userId: "bot_race",
        statusEmoji: "⚡",
        statusText: "Working on it",
        isBot: true,
      })
      runtime.ws.actions.setPresence("bot_race", "online")

      // BOT_FOLLOW_UPDATE arrives later (even if an older server sends running: false).
      applyBotFollowUpdateToCache(qc, {
        type: "community:bot_follow.update",
        channelId: "ch_race",
        serverId: "srv_race",
        botId: "bot_race",
        state: "following",
        updatedAt: "2026-12-04T12:00:00.000Z",
        bot: {
          name: "Alli",
          discriminator: "6011",
          avatar: null,
          running: false,
        },
      })
    })

    await waitFor(() => {
      expect(view.result.current.channel.bots[0]?.running).toBe(true)
      expect(view.result.current.channel.runningCount).toBe(1)
      expect(view.result.current.server.ch_race?.[0]?.running).toBe(true)
    })

    // Offline presence forces running: false immediately even while status text is still Working.
    act(() => {
      runtime.ws.actions.setPresence("bot_race", "offline")
    })
    await waitFor(() => {
      expect(view.result.current.channel.bots[0]?.running).toBe(false)
      expect(view.result.current.server.ch_race?.[0]?.running).toBe(false)
    })

    // Coming back online + STATUS_UPDATE(Idle) stays false.
    act(() => {
      runtime.ws.actions.setPresence("bot_race", "online")
      projectCommunityWsEventToDb(qc, {
        type: "community:status.update",
        userId: "bot_race",
        statusEmoji: "💤",
        statusText: "Idle",
        isBot: true,
      })
    })
    await waitFor(() => {
      expect(view.result.current.channel.bots[0]?.running).toBe(false)
      expect(view.result.current.server.ch_race?.[0]?.running).toBe(false)
    })

    view.unmount()
    qc.clear()
  })

  it("never lets an in-flight GET /following-bots response clobber live canonical STATUS_UPDATE", async () => {
    const { renderHook, waitFor } = await import("@/test/react-dom-harness")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { CommunityTestProvider } = await import("@/test/community-owner-fixture")
    const { ingestServerDetail, projectCommunityWsEventToDb } = await import("@/lib/community-db/sync")
    const { serverDirectoryFixture } = await import("@/test/community-resource-fixtures")
    const { communityKeys } = await import("@/lib/query-keys")
    const apiClient = await import("@/lib/api/client")
    const {
      useChannelFollowingBots,
      useServerFollowingBots,
    } = await import("@/hooks/community/use-channel-following-bots")

    const { client: qc, registry, runtime } = await createCommunityQueryOwner("u_me", {
      defaultOptions: { queries: { retry: false } },
    })
    ingestServerDetail(registry, serverDirectoryFixture({
      id: "srv_inflight",
      name: "Inflight Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "u_me",
      categories: [{ id: "cat_1", name: "Text", channels: [{ id: "ch_inflight", name: "general", active: false, unread: false }] }],
    }))
    qc.setQueryData(communityKeys.serverFollowingBots("srv_inflight"), { channels: {} })

    let resolveFetch!: (value: { bots: Array<{ id: string; name: string; discriminator: string; avatar: string | null; lastActivityAt: string }> }) => void
    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockImplementationOnce(
      () => new Promise((resolve) => { resolveFetch = resolve }) as Promise<unknown>,
    )

    try {
      const wrapper = ({ children }: { children?: React.ReactNode }) =>
        createElement(CommunityTestProvider, { client: qc, registry, userId: "u_me", retainOwner: true }, children)

      const view = renderHook(() => ({
        channel: useChannelFollowingBots("ch_inflight"),
        server: useServerFollowingBots("srv_inflight"),
      }), { wrapper })
      await waitFor(() => expect(apiSpy).toHaveBeenCalledTimes(1))

      // Live STATUS_UPDATE(running) lands in canonical profiles while GET /following-bots is in flight.
      runtime.ws.actions.setPresence("bot_1", "online")
      projectCommunityWsEventToDb(qc, {
        type: "community:status.update",
        userId: "bot_1",
        statusEmoji: "⚡",
        statusText: "Working on it",
        isBot: true,
      })

      // Pure relation HTTP response resolves without any running flag.
      resolveFetch({
        bots: [{
          id: "bot_1",
          name: "Alli",
          discriminator: "6011",
          avatar: null,
          lastActivityAt: "2026-12-04T11:59:00.000Z",
        }],
      })

      await waitFor(() => {
        expect(view.result.current.channel.bots[0]?.running).toBe(true)
        expect(view.result.current.channel.runningCount).toBe(1)
        expect(view.result.current.server.ch_inflight?.[0]?.running).toBe(true)
      })

      view.unmount()
    } finally {
      apiSpy.mockRestore()
      qc.clear()
    }
  })
})
