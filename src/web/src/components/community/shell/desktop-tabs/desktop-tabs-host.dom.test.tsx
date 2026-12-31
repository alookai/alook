import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { render } from "@/test/react-dom-harness"
import type { DesktopTabViewItem } from "./desktop-tab-item"
import { DesktopTabsHost } from "./desktop-tabs-host"

afterEach(() => {
  setLocale("en", { reload: false })
})

type MockAttentionScope = {
  scopeId: string
  ordinaryUnread: boolean
  unreadCount: number
  attentionCount: number
}

const mocks = vi.hoisted(() => ({
  chromeMode: "custom" as "none" | "custom",
  tabs: [] as Array<{
    id: string
    routeKey: string
    kind: "home" | "channel" | "forum" | "post" | "thread" | "dm"
    cachedTitle: string
    pinned: boolean
    ephemeral: boolean
  }>,
  activeTabId: "tab-1",
  channelsById: new Map<string, { id: string; name: string; type: string; parentChannelId?: string | null }>(),
  serversById: new Map<string, { id: string; name: string }>(),
  dms: [] as Array<{ id: string; userId: string; kind: "dm" | "group_dm"; name: string; avatar: string }>,
  attentionByScopeId: new Map<string, MockAttentionScope>(),
  useChannelsByIds: vi.fn(),
  useServersByIds: vi.fn(),
  useDmProjection: vi.fn(),
  useAttentionScopesByIds: vi.fn(),
  tabBarProps: vi.fn(),
}))

vi.mock("@/hooks/use-desktop-window-chrome", () => ({
  useDesktopWindowChrome: () => ({
    chrome: { chromeMode: mocks.chromeMode, platform: "macos" },
    adapter: { windowActions: { minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn() } },
  }),
}))

vi.mock("@/hooks/community/use-desktop-tabs", () => ({
  useDesktopTabs: () => ({
    state: {
      tabs: mocks.tabs,
      activeTabId: mocks.activeTabId,
      closedStack: [],
    },
    canOpenNewTab: true,
    newTabRef: { current: null },
    selectHome: vi.fn(),
    selectTab: vi.fn(),
    closeTab: vi.fn(),
    openNewTab: vi.fn(),
    togglePin: vi.fn(),
    closeOtherTabs: vi.fn(),
    closeTabsToRight: vi.fn(),
    reopenClosedTab: vi.fn(),
  }),
}))

vi.mock("@/contexts/community/desktop-pane-context", () => ({
  useDesktopPaneToggle: () => null,
}))

vi.mock("@/lib/community-db/projections", () => ({
  useChannelsByIds: (ids: readonly string[], enabled?: boolean) => {
    mocks.useChannelsByIds(ids, enabled)
    if (!enabled || ids.length === 0) return new Map()
    return new Map(ids.flatMap((id) => {
      const row = mocks.channelsById.get(id)
      return row ? [[id, row]] : []
    }))
  },
  useServersByIds: (ids: readonly string[], enabled?: boolean) => {
    mocks.useServersByIds(ids, enabled)
    if (!enabled || ids.length === 0) return new Map()
    return new Map(ids.flatMap((id) => {
      const row = mocks.serversById.get(id)
      return row ? [[id, row]] : []
    }))
  },
  useDmProjection: (options?: Record<string, unknown>) => {
    mocks.useDmProjection(options)
    if (options?.enabled === false) return undefined
    const channelIds = options?.channelIds as readonly string[] | undefined
    if (!channelIds) return mocks.dms
    const wanted = new Set(channelIds)
    return mocks.dms.filter((dm) => wanted.has(dm.id))
  },
  useAttentionScopesByIds: (ids: readonly string[], enabled?: boolean) => {
    mocks.useAttentionScopesByIds(ids, enabled)
    if (!enabled || ids.length === 0) return new Map()
    return new Map(ids.flatMap((id) => {
      const row = mocks.attentionByScopeId.get(id)
      return row ? [[id, row]] : []
    }))
  },
}))

vi.mock("./desktop-tab-bar", () => ({
  DesktopTabBar: (props: { tabs: DesktopTabViewItem[] }) => {
    mocks.tabBarProps(props)
    return createElement("div", { "data-testid": "desktop-tab-bar" }, String(props.tabs.length))
  },
}))

