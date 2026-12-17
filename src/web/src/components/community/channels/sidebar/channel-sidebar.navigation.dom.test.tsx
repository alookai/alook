import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, setupUser, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider, useServerSidebarProjection, useServerTreeProjection } from "@/lib/community-db/projections"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { ingestServerDetail, ingestServers } from "@/lib/community-db/sync"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { channelResourceFixture, serverDirectoryFixture, serverRailResponseFixture } from "@/test/community-resource-fixtures"
import { ChannelSidebar } from "./channel-sidebar"
import { useChannelTree } from "./use-channel-tree"

vi.mock("next/link", async () => ({ default: (await import("@/test/community-link-mock")).CommunityLinkMock }))
vi.mock("../../shell/community-me-routes-bundle", () => ({}))
vi.mock("../../shell/shell-overlays-bundle", async () => ({
  CreateChannelDialog: (await import("../../settings/create-channel-dialog")).CreateChannelDialog,
  CreateCategoryDialog: (await import("../../settings/create-category-dialog")).CreateCategoryDialog,
  CategorySettingsDialog: (await import("../../settings/category-settings-dialog")).CategorySettingsDialog,
  InviteDialog: (await import("../../social/invite-dialog")).InviteDialog,
  ChannelAddMembersDialog: (await import("../../members/channel-add-members-dialog")).ChannelAddMembersDialog,
}))
beforeAll(async () => {
  await import("../../shell/shell-overlays-bundle")
})

function Sidebar({ onPick, isAdmin = true, grouped = false, onReorder, unread = false, passiveUnread = false, muted = false, actions = false }: {
  unread?: boolean
  passiveUnread?: boolean
  muted?: boolean
  onPick: (id: string) => void
  isAdmin?: boolean
  grouped?: boolean
  onReorder?: (ids: string[]) => void
  actions?: boolean
}) {
  const tree = useChannelTree([{ id: grouped ? "group" : "none", name: grouped ? "Group" : "", channels: [
    { id: "one", name: "One", active: false, unread: false, type: "text" },
    { id: "two", name: unread ? "design-feedback-with-a-long-channel-name" : "Two", active: false, unread, passiveUnread, muted, type: "forum" },
  ] }])
  return <ChannelSidebar tree={tree} serverId="server" serverName="Server" activeChannel="one"
    setActiveChannel={onPick} onReorderChannels={onReorder} noHeader isAdmin={isAdmin}
    onCreateChannel={actions ? async () => "created" : undefined} />
}

