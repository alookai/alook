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
import { DmHeader } from "./dm-header"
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

  it("opens bot profile and exposes inline Stop only for owned running bots", () => {
    const onOpenProfile = vi.fn()
    const onStopBot = vi.fn()
    const bots = [
      makeBot(1, { id: "bot_owned", name: "Alli", discriminator: "6011", running: true }),
      makeBot(2, { id: "bot_peer", name: "PeerBot", discriminator: "2222", running: true }),
    ]

    render(createElement(FollowingBotsTray, {
      open: true,
      bots,
      runningCount: 2,
      nowMs: NOW_MS,
      onClose: vi.fn(),
      onOpenProfile,
      canStopBot: (id: string) => id === "bot_owned",
      onStopBot,
    }))

    fireEvent.click(screen.getByRole("button", { name: "Alli" }))
    expect(onOpenProfile).toHaveBeenCalledWith("Alli", expect.anything(), "6011", "bot_owned")

    const stopButton = screen.getByRole("button", { name: "Stop Alli" })
    fireEvent.click(stopButton)
    expect(onStopBot).toHaveBeenCalledExactlyOnceWith("bot_owned")
    expect(screen.queryByRole("button", { name: "Stop PeerBot" })).toBeNull()
  })
})