describe("DesktopTabsHost scoped DB subscriptions", () => {
  beforeEach(() => {
    mocks.chromeMode = "custom"
    mocks.tabs = []
    mocks.activeTabId = "tab-1"
    mocks.channelsById.clear()
    mocks.serversById.clear()
    mocks.dms = []
    mocks.attentionByScopeId.clear()
    mocks.useChannelsByIds.mockClear()
    mocks.useServersByIds.mockClear()
    mocks.useDmProjection.mockClear()
    mocks.useAttentionScopesByIds.mockClear()
    mocks.tabBarProps.mockClear()
  })

  it("disables all scoped projection subscriptions when chromeMode is none", () => {
    mocks.chromeMode = "none"
    mocks.tabs = [
      {
        id: "tab-1",
        routeKey: "/c/channels/s1/ch1",
        kind: "channel",
        cachedTitle: "general",
        pinned: false,
        ephemeral: false,
      },
    ]
    const view = render(
      createElement(DesktopTabsHost, {
        accountId: "u1",
        frameHref: "/c/channels/s1/ch1",
        frameTabId: "tab-1",
        onNavigate: vi.fn(),
        onBridgeChange: vi.fn(),
      }),
    )
    expect(view.container.innerHTML).toBe("")
    expect(mocks.useChannelsByIds).toHaveBeenCalledWith(["ch1"], false)
    expect(mocks.useServersByIds).toHaveBeenCalledWith(["s1"], false)
    expect(mocks.useDmProjection).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }))
    expect(mocks.useAttentionScopesByIds).toHaveBeenCalledWith(["ch1"], false)
  })

  it("subscribes only to open tab IDs (plus parent channels) and projects channel, post, DM, sidechat, and home tabs", () => {
    mocks.tabs = [
      {
        id: "t-ch",
        routeKey: "/c/channels/s1/ch-text",
        kind: "channel",
        cachedTitle: "fallback",
        pinned: false,
        ephemeral: false,
      },
      {
        id: "t-post",
        routeKey: "/c/channels/s1/ch-post",
        kind: "thread",
        cachedTitle: "fallback",
        pinned: false,
        ephemeral: false,
      },
      {
        id: "t-srv",
        routeKey: "/c/channels/s2",
        kind: "channel",
        cachedTitle: "fallback",
        pinned: false,
        ephemeral: false,
      },
      {
        id: "t-dm",
        routeKey: "/c/me/dm-1",
        kind: "dm",
        cachedTitle: "fallback",
        pinned: false,
        ephemeral: false,
      },
      {
        id: "t-side",
        routeKey: "/c/me/dm-side",
        kind: "dm",
        cachedTitle: "fallback",
        pinned: false,
        ephemeral: false,
      },
      {
        id: "t-home",
        routeKey: "/c/me/bots",
        kind: "home",
        cachedTitle: "fallback",
        pinned: true,
        ephemeral: false,
      },
    ]
    mocks.activeTabId = "t-ch"
    mocks.serversById.set("s1", { id: "s1", name: "Alook" })
    mocks.serversById.set("s2", { id: "s2", name: "Labs" })
    mocks.channelsById.set("ch-text", { id: "ch-text", name: "general", type: "text" })
    mocks.channelsById.set("ch-post", {
      id: "ch-post",
      name: "CJK perf",
      type: "thread",
      parentChannelId: "ch-forum",
    })
    mocks.channelsById.set("ch-forum", { id: "ch-forum", name: "issues", type: "forum" })
    mocks.channelsById.set("dm-1", { id: "dm-1", name: "", type: "dm" })
    mocks.channelsById.set("dm-side", {
      id: "dm-side",
      name: "Perf notes",
      type: "thread",
      parentChannelId: "dm-parent",
    })
    mocks.channelsById.set("dm-parent", { id: "dm-parent", name: "", type: "dm" })
    mocks.dms = [
      { id: "dm-1", userId: "u-ada", kind: "dm", name: "Ada", avatar: "https://a.test/ada.png" },
      { id: "dm-parent", userId: "u-gus", kind: "dm", name: "Gus", avatar: "" },
    ]
    mocks.attentionByScopeId.set("ch-text", {
      scopeId: "ch-text",
      ordinaryUnread: true,
      unreadCount: 2,
      attentionCount: 1,
    })
    mocks.attentionByScopeId.set("dm-1", {
      scopeId: "dm-1",
      ordinaryUnread: false,
      unreadCount: 3,
      attentionCount: 0,
    })

    render(
      createElement(DesktopTabsHost, {
        accountId: "u1",
        frameHref: "/c/channels/s1/ch-text",
        frameTabId: "t-ch",
        onNavigate: vi.fn(),
        onBridgeChange: vi.fn(),
      }),
    )

    expect(mocks.useChannelsByIds).toHaveBeenNthCalledWith(1, ["ch-text", "ch-post", "dm-1", "dm-side"], true)
    expect(mocks.useChannelsByIds).toHaveBeenNthCalledWith(2, ["ch-forum", "dm-parent"], true)
    expect(mocks.useServersByIds).toHaveBeenCalledWith(["s1", "s1", "s2"], true)
    expect(mocks.useDmProjection).toHaveBeenCalledWith({
      includePresence: false,
      includeAttention: false,
      channelIds: ["dm-1", "dm-side", "dm-parent"],
      enabled: true,
    })
    expect(mocks.useAttentionScopesByIds).toHaveBeenCalledWith(["ch-text", "ch-post", "dm-1", "dm-side"], true)

    const { tabs } = mocks.tabBarProps.mock.calls.at(-1)![0] as { tabs: DesktopTabViewItem[] }
    const projected = tabs.map((t) => ({
      id: t.id,
      kind: t.kind,
      title: t.title,
      subtitle: t.subtitle,
      badge: t.badge,
    }))
    expect(projected).toEqual([
      {
        id: "t-ch",
        kind: "channel",
        title: "general",
        subtitle: "Alook",
        badge: { unread: true, mentionCount: 1 },
      },
      {
        id: "t-post",
        kind: "post",
        title: "CJK perf",
        subtitle: "Alook",
        badge: { unread: false, mentionCount: 0 },
      },
      {
        id: "t-srv",
        kind: "channel",
        title: "Labs",
        subtitle: undefined,
        badge: { unread: false, mentionCount: 0 },
      },
      {
        id: "t-dm",
        kind: "dm",
        title: "Ada",
        subtitle: undefined,
        badge: { unread: true, mentionCount: 0 },
      },
      {
        id: "t-side",
        kind: "dm",
        title: "Gus · Perf notes",
        subtitle: undefined,
        badge: { unread: false, mentionCount: 0 },
      },
      {
        id: "t-home",
        kind: "home",
        title: "Bots",
        subtitle: undefined,
        badge: { unread: false, mentionCount: 0 },
      },
    ])
  })

  it("resolves localized home section titles for root, machines, privacy, and schedule tabs", () => {
    mocks.tabs = [
      { id: "t-root", routeKey: "/c/me", kind: "home", cachedTitle: "", pinned: false, ephemeral: false },
      { id: "t-machines", routeKey: "/c/me/machines", kind: "home", cachedTitle: "", pinned: false, ephemeral: false },
      { id: "t-privacy", routeKey: "/c/me/privacy", kind: "home", cachedTitle: "", pinned: false, ephemeral: false },
      { id: "t-schedule", routeKey: "/c/me/schedule", kind: "home", cachedTitle: "", pinned: false, ephemeral: false },
    ]
    const hostProps = {
      accountId: "acc-1",
      frameHref: "/c/me",
      frameTabId: null,
      onNavigate: vi.fn(),
      onBridgeChange: vi.fn(),
    }
    const view = render(<DesktopTabsHost {...hostProps} />)
    const enTabs = (mocks.tabBarProps.mock.calls.at(-1)![0] as { tabs: DesktopTabViewItem[] }).tabs
    expect(enTabs.map((t) => t.title)).toEqual(["Home", "Machines", "Privacy", "Schedule"])
    view.unmount()

    setLocale("zh-CN", { reload: false })
    const zhView = render(<DesktopTabsHost {...hostProps} />)
    const zhTabs = (mocks.tabBarProps.mock.calls.at(-1)![0] as { tabs: DesktopTabViewItem[] }).tabs
    expect(zhTabs.map((t) => t.title)).toEqual([
      m.seo_home_breadcrumb(),
      m.home_preview_machines_heading(),
      m.community_bots_privacy_heading(),
      m.community_schedule_heading(),
    ])
    zhView.unmount()
  })
})