describe("real sortable channel navigation surface", () => {
  it("does not collapse an empty category before its first channel arrives", async () => {
    function EmptyCategory({ filled }: { filled: boolean }) {
      const tree = useChannelTree([{ id: "empty", name: "Empty", channels: filled ? [{ id: "first", name: "First", active: false, unread: false }] : [] }])
      return <ChannelSidebar tree={tree} serverName="Server" activeChannel="" setActiveChannel={() => {}} noHeader />
    }
    const view = render(<EmptyCategory filled={false} />)
    const header = view.getByTestId(tid.categoryHeader("empty"))
    const toggle = view.getByRole("button", { name: "Empty" })
    expect(toggle).not.toHaveAttribute("aria-expanded")
    expect(header.querySelector(".lucide-chevron-down")).toBeNull()
    await setupUser().click(toggle)
    view.rerender(<EmptyCategory filled />)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(header.querySelector(".lucide-chevron-down")).not.toBeNull()
    expect(view.getByTestId(tid.channelRow("first"))).toBeVisible()
  })
  it("keeps nested category action keys separate from disclosure keys", async () => {
    const view = render(<Sidebar onPick={vi.fn()} grouped actions />)
    const toggle = view.getByRole("button", { name: "Group" })
    const user = setupUser()
    act(() => toggle.focus())
    await user.keyboard("{Enter}")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    act(() => view.getByRole("button", { name: "Create channel in Group" }).focus())
    await user.keyboard(" ")
    expect(await view.findByRole("dialog")).toBeVisible()
    expect(toggle).toHaveAttribute("aria-expanded", "false")
  })
  it("keeps a left half-dot outside the long channel name layout", () => {
    const view = render(<Sidebar onPick={vi.fn()} unread />)
    const row = view.getByTestId(tid.channelRow("two"))
    expect(row.querySelector(".truncate")).toHaveTextContent("design-feedback-with-a-long-channel-name")
    expect(row.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("absolute", "-left-2", "inset-y-0", "my-auto", "rounded-r-full", "transition-opacity", "opacity-100", "h-2.5")
    expect(row.querySelector('[data-slot="community-channel-unread-indicator"]')).not.toHaveClass("-translate-y-1/2", "transition")
    const readIndicator = view.getByTestId(tid.channelRow("one")).querySelector('[data-slot="community-channel-unread-indicator"]')
    expect(readIndicator).toHaveClass("inset-y-0", "my-auto", "transition-opacity", "opacity-0", "h-0")
    expect(readIndicator).not.toHaveClass("-translate-y-1/2", "transition")
  })

  it("mounts channel scroll fade on a non-scrolling wrapper driven by ScrollArea overflow edges without scroll-fade-y on the viewport", () => {
    vi.stubGlobal("ResizeObserver", undefined)
    try {
      const view = render(<Sidebar onPick={vi.fn()} unread />)
      const scrollArea = view.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
      const fadeLayer = scrollArea.querySelector<HTMLElement>(':scope > [data-slot="channel-sidebar-fade-layer"]')!
      const viewport = view.getByTestId(tid.channelSidebarScroll)

      expect(fadeLayer).not.toBeNull()
      expect(fadeLayer.contains(viewport)).toBe(true)
      expect(viewport).not.toHaveClass("scroll-fade-y")
      expect(viewport).not.toHaveClass("scroll-fade-4")

      const setScrollGeometry = (metrics: { scrollHeight: number; clientHeight: number; scrollTop: number }) => {
        Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: metrics.scrollHeight })
        Object.defineProperty(viewport, "clientHeight", { configurable: true, value: metrics.clientHeight })
        Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 240 })
        Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 240 })
        Object.defineProperty(viewport, "scrollTop", { configurable: true, writable: true, value: metrics.scrollTop })
      }

      setScrollGeometry({ scrollHeight: 240, clientHeight: 360, scrollTop: 0 })
      fireEvent.scroll(viewport)
      expect(scrollArea).not.toHaveAttribute("data-overflow-y-start")
      expect(scrollArea).not.toHaveAttribute("data-overflow-y-end")

      setScrollGeometry({ scrollHeight: 720, clientHeight: 360, scrollTop: 0 })
      fireEvent.scroll(viewport)
      expect(scrollArea).not.toHaveAttribute("data-overflow-y-start")
      expect(scrollArea).toHaveAttribute("data-overflow-y-end")

      setScrollGeometry({ scrollHeight: 720, clientHeight: 360, scrollTop: 120 })
      fireEvent.scroll(viewport)
      expect(scrollArea).toHaveAttribute("data-overflow-y-start")
      expect(scrollArea).toHaveAttribute("data-overflow-y-end")

      setScrollGeometry({ scrollHeight: 720, clientHeight: 360, scrollTop: 360 })
      fireEvent.scroll(viewport)
      expect(scrollArea).toHaveAttribute("data-overflow-y-start")
      expect(scrollArea).not.toHaveAttribute("data-overflow-y-end")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("shows a soft passive unread dot with muted label and BellOff for a muted channel", () => {
    const view = render(<Sidebar onPick={vi.fn()} unread muted />)
    const row = view.getByTestId(tid.channelRow("two"))
    expect(row).toHaveClass("text-muted-foreground")
    expect(row.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-2.5")
    expect(row.querySelector("svg.lucide-bell-off")).not.toBeNull()
  })

  it("keeps unread dot without foreground title highlight on passive-only channels and threads", () => {
    const view = render(<Sidebar onPick={vi.fn()} unread passiveUnread />)
    const row = view.getByTestId(tid.channelRow("two"))
    expect(row).toHaveClass("text-muted-foreground")
    expect(row).not.toHaveClass("text-foreground")
    expect(row.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-2.5")
    expect(row.querySelector("svg.lucide-bell-off")).toBeNull()
    view.rerender(<Sidebar onPick={vi.fn()} unread passiveUnread={false} />)
    expect(view.getByTestId(tid.channelRow("two"))).toHaveClass("text-foreground")
  })

  it("keeps href and drag attributes on the anchor and Enter activates once", async () => {
    const onPick = vi.fn()
    const view = render(<Sidebar onPick={onPick} />)
    const anchor = view.getByTestId(tid.channelRow("two"))
    expect(anchor.tagName).toBe("A")
    expect(anchor).toHaveAttribute("role", "link")
    expect(anchor).toHaveAttribute("href", "/c/channels/server/two")
    expect(anchor).toHaveAttribute("aria-roledescription", "draggable")
    fireEvent.focus(anchor)
    expect(anchor).not.toHaveAttribute("data-prefetch")
    act(() => anchor.focus())
    await setupUser().keyboard("{Enter}")
    expect(onPick.mock.calls).toEqual([["two"]])
  })

  it("Space and Tab keep ordinary link navigation without keyboard sorting", async () => {
    const onPick = vi.fn()
    const view = render(<Sidebar onPick={onPick} />)
    const anchor = view.getByTestId(tid.channelRow("two"))
    act(() => anchor.focus())
    const user = setupUser()
    await user.keyboard(" ")
    expect(anchor).not.toHaveAttribute("aria-pressed")
    expect(onPick).not.toHaveBeenCalled()
    await user.keyboard("{Tab}")
    expect(view.queryByText(/was dropped/i)).not.toBeInTheDocument()
    expect(onPick).not.toHaveBeenCalled()
  })

  it.each([false, true])("lets ordinary members navigate without reorder, grouped=%s", async (grouped) => {
    const onPick = vi.fn()
    const onReorder = vi.fn()
    const view = render(<Sidebar onPick={onPick} onReorder={onReorder} isAdmin={false} grouped={grouped} />)
    const anchor = view.getByTestId(tid.channelRow("two"))
    expect(anchor.tagName).toBe("A")
    expect(anchor).toHaveAttribute("role", "link")
    expect(anchor).toHaveAttribute("href", "/c/channels/server/two")
    expect(anchor).not.toHaveAttribute("aria-disabled", "true")
    expect(anchor).not.toHaveAttribute("aria-roledescription")
    expect(anchor).not.toHaveAttribute("aria-describedby")
    const user = setupUser()
    await user.click(anchor)
    expect(onPick.mock.calls).toEqual([["two"]])
    act(() => anchor.focus())
    await user.keyboard(" ")
    expect(anchor).not.toHaveAttribute("aria-pressed", "true")
    expect(view.queryByText(/was picked up/i)).not.toBeInTheDocument()
    expect(onPick.mock.calls).toEqual([["two"]])
    await user.keyboard("{Enter}")
    expect(onPick.mock.calls).toEqual([["two"], ["two"]])
    expect(onReorder).not.toHaveBeenCalled()
    for (const element of [view.getByTestId(tid.channelSidebarScroll), anchor, ...(grouped ? [view.getByText("Group")] : [])]) {
      fireEvent.contextMenu(element, { button: 2 })
      expect(view.queryByRole("menu")).toBeNull()
    }
  })
})

