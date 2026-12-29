import { Profiler, useCallback, useMemo, useState } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import type { Msg } from "@/lib/community/models/message"
import { INBOX_INITIAL_VISIBLE_ITEMS } from "@/hooks/community/use-inbox-progressive-tail"
import { InboxUnreadMessages } from "./inbox-unread-messages"
import { ShellFrameView } from "../shell-frame-view"
import { initialUserBarExtensionState, userBarExtensionReducer } from "../user-bar/user-bar-extension-state"

const mocks = vi.hoisted(() => ({
  messages: [] as Msg[],
  hasEarlierUnread: false,
  profiles: new Map<string, { id: string; name: string; kind: "human" | "bot" }>(),
  channels: new Map<string, { id: string; serverId: string | null; type: "text" | "dm" }>(),
  overlayCommits: 0,
  arrivalMotion: vi.fn(),
}))

vi.mock("@/lib/community/messages/message-arrival-motion", () => ({
  playMessageArrivalMotion: (...args: unknown[]) => mocks.arrivalMotion(...args),
}))

vi.mock("@/hooks/community/use-inbox-channel-messages", () => ({
  useInboxChannelMessages: () => ({
    messages: mocks.messages,
    loading: false,
    failed: false,
    empty: mocks.messages.length === 0,
    accessAllowed: true,
    hasEarlierUnread: mocks.hasEarlierUnread,
    retry: vi.fn(),
  }),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/projections")>()
  return {
    ...actual,
    useCanonicalIdentitiesByUserId: () => mocks.profiles,
    useCanonicalCommunityIdentity: (userId?: string) => (userId ? mocks.profiles.get(userId) : undefined),
    useChannelsByIds: () => mocks.channels,
    useCanonicalMessagesById: () => new Map(),
  }
})

vi.mock("../community-shell-layout", () => ({
  CommunityShellLayout: ({ rail, sidebar, main, userBar, overlays }: {
    rail: React.ReactNode
    sidebar: React.ReactNode
    main: React.ReactNode
    userBar: React.ReactNode
    overlays?: React.ReactNode
  }) => (
    <div data-testid="mock-shell-layout">
      <div data-testid="slot-rail">{rail}</div>
      <div data-testid="slot-sidebar">{sidebar}</div>
      <div data-testid="slot-main">{main}</div>
      <div data-testid="slot-userbar">{userBar}</div>
      <div data-testid="slot-overlays">{overlays}</div>
    </div>
  ),
}))

vi.mock("../dm-sidebar-slot", () => ({ DmSidebarSlot: () => <div data-testid="mock-dm-slot" /> }))
vi.mock("../server-sidebar-slot", () => ({ ServerSidebarSlot: () => <div data-testid="mock-server-slot" /> }))
vi.mock("../shell-frame-overlays", () => ({
  ShellFrameOverlays: () => {
    mocks.overlayCommits += 1
    return <div data-testid="mock-overlays" />
  },
}))
vi.mock("../desktop-tabs/desktop-chat-pane", () => ({
  DesktopChatPane: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="mock-desktop-chat-pane">{children}</div>
  ),
}))
vi.mock("../../tasks/lazy-task-detail-sheet", () => ({
  LazyTaskDetailSheet: () => null,
}))
vi.mock("@/hooks/community/focused-tab-subscriptions", () => ({
  BotTasksShellSubscription: () => null,
  FocusedTabSubscriptions: () => null,
}))
vi.mock("@/hooks/community/use-running-owned-bots", () => ({
  useRunningOwnedBots: () => ({ runningBots: [] }),
}))
vi.mock("@/hooks/use-preload-server-theme-packs", () => ({
  usePreloadServerThemePacks: () => {},
}))
vi.mock("@/lib/theme/theme-scope", () => ({
  useServerThemeScope: () => null,
}))
vi.mock("../rail/server-rail", () => ({
  ServerRail: () => <div data-testid="mock-server-rail" />,
}))
vi.mock("../rail/use-community-rail-hrefs", () => ({
  useCommunityRailHrefs: () => ({ homeHref: "/c/me", serverHrefs: {} }),
}))
vi.mock("../rail/rail-status-dock", () => ({
  RailLowerMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  RailStatusDock: () => null,
}))
vi.mock("../rail/offline-machine-rail-alert", () => ({ OfflineMachineRailAlert: () => null }))
vi.mock("../rail/gentle-reminders-rail-alert", () => ({ GentleRemindersRailAlert: () => null }))
vi.mock("./community-inbox-popover-lazy", () => ({
  LazyInboxPopover: () => <div data-testid="mock-lazy-inbox-popover">Inbox Open</div>,
}))
vi.mock("../user-bar/user-bar", () => ({
  UserBar: ({ inboxOpen, onInboxOpenChange, extension }: {
    inboxOpen?: boolean
    onInboxOpenChange?: (open: boolean) => void
    extension?: { active: string; inbox: React.ReactNode }
  }) => (
    <div>
      <button
        type="button"
        data-testid="toggle-inbox-btn"
        onClick={() => onInboxOpenChange?.(!inboxOpen)}
      >
        Toggle Inbox
      </button>
      {extension?.active === "inbox" ? extension.inbox : null}
    </div>
  ),
}))