it.each(["list", "row", "category"] as const)("retires an open %s menu when actions become unavailable without reviving it or replacing content", async kind => {
  const onPick = vi.fn()
  const view = render(<Sidebar onPick={onPick} grouped />)
  const scroll = view.getByTestId(tid.channelSidebarScroll)
  const row = view.getByTestId(tid.channelRow("two"))
  const category = view.getByText("Group")
  const trigger = kind === "list" ? scroll : kind === "row" ? row : category.closest('[data-slot="context-menu-trigger"]')!
  fireEvent.contextMenu(trigger, { button: 2 })
  expect(await view.findByRole("menu")).toBeVisible()
  view.rerender(<Sidebar onPick={onPick} isAdmin={false} grouped />)
  expect(view.queryByRole("menu")).toBeNull()
  view.rerender(<Sidebar onPick={onPick} grouped />)
  const closing = view.queryByRole("menu")
  if (closing) expect(closing).toHaveAttribute("data-closed")
  await waitFor(() => expect(view.queryByRole("menu")).toBeNull())
  expect(view.getByTestId(tid.channelSidebarScroll)).toBe(scroll)
  expect(view.getByTestId(tid.channelRow("two"))).toBe(row)
  expect(view.getByText("Group")).toBe(category)
  expect(onPick).not.toHaveBeenCalled()
})

it("keeps window blur listeners O(1) at rest and virtualizes large channel trees", () => {
  const addWindowListener = vi.spyOn(window, "addEventListener")
  try {
    function LargeSidebar() {
      const categories = Array.from({ length: 10 }, (_, catIndex) => ({
        id: `cat-${catIndex}`,
        name: `Category ${catIndex}`,
        channels: Array.from({ length: 20 }, (_, chIndex) => ({
          id: `ch-${catIndex}-${chIndex}`,
          name: `channel-${catIndex}-${chIndex}`,
          active: false,
          unread: false,
          type: "text" as const,
        })),
      }))
      const tree = useChannelTree(categories)
      return <ChannelSidebar tree={tree} serverId="server" serverName="Big Server" activeChannel="ch-0-0"
        setActiveChannel={() => {}} noHeader isAdmin />
    }
    const view = render(<LargeSidebar />)
    const blurListeners = addWindowListener.mock.calls.filter(([type]) => String(type) === "blur")
    expect(blurListeners.length).toBeLessThanOrEqual(1)
    const renderedChannels = view.container.querySelectorAll("[data-channel-tree-row]")
    expect(renderedChannels.length).toBeGreaterThan(0)
    expect(renderedChannels.length).toBeLessThan(60)
  } finally {
    addWindowListener.mockRestore()
  }
})