function buildUnreadBurst(count: number): Msg[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `m-${idx + 1}`,
    type: "chat" as const,
    seq: idx + 1,
    authorId: "u-peer",
    authorName: "Aria",
    content: `Unread message #${idx + 1}`,
    createdAt: new Date(Date.UTC(2026, 11, 29, 10, 0, idx)).toISOString(),
  }))
}

beforeEach(() => {
  mocks.messages = buildUnreadBurst(30)
  mocks.hasEarlierUnread = true
  mocks.profiles = new Map([["u-peer", { id: "u-peer", name: "Aria", kind: "human" }]])
  mocks.channels = new Map([["ch-heavy", { id: "ch-heavy", serverId: "srv-1", type: "text" }]])
  mocks.overlayCommits = 0
  mocks.arrivalMotion.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("Desktop Inbox open performance regressions", () => {
  it("mounts only the first 8 unread messages first and appends the remaining 22 with 0 scroll shift", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const qc = new QueryClient()
    const registry = createCommunityDbRegistry(qc, "u-viewer")
    try {
      const view = render(
        <QueryClientProvider client={qc}>
          <CommunityDbProvider registry={registry}>
            <div data-slot="scroll-area-viewport" data-testid="inbox-viewport">
              <InboxUnreadMessages
                channelId="ch-heavy"
                channelType="text"
                throughSeq={30}
                mentions={[]}
                viewerUserId="u-viewer"
              />
            </div>
          </CommunityDbProvider>
        </QueryClientProvider>,
      )

      const initialRows = view.container.querySelectorAll("[data-inbox-message-key]")
      expect(initialRows).toHaveLength(INBOX_INITIAL_VISIBLE_ITEMS)
      expect(initialRows[0]).toHaveAttribute("data-inbox-message-key", "msg:id:m-1")
      expect(initialRows[initialRows.length - 1]).toHaveAttribute("data-inbox-message-key", "msg:id:m-8")
      expect(view.container.querySelector('[data-slot="inbox-earlier-unread-banner"]')).not.toBeNull()

      const viewport = view.getByTestId("inbox-viewport")
      let mockScrollTop = 80
      Object.defineProperty(viewport, "scrollTop", {
        configurable: true,
        get: () => mockScrollTop,
        set: (value: number) => {
          mockScrollTop = value
        },
      })

      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(16)
      })
      act(() => {
        for (const cb of rafCallbacks.splice(0)) cb(32)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
      })

      const hydratedRows = view.container.querySelectorAll("[data-inbox-message-key]")
      expect(hydratedRows).toHaveLength(30)
      expect(hydratedRows[0]).toHaveAttribute("data-inbox-message-key", "msg:id:m-1")
      expect(hydratedRows[29]).toHaveAttribute("data-inbox-message-key", "msg:id:m-30")
      // Appending below the initial 8 preserves restored scrollTop with exact 0px shift
      // and does not trigger arrival motion on the initial 22 hydrated rows.
      expect(mockScrollTop).toBe(80)
      expect(mocks.arrivalMotion).not.toHaveBeenCalled()

      // Subsequent live WS message (#31) after hydration animates cleanly.
      mocks.messages = buildUnreadBurst(31)
      view.rerender(
        <QueryClientProvider client={qc}>
          <CommunityDbProvider registry={registry}>
            <div data-slot="scroll-area-viewport" data-testid="inbox-viewport">
              <InboxUnreadMessages
                channelId="ch-heavy"
                channelType="text"
                throughSeq={31}
                mentions={[]}
                viewerUserId="u-viewer"
              />
            </div>
          </CommunityDbProvider>
        </QueryClientProvider>,
      )
      expect(view.container.querySelectorAll("[data-inbox-message-key]")).toHaveLength(31)
      expect(mocks.arrivalMotion).toHaveBeenCalledTimes(1)
      view.unmount()
    } finally {
      rafSpy.mockRestore()
      await registry.cleanup()
      qc.clear()
    }
  })

  it("hydrates remaining unread messages immediately when user scrolls the card viewport", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    const qc = new QueryClient()
    const registry = createCommunityDbRegistry(qc, "u-viewer")
    try {
      const view = render(
        <QueryClientProvider client={qc}>
          <CommunityDbProvider registry={registry}>
            <div data-slot="scroll-area-viewport" data-testid="inbox-viewport">
              <InboxUnreadMessages
                channelId="ch-heavy"
                channelType="text"
                throughSeq={30}
                mentions={[]}
                viewerUserId="u-viewer"
              />
            </div>
          </CommunityDbProvider>
        </QueryClientProvider>,
      )

      expect(view.container.querySelectorAll("[data-inbox-message-key]")).toHaveLength(INBOX_INITIAL_VISIBLE_ITEMS)
      const viewport = view.getByTestId("inbox-viewport")
      Object.defineProperty(viewport, "scrollTop", { configurable: true, value: 0 })
      fireEvent.scroll(viewport)
      expect(view.container.querySelectorAll("[data-inbox-message-key]")).toHaveLength(30)
      view.unmount()
    } finally {
      rafSpy.mockRestore()
      await registry.cleanup()
      qc.clear()
    }
  })

  it("never crops live WS messages crossing 8 -> 9 and preserves arrival motion", async () => {
    mocks.messages = buildUnreadBurst(INBOX_INITIAL_VISIBLE_ITEMS)
    mocks.hasEarlierUnread = false
    const qc = new QueryClient()
    const registry = createCommunityDbRegistry(qc, "u-viewer")
    try {
      const renderTree = (throughSeq: number) => (
        <QueryClientProvider client={qc}>
          <CommunityDbProvider registry={registry}>
            <div data-slot="scroll-area-viewport">
              <InboxUnreadMessages
                channelId="ch-heavy"
                channelType="text"
                throughSeq={throughSeq}
                mentions={[]}
                viewerUserId="u-viewer"
              />
            </div>
          </CommunityDbProvider>
        </QueryClientProvider>
      )
      const view = render(renderTree(8))
      expect(view.container.querySelectorAll("[data-inbox-message-key]")).toHaveLength(8)
      expect(mocks.arrivalMotion).not.toHaveBeenCalled()

      mocks.messages = buildUnreadBurst(9)
      view.rerender(renderTree(9))
      const rows = view.container.querySelectorAll("[data-inbox-message-key]")
      expect(rows).toHaveLength(9)
      expect(rows[8]).toHaveAttribute("data-inbox-message-key", "msg:id:m-9")
      expect(mocks.arrivalMotion).toHaveBeenCalledTimes(1)
      view.unmount()
    } finally {
      await registry.cleanup()
      qc.clear()
    }
  })

  it("triggers 0 React commits on main, sidebar, and overlays when opening and closing Desktop Inbox", () => {
    const commits = { main: 0, sidebar: 0 }
    const onMainRender = () => { commits.main += 1 }
    const onSidebarRender = () => { commits.sidebar += 1 }

    const stableCheckpoint = {
      surface: "detail" as const,
      targetHref: "/c/channels/srv-1/ch-1",
      rail: { kind: "keep" as const },
      sidebar: { kind: "keep" as const },
      main: { kind: "keep" as const },
    }
    const stableRail = {
      railProps: {
        servers: [],
        homeHref: "/c/me",
        homeUnread: false,
        homeUnreadCount: 0,
        serverHrefs: {},
        folders: [],
        topOrder: [],
        activeServerId: "srv-1",
        serversLoading: false,
        serversError: false,
        retryingServers: false,
        onRetryServers: vi.fn(),
        view: "server" as const,
        onHome: vi.fn(),
        onServerNavigate: vi.fn(),
        onCreateServer: vi.fn(),
      },
      onOpenMachines: vi.fn(),
      onOpenHref: vi.fn(),
      navigate: vi.fn(),
    }
    const stableProfile = {
      currentUser: { id: "u-1", name: "Gus", avatar: "G" },
      profile: null,
      preview: null,
      attachmentPreview: null,
      forwardedPreview: null,
      activePage: null,
      editingProfile: false,
      closeProfile: vi.fn(),
      profileMessage: vi.fn(),
      updateOwnStatus: vi.fn(),
      openOwnerProfile: vi.fn(),
      openUserSettings: vi.fn(),
    }
    const stableDaemonUpdate = {
      eligibleMachines: [],
      eligibleMachineIds: [],
      update: null,
      collapse: vi.fn(),
      open: vi.fn(),
      request: vi.fn(),
    }

    function Harness() {
      const [ext, setExt] = useState(initialUserBarExtensionState)
      const onInboxOpenChange = useCallback((open: boolean) => {
        setExt((cur) => userBarExtensionReducer(cur, open
          ? { type: "extension.open", extension: "inbox" }
          : { type: "extension.close", extension: "inbox" }))
      }, [])
      const dismiss = useCallback(() => {
        setExt((cur) => userBarExtensionReducer(cur, { type: "extension.close" }))
      }, [])
      const inbox = useMemo(() => ({
        popoverProps: {},
        unreadCount: 3,
        unreadCountPartial: false,
        todoCount: 0,
        hasUnread: true,
        open: ext.active === "inbox",
        onOpenChange: onInboxOpenChange,
        onPrefetch: vi.fn(),
      }), [ext.active, onInboxOpenChange])
      const renderSidebar = useCallback(() => (
        <Profiler id="sidebar" onRender={onSidebarRender}>
          <div data-testid="sidebar-body">Sidebar</div>
        </Profiler>
      ), [])
      const mainChild = useMemo(() => (
        <Profiler id="main" onRender={onMainRender}>
          <div data-testid="main-body">Main Chat Stream</div>
        </Profiler>
      ), [])

      return (
        <ShellFrameView
          breakpoint="desktop"
          checkpoint={stableCheckpoint as never}
          sidebar={renderSidebar}
          rail={stableRail as never}
          profile={stableProfile as never}
          inbox={inbox as never}
          inboxOpening={false}
          userBarExtension={ext}
          daemonUpdate={stableDaemonUpdate as never}
          onUserBarInboxOpenChange={onInboxOpenChange}
          onUserBarOpenProfile={vi.fn()}
          onUserBarOpenUpdate={vi.fn()}
          dismissUserBarExtension={dismiss}
        >
          {mainChild}
        </ShellFrameView>
      )
    }

    const view = render(<Harness />)
    expect(commits.main).toBe(1)
    expect(commits.sidebar).toBe(1)
    expect(mocks.overlayCommits).toBe(1)

    fireEvent.click(view.getByTestId("toggle-inbox-btn"))
    expect(view.getByTestId("mock-lazy-inbox-popover")).toBeInTheDocument()
    expect(commits.main).toBe(1)
    expect(commits.sidebar).toBe(1)
    expect(mocks.overlayCommits).toBe(1)

    fireEvent.click(view.getByTestId("toggle-inbox-btn"))
    expect(view.queryByTestId("mock-lazy-inbox-popover")).toBeNull()
    expect(commits.main).toBe(1)
    expect(commits.sidebar).toBe(1)
    expect(mocks.overlayCommits).toBe(1)
    view.unmount()
  })
})