describe("ForumSidebarThreadRow effective mute precedence", () => {
  const sampleThreads = [
    {
      id: "th_unmuted",
      parentChannelId: "two",
      parentMessageId: "m_1",
      title: "Explicitly unmuted",
      activityAt: "2026-01-02T00:00:00.000Z",
      expiresAt: "2099-01-02T00:00:00.000Z",
      unread: true,
    },
    {
      id: "th_muted",
      parentChannelId: "two",
      parentMessageId: "m_2",
      title: "Explicitly muted",
      activityAt: "2026-01-02T00:01:00.000Z",
      expiresAt: "2099-01-02T00:00:00.000Z",
      unread: true,
    },
    {
      id: "th_inherit",
      parentChannelId: "two",
      parentMessageId: "m_3",
      title: "Inherits parent/server",
      activityAt: "2026-01-02T00:02:00.000Z",
      expiresAt: "2099-01-02T00:00:00.000Z",
      unread: true,
    },
  ]

  function ThreadMuteSidebar({
    mutedChannels,
    serverMuted,
  }: {
    mutedChannels?: Record<string, boolean>
    serverMuted?: boolean
  }) {
    const tree = useChannelTree([{ id: "group", name: "Group", channels: [
      { id: "one", name: "One", active: false, unread: false, type: "text" },
      { id: "two", name: "Ideas", active: false, unread: true, type: "forum" },
    ] }])
    return <ChannelSidebar
      tree={tree}
      serverId="server"
      serverName="Server"
      activeChannel="one"
      setActiveChannel={() => {}}
      noHeader
      mutedChannels={mutedChannels}
      serverMuted={serverMuted}
      forumThreadsByParent={{ two: sampleThreads }}
    />
  }

  it("applies thread > parent > server mute precedence on sidebar thread rows and top-level channels", () => {
    // Muted parent with explicit unmute on th_unmuted: th_unmuted shows dot & emphasis; th_inherit keeps passive dot with soft muted label.
    const view = render(<ThreadMuteSidebar mutedChannels={{ two: true, th_unmuted: false }} serverMuted={false} />)
    const unmutedRow = view.getByTestId(tid.forumSidebarThread("th_unmuted"))
    const inheritRow = view.getByTestId(tid.forumSidebarThread("th_inherit"))
    expect(unmutedRow).toHaveClass("text-foreground")
    expect(unmutedRow.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
    expect(inheritRow).toHaveClass("text-muted-foreground")
    expect(inheritRow.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")

    // Unmuted parent with explicit mute on th_muted: th_muted renders muted label with passive dot; th_inherit shows emphasized unread dot.
    view.rerender(<ThreadMuteSidebar mutedChannels={{ two: false, th_muted: true }} serverMuted={false} />)
    expect(view.getByTestId(tid.forumSidebarThread("th_muted")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
    expect(view.getByTestId(tid.forumSidebarThread("th_muted"))).toHaveClass("text-muted-foreground")
    expect(view.getByTestId(tid.forumSidebarThread("th_inherit"))).toHaveClass("text-foreground")
    expect(view.getByTestId(tid.forumSidebarThread("th_inherit")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")

    // Server-level mute applies to top-level channel and inheriting threads; explicit thread unmute still wins.
    view.rerender(<ThreadMuteSidebar mutedChannels={{ th_unmuted: false }} serverMuted />)
    expect(view.getByTestId(tid.channelRow("two"))).toHaveClass("text-muted-foreground")
    expect(view.getByTestId(tid.channelRow("two")).querySelector("svg.lucide-bell-off")).not.toBeNull()
    expect(view.getByTestId(tid.channelRow("two")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-2.5")
    expect(view.getByTestId(tid.forumSidebarThread("th_inherit"))).toHaveClass("text-muted-foreground")
    expect(view.getByTestId(tid.forumSidebarThread("th_inherit")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
    expect(view.getByTestId(tid.forumSidebarThread("th_unmuted"))).toHaveClass("text-foreground")
    expect(view.getByTestId(tid.forumSidebarThread("th_unmuted")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")

    // Explicit parent unmute overrides server-level mute for top-level channel and inheriting threads.
    view.rerender(<ThreadMuteSidebar mutedChannels={{ two: false }} serverMuted />)
    expect(view.getByTestId(tid.channelRow("two"))).toHaveClass("text-foreground")
    expect(view.getByTestId(tid.channelRow("two")).querySelector("svg.lucide-bell-off")).toBeNull()
    expect(view.getByTestId(tid.forumSidebarThread("th_inherit"))).toHaveClass("text-foreground")
    expect(view.getByTestId(tid.forumSidebarThread("th_inherit")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
  })

  it("keeps passive-only sidebar threads muted while preserving their unread dot", () => {
    function PassiveThreadSidebar() {
      const tree = useChannelTree([{ id: "group", name: "Group", channels: [
        { id: "one", name: "One", active: false, unread: false, type: "text" },
        { id: "two", name: "Ideas", active: false, unread: true, passiveUnread: true, type: "forum" },
      ] }])
      return <ChannelSidebar tree={tree} serverId="server" serverName="Server" activeChannel="one" setActiveChannel={() => {}} noHeader
        forumThreadsByParent={{ two: [{ ...sampleThreads[0]!, id: "th_passive", passiveUnread: true }, { ...sampleThreads[1]!, id: "th_active" }] }} />
    }
    const view = render(<PassiveThreadSidebar />)
    const parentRow = view.getByTestId(tid.channelRow("two"))
    const passiveRow = view.getByTestId(tid.forumSidebarThread("th_passive"))
    const activeRow = view.getByTestId(tid.forumSidebarThread("th_active"))
    expect(parentRow).toHaveClass("text-muted-foreground")
    expect(parentRow).not.toHaveClass("text-foreground")
    expect(parentRow.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-2.5")
    expect(passiveRow).toHaveClass("text-muted-foreground")
    expect(passiveRow).not.toHaveClass("text-foreground")
    expect(passiveRow.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
    expect(activeRow).toHaveClass("text-foreground")
    expect(activeRow.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
  })

  it("renders unread indicators only on child thread and post rows when parents have no direct unreads, and lights parents only on direct unreads", async () => {
    const client = new QueryClient()
    const registry = createCommunityDbRegistry(client, "viewer")
    await registry.preload()
    ingestServers(registry, serverRailResponseFixture({
      servers: [{ id: "srv-1", name: "Server", initial: "S", active: false, unread: false, mentions: 0, ownerId: "viewer" }],
    }, "viewer"))
    ingestServerDetail(registry, serverDirectoryFixture({
      id: "srv-1",
      name: "Server",
      categories: [{
        id: "cat-1",
        name: "Channels",
        channels: [
          { id: "ch-active", name: "Lobby", active: false, unread: false, type: "text" },
          { id: "ch-text", name: "General", active: false, unread: false, type: "text" },
          { id: "ch-forum", name: "Ideas", active: false, unread: false, type: "forum" },
        ],
      }],
    }))
    await writeCommunityCollectionRows(registry, "channels", [
      ...registry.collections.channels.values(),
      canonicalChannelRow(channelResourceFixture({
        id: "th-text",
        serverId: "srv-1",
        categoryId: null,
        name: "Side thread",
        type: "thread",
        parentChannelId: "ch-text",
        parentMessageId: "opener-text",
        lastMessageAt: "2026-12-14T12:00:00.000Z",
      })),
      canonicalChannelRow(channelResourceFixture({
        id: "post-1",
        serverId: "srv-1",
        categoryId: null,
        name: "Forum post",
        type: "thread",
        parentChannelId: "ch-forum",
        parentMessageId: "opener-forum",
        lastMessageAt: "2026-12-14T12:00:00.000Z",
      })),
    ], (row) => row.id)
    await writeCommunityCollectionRows(registry, "channelMemberships", [
      ...registry.collections.channelMemberships.values(),
      canonicalChannelMembershipRow("th-text", "viewer", "notify", { source: "explicit" }),
      canonicalChannelMembershipRow("post-1", "viewer", "notify", { source: "explicit" }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(registry, "messages", [
      { id: "opener-text", channelId: "ch-text", seq: 1, authorId: "peer", authorName: "Peer", authorAvatarVersion: 0, type: "chat", content: "Root message", replyToId: null, clientNonce: null, createdAt: "2026-12-14T11:00:00.000Z", attachments: [] },
      { id: "opener-forum", channelId: "ch-forum", seq: 1, authorId: "peer", authorName: "Peer", authorAvatarVersion: 0, type: "chat", content: "Forum post title", replyToId: null, clientNonce: null, createdAt: "2026-12-14T11:00:00.000Z", attachments: [] },
    ], (row) => row.id)
    await writeCommunityCollectionRows(registry, "attentionScopes", [
      { scopeId: "th-text", channelId: "th-text", serverId: "srv-1", parentChannelId: "ch-text", ordinaryUnread: true, lastUnreadSeq: 2, lastAttentionSeq: null, attentionCount: 0 },
      { scopeId: "post-1", channelId: "post-1", serverId: "srv-1", parentChannelId: "ch-forum", ordinaryUnread: true, lastUnreadSeq: 3, lastAttentionSeq: null, attentionCount: 0 },
    ], (row) => row.scopeId)

    const nowMs = Date.parse("2026-12-14T13:00:00.000Z")
    function ProjectedSidebar() {
      const server = useServerTreeProjection("srv-1")
      const sidebar = useServerSidebarProjection("srv-1", null, nowMs, undefined, false)
      const tree = useChannelTree(server?.categories ?? [])
      const forumThreadsByParent = (sidebar.projection?.threads ?? []).reduce<Record<string, typeof sampleThreads>>((grouped, thread) => {
        grouped[thread.parentChannelId] = [...(grouped[thread.parentChannelId] ?? []), thread]
        return grouped
      }, {})
      return (
        <ChannelSidebar
          tree={tree}
          serverId="srv-1"
          serverName="Server"
          activeChannel="ch-active"
          setActiveChannel={() => {}}
          noHeader
          forumThreadsByParent={forumThreadsByParent}
        />
      )
    }

    const view = render(
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <ProjectedSidebar />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )
    try {
      await waitFor(() => {
        expect(view.getByTestId(tid.forumSidebarThread("th-text")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
        expect(view.getByTestId(tid.forumSidebarThread("post-1")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
      })
      const textParentRow = view.getByTestId(tid.channelRow("ch-text"))
      const forumParentRow = view.getByTestId(tid.channelRow("ch-forum"))
      expect(textParentRow).toHaveClass("text-muted-foreground")
      expect(textParentRow).not.toHaveClass("text-foreground")
      expect(textParentRow.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-0")
      expect(forumParentRow).toHaveClass("text-muted-foreground")
      expect(forumParentRow).not.toHaveClass("text-foreground")
      expect(forumParentRow.querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-0")

      // Collapsing and re-expanding the category preserves independent parent vs child unread indicators.
      const user = setupUser()
      await user.click(view.getByRole("button", { name: "Channels" }))
      expect(view.queryByTestId(tid.channelRow("ch-text"))).toBeNull()
      await user.click(view.getByRole("button", { name: "Channels" }))
      expect(view.getByTestId(tid.channelRow("ch-text")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-0")
      expect(view.getByTestId(tid.channelRow("ch-forum")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-0")
      expect(view.getByTestId(tid.forumSidebarThread("th-text")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")
      expect(view.getByTestId(tid.forumSidebarThread("post-1")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-1")

      // Direct unreads on the parent text channel and parent forum channel light up their own rows.
      await act(async () => {
        await writeCommunityCollectionRows(registry, "attentionScopes", [
          { scopeId: "ch-text", channelId: "ch-text", serverId: "srv-1", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 5, lastAttentionSeq: null, attentionCount: 0 },
          { scopeId: "ch-forum", channelId: "ch-forum", serverId: "srv-1", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 2, lastAttentionSeq: null, attentionCount: 0 },
        ], (row) => row.scopeId)
      })
      await waitFor(() => {
        expect(view.getByTestId(tid.channelRow("ch-text")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-2.5")
        expect(view.getByTestId(tid.channelRow("ch-text"))).toHaveClass("text-foreground")
        expect(view.getByTestId(tid.channelRow("ch-forum")).querySelector('[data-slot="community-channel-unread-indicator"]')).toHaveClass("h-2.5")
        expect(view.getByTestId(tid.channelRow("ch-forum"))).toHaveClass("text-foreground")
      })
    } finally {
      view.unmount()
      await registry.cleanup()
      client.clear()
    }
  })
})
