import "fake-indexeddb/auto"
import React, { useCallback, useRef, useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ApiRequestOptions } from "@/lib/api/client"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { conversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"
import { useInboxAutoCollapse } from "@/hooks/community/use-inbox-auto-collapse"
import { useDeferredPostPaintJump } from "@/hooks/community/use-deferred-post-paint-jump"
import { communityKeys } from "@/lib/query-keys"
import { UserBarPopover } from "@/components/community/shell/user-bar/user-bar-popover"
import { InboxPopover } from "@/components/community/shell/inbox/community-inbox-popover"
import { useShellInboxController } from "@/components/community/shell/inbox/use-shell-inbox-controller"
import { initialUserBarExtensionState, userBarExtensionReducer } from "@/components/community/shell/user-bar/user-bar-extension-state"
import { tid } from "@/lib/community/testids"
import type { InboxPinnedDm, InboxTodo, Marked, UnreadServer } from "@/lib/community/models/inbox"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async (original) => ({
  ...(await original<typeof import("@/lib/api/client")>()),
  apiFetch: async (path: string, options?: ApiRequestOptions) => {
    options?.assertActive?.()
    return apiFetchMock(path, options)
  },
}))

vi.mock("./inbox-reply-composer", () => ({
  InboxReplyComposer: () => React.createElement("div", { "data-testid": "mock-inbox-reply-composer" }),
}))

beforeEach(() => {
  apiFetchMock.mockReset()
})

const unreadServer: UnreadServer = {
  serverId: "s1",
  serverName: "Alpha",
  channels: [
    {
      channelId: "c1",
      channelName: "general",
      type: "text",
      lastMessageAt: "2026-10-02T00:00:00.000Z",
      lastUnreadSeq: 5,
      unreadCount: 2,
      mentionCount: 0,
      hasDirectUnread: true,
      children: [
        {
          channelId: "thr_1",
          channelName: "side-thread",
          type: "thread",
          parentChannelId: "c1",
          lastMessageAt: "2026-10-02T00:01:00.000Z",
          lastUnreadSeq: 2,
          unreadCount: 1,
          mentionCount: 0,
        },
      ],
    },
  ],
}

const sampleTodo: InboxTodo = {
  id: "todo:q1",
  messageId: "q1",
  serverId: "s1",
  server: "Alpha",
  channelId: "c1",
  channel: "general",
  parentChannelId: null,
  createdAt: "2026-10-02T00:00:00.000Z",
  m: {
    id: "q1",
    seq: 4,
    authorId: "u_bot",
    authorName: "Bot",
    authorAvatar: "B",
    content: "Ship?",
    createdAt: "2026-10-02T00:00:00.000Z",
    type: "chat",
    decisionCard: {
      kind: "decision_card",
      version: 1,
      assignees: [],
      summary: "Ship now?",
      questions: [{ id: "q_1", question: "Proceed?", multiSelect: false, allowOther: false, options: [{ id: "yes", label: "Yes" }] }],
    },
  },
}

const sampleMarked: Marked = {
  id: "mk_1",
  serverId: "s1",
  server: "Alpha",
  channelId: "c1",
  channel: "general",
  m: {
    id: "m_mark",
    seq: 3,
    authorId: "u_peer",
    authorName: "Peer",
    authorAvatar: "P",
    content: "Marked note",
    createdAt: "2026-10-02T00:00:00.000Z",
    type: "chat",
  },
}

const samplePinnedDm: InboxPinnedDm = {
  channelId: "dm_pinned_1",
  kind: "dm",
  name: "Bob",
  userId: "u_bob",
  avatar: "B",
  unread: false,
}

describe("Path 2 hard performance gates — Inbox -> Channel jump (Journey #12 vs #14)", () => {
  it("unmounts UserBarPopover and its blur backdrop synchronously on Commit #1 when jumping from Inbox", async () => {
    const owner = await createCommunityQueryOwner()
    const observedCommits: Array<{ route: string; backdropPresent: boolean; extensionActive: string }> = []
    let activeInsidePopoverOnClose = true

    function Harness() {
      const anchorRef = useRef<HTMLDivElement>(null)
      const [route, setRoute] = useState("/c/channels/s1/origin")
      const [ext, setExt] = useState(initialUserBarExtensionState)
      const closeInboxExt = useCallback(() => {
        activeInsidePopoverOnClose = Boolean(
          document.activeElement instanceof HTMLElement
          && document.activeElement.closest("[data-alook-userbar-popover]"),
        )
        setExt((state) => userBarExtensionReducer(state, { type: "extension.close", extension: "inbox" }))
      }, [])
      const inbox = useInboxAutoCollapse({
        queryClient: owner.client,
        publishedHref: route,
        navigationPending: false,
        pendingHref: null,
        onClose: closeInboxExt,
      })

      const inboxActive = ext.active === "inbox" && inbox.open
      const openInbox = () => {
        inbox.onOpenChange(true)
        setExt((state) => userBarExtensionReducer(state, { type: "extension.open", extension: "inbox" }))
      }
      const jumpToChannel = () => {
        inbox.beginProjection(
          {
            kind: "channel-direct",
            identity: JSON.stringify(["channel-direct", "s1", "c1"]),
            fingerprint: "fp1",
            confirmationChannelId: "c1",
            serverId: "s1",
            channelId: "c1",
          },
          "/c/channels/s1/c1",
        )
        setRoute("/c/channels/s1/c1")
      }

      React.useLayoutEffect(() => {
        if (route === "/c/channels/s1/c1") {
          observedCommits.push({
            route,
            backdropPresent: Boolean(document.querySelector('[data-slot="inbox-backdrop"]')),
            extensionActive: ext.active,
          })
        }
      }, [route, ext.active])

      return (
        <div>
          <div ref={anchorRef} data-testid={tid.userBar}>
            <button type="button" data-testid="open-inbox" onClick={openInbox}>Open</button>
          </div>
          <div data-testid="active-route">{route}</div>
          <UserBarPopover
            open={inboxActive}
            anchor={anchorRef}
            inbox
            modeKey="inbox"
            onDismiss={closeInboxExt}
            onEscape={closeInboxExt}
          >
            {inboxActive ? (
              <div data-testid={tid.userBarExtension}>
                <button type="button" data-testid="inbox-jump-btn" onClick={jumpToChannel}>
                  Jump to c1
                </button>
              </div>
            ) : null}
          </UserBarPopover>
        </div>
      )
    }

    render(
      <QueryClientProvider client={owner.client}>
        <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
          <CommunityDbProvider registry={owner.registry}>
            <Harness />
          </CommunityDbProvider>
        </CommunityRuntimeProvider>
      </QueryClientProvider>,
    )

    fireEvent.click(screen.getByTestId("open-inbox"))
    await waitFor(() => expect(document.querySelector('[data-slot="inbox-backdrop"]')).not.toBeNull())

    const jumpBtn = screen.getByTestId("inbox-jump-btn")
    jumpBtn.focus()
    expect(document.activeElement).toBe(jumpBtn)
    fireEvent.click(jumpBtn)

    expect(activeInsidePopoverOnClose).toBe(false)
    expect(screen.getByTestId("active-route").textContent).toBe("/c/channels/s1/c1")
    expect(observedCommits.length).toBeGreaterThanOrEqual(1)
    // Hard gate: on the VERY FIRST commit where destination route mounts, the Inbox
    // popover + backdrop blur MUST already be unmounted (0 frame overlap).
    expect(observedCommits[0]).toEqual({
      route: "/c/channels/s1/c1",
      backdropPresent: false,
      extensionActive: "none",
    })
  })

  it("renders CommunityNavigationLink anchors and triggers hover prefetch on non-DM Inbox cards (channel, thread, todo, marked, pinned)", async () => {
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, conversationEntryFixture())
    // Keep c1 in directory channels collection (matching post-boot state) while clearing
    // its cached conversationEntry so hover warmup must fire even for known channels.
    owner.client.removeQueries()
    apiFetchMock.mockReturnValue(new Promise(() => {}))

    const view = render(
      <QueryClientProvider client={owner.client}>
        <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
          <CommunityDbProvider registry={owner.registry}>
            <InboxPopover
              unreads={[unreadServer]}
              unreadDms={[]}
              mentions={[]}
              todos={[sampleTodo]}
              marked={[sampleMarked]}
              pinnedDms={[samplePinnedDm]}
              hasProjectedUnreads
              hasProjectedMentions={false}
              activeTab="unreads"
              onOpenChannel={vi.fn()}
              onOpenThread={vi.fn()}
              onOpenTodo={vi.fn()}
              onOpenMarked={vi.fn()}
              onOpenPinnedDm={vi.fn()}
              renderUnreadMessages={() => <div />}
            />
          </CommunityDbProvider>
        </CommunityRuntimeProvider>
      </QueryClientProvider>,
    )

    // Todo card uses anchor link with ?seq=4
    const todoLink = screen.getByTestId(tid.inboxTodoOpen("q1"))
    expect(todoLink.tagName).toBe("A")
    expect(todoLink.getAttribute("href")).toBe("/c/channels/s1/c1?seq=4")

    // Server channel & child thread cards render anchor links (CommunityNavigationLink)
    const channelLink = screen.getByTestId(tid.inboxUnreadChannel("c1"))
    expect(channelLink.tagName).toBe("A")
    expect(channelLink.getAttribute("href")).toBe("/c/channels/s1/c1")

    const childLink = screen.getByTestId(tid.inboxUnreadChild("thr_1"))
    expect(childLink.tagName).toBe("A")
    expect(childLink.getAttribute("href")).toBe("/c/channels/s1/thr_1")

    // Hovering BOTH an already-known channel (c1) and a cold child thread (thr_1) warms entry + pins + permissions before click
    // Seed a non-observed persisted pins snapshot for thr_1 so we also verify the observed !== true guard refetches pins!
    owner.client.setQueryData(communityKeys.pins("thr_1"), { pins: [], observed: false })
    fireEvent.pointerEnter(channelLink)
    await waitFor(() => {
      const urls = apiFetchMock.mock.calls.map(([url]) => String(url))
      expect(urls.some((u) => u.includes("/api/community/channels/c1/messages?entry=1"))).toBe(true)
      expect(urls.some((u) => u === "/api/community/channels/c1/pins")).toBe(true)
      expect(urls.some((u) => u === "/api/community/channels/c1/permissions")).toBe(true)
    })
    apiFetchMock.mockClear()
    owner.client.removeQueries({ queryKey: communityKeys.channelPermissions("c1"), exact: true })
    fireEvent.pointerEnter(childLink)
    await waitFor(() => {
      const urls = apiFetchMock.mock.calls.map(([url]) => String(url))
      expect(urls.some((u) => u.includes("/api/community/channels/thr_1/messages?entry=1"))).toBe(true)
      // P2-1: cold child thread resolves parentChannelId ("c1") for permissions and refetches pins when observed !== true
      expect(urls.some((u) => u === "/api/community/channels/c1/permissions")).toBe(true)
      expect(urls.some((u) => u === "/api/community/channels/thr_1/pins")).toBe(true)
    })

    // Marked tab uses anchor link with ?seq=3
    view.rerender(
      <QueryClientProvider client={owner.client}>
        <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
          <CommunityDbProvider registry={owner.registry}>
            <InboxPopover
              unreads={[unreadServer]}
              unreadDms={[]}
              mentions={[]}
              todos={[]}
              marked={[sampleMarked]}
              pinnedDms={[samplePinnedDm]}
              hasProjectedUnreads
              hasProjectedMentions={false}
              activeTab="marked"
              onOpenChannel={vi.fn()}
              onOpenThread={vi.fn()}
              onOpenMarked={vi.fn()}
              onOpenPinnedDm={vi.fn()}
              renderUnreadMessages={() => <div />}
            />
          </CommunityDbProvider>
        </CommunityRuntimeProvider>
      </QueryClientProvider>,
    )
    const markedCard = screen.getByTestId(tid.inboxMarkedCard("mk_1"))
    const markedLink = markedCard.querySelector("a[href='/c/channels/s1/c1?seq=3']")
    expect(markedLink).not.toBeNull()

    // Pinned tab uses anchor link for DM
    view.rerender(
      <QueryClientProvider client={owner.client}>
        <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
          <CommunityDbProvider registry={owner.registry}>
            <InboxPopover
              unreads={[unreadServer]}
              unreadDms={[]}
              mentions={[]}
              todos={[]}
              marked={[]}
              pinnedDms={[samplePinnedDm]}
              hasProjectedUnreads
              hasProjectedMentions={false}
              activeTab="pinned"
              onOpenChannel={vi.fn()}
              onOpenThread={vi.fn()}
              onOpenMarked={vi.fn()}
              onOpenPinnedDm={vi.fn()}
              renderUnreadMessages={() => <div />}
            />
          </CommunityDbProvider>
        </CommunityRuntimeProvider>
      </QueryClientProvider>,
    )
    const pinnedRow = screen.getByTestId(tid.inboxPinnedRow("dm_pinned_1"))
    expect(pinnedRow.querySelector("a[href='/c/me/dm_pinned_1']")).not.toBeNull()
  })

  it("splits desktop Inbox jump across 2 frames (Frame 1 unmounts Popover/backdrop, Frame 2 pushes) and cancels stale jumps on reopen", async () => {
    const owner = await createCommunityQueryOwner()
    apiFetchMock.mockReturnValue(new Promise(() => {}))
    const pushImmediate = vi.fn()
    const pushedEvents: Array<{ href: string; backdropPresent: boolean }> = []

    const rafCallbacks: FrameRequestCallback[] = []
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    }) as typeof window.requestAnimationFrame
    window.cancelAnimationFrame = vi.fn()

    try {
      function SplitHarness() {
        const anchorRef = useRef<HTMLDivElement>(null)
        const [route, setRoute] = useState("/c/channels/s1/origin")
        const [ext, setExt] = useState(initialUserBarExtensionState)
        const closeInboxExt = useCallback(() => {
          setExt((state) => userBarExtensionReducer(state, { type: "extension.close", extension: "inbox" }))
        }, [])
        const router = React.useMemo(() => ({
          push: vi.fn(),
          pushImmediate: (href: string, prepare?: () => void) => {
            prepare?.()
            pushedEvents.push({
              href,
              backdropPresent: Boolean(document.querySelector('[data-slot="inbox-backdrop"]')),
            })
            pushImmediate(href)
            setRoute(href)
          },
          replace: vi.fn(),
          prefetch: vi.fn(),
        }), [])
        const ctrl = useShellInboxController({
          router,
          queryClient: owner.client,
          cancelPendingNavigation: vi.fn(),
          publishedHref: route,
          navigationPending: false,
          pendingHref: null,
          viewerId: "u_viewer",
          onCloseExtension: closeInboxExt,
          deferJumpNavigation: true,
        })
        const inboxActive = ext.active === "inbox" && ctrl.open
        return (
          <div>
            <div ref={anchorRef} data-testid={tid.userBar}>
              <button
                type="button"
                data-testid="open-inbox-split"
                onClick={() => {
                  ctrl.onOpenChange(true)
                  setExt((state) => userBarExtensionReducer(state, { type: "extension.open", extension: "inbox" }))
                }}
              >
                Open
              </button>
            </div>
            <div data-testid="split-route">{route}</div>
            <UserBarPopover
              open={inboxActive}
              anchor={anchorRef}
              inbox
              modeKey="inbox"
              onDismiss={closeInboxExt}
              onEscape={closeInboxExt}
            >
              {inboxActive ? (
                <div data-testid={tid.userBarExtension}>
                  <button
                    type="button"
                    data-testid="split-jump-c1"
                    onClick={() => ctrl.popoverProps.onOpenChannel?.(unreadServer, unreadServer.channels[0]!, true)}
                  >
                    Jump c1
                  </button>
                </div>
              ) : null}
            </UserBarPopover>
          </div>
        )
      }

      render(
        <QueryClientProvider client={owner.client}>
          <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
            <CommunityDbProvider registry={owner.registry}>
              <SplitHarness />
            </CommunityDbProvider>
          </CommunityRuntimeProvider>
        </QueryClientProvider>,
      )

      // 1) Normal jump: Frame 1 unmounts Popover + backdrop synchronously BEFORE pushImmediate fires on Frame 2
      fireEvent.click(screen.getByTestId("open-inbox-split"))
      await waitFor(() => expect(document.querySelector('[data-slot="inbox-backdrop"]')).not.toBeNull())

      fireEvent.click(screen.getByTestId("split-jump-c1"))
      // Frame 1 committed: Popover + blur backdrop are GONE immediately, channel switch NOT yet pushed
      expect(document.querySelector('[data-slot="inbox-backdrop"]')).toBeNull()
      expect(pushImmediate).not.toHaveBeenCalled()
      expect(rafCallbacks.length).toBeGreaterThanOrEqual(1)

      // Advance Frame 1 rAF -> Frame 2 post-paint macrotask
      await act(async () => {
        const pending = rafCallbacks.splice(0)
        for (const cb of pending) cb(performance.now())
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      expect(pushImmediate).toHaveBeenCalledTimes(1)
      expect(pushedEvents).toEqual([{ href: "/c/channels/s1/c1", backdropPresent: false }])
      expect(screen.getByTestId("split-route").textContent).toBe("/c/channels/s1/c1")
      // Post-commit projection activation is scheduled after Frame 2 paint (not synchronous with pushImmediate)
      expect(rafCallbacks.length).toBeGreaterThanOrEqual(1)
      await act(async () => {
        const pending = rafCallbacks.splice(0)
        for (const cb of pending) cb(performance.now())
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      // 2) Reopening Inbox before Frame 2 cancels the stale scheduled jump
      fireEvent.click(screen.getByTestId("open-inbox-split"))
      await waitFor(() => expect(document.querySelector('[data-slot="inbox-backdrop"]')).not.toBeNull())
      fireEvent.click(screen.getByTestId("split-jump-c1"))
      expect(document.querySelector('[data-slot="inbox-backdrop"]')).toBeNull()
      // User immediately re-opens Inbox before Frame 2 fires
      fireEvent.click(screen.getByTestId("open-inbox-split"))
      await act(async () => {
        const pending = rafCallbacks.splice(0)
        for (const cb of pending) cb(performance.now())
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
      expect(pushImmediate).toHaveBeenCalledTimes(1)

      // 3) P2-2: Unrelated channelAccessScopes churn between Frame 1 and Frame 2 must NOT drop the Inbox jump
      fireEvent.click(screen.getByTestId("open-inbox-split"))
      await waitFor(() => expect(document.querySelector('[data-slot="inbox-backdrop"]')).not.toBeNull())
      fireEvent.click(screen.getByTestId("split-jump-c1"))
      expect(document.querySelector('[data-slot="inbox-backdrop"]')).toBeNull()
      // Mutate an unrelated channel's access scope before Frame 2 runs
      owner.runtime.ws.actions.rememberChannelAccess("s_other", "ch_unrelated")
      await act(async () => {
        const pending = rafCallbacks.splice(0)
        for (const cb of pending) cb(performance.now())
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
      expect(pushImmediate).toHaveBeenCalledTimes(2)
    } finally {
      window.requestAnimationFrame = origRaf
      window.cancelAnimationFrame = origCancelRaf
    }
  })

  it("rolls back uncommitted deferred projection on fast A -> B -> A rollback, snapshotToken invalidation, and queryClient swap between Frame 2 and Frame 3", async () => {
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, conversationEntryFixture())

    const rafCallbacks: FrameRequestCallback[] = []
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    }) as typeof window.requestAnimationFrame
    window.cancelAnimationFrame = vi.fn()

    const flushFrame = async () => {
      await act(async () => {
        const pending = rafCallbacks.splice(0)
        for (const cb of pending) cb(performance.now())
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
    }

    try {
      const afterPush = vi.fn()
      const onCancel = vi.fn()
      const onCommit = vi.fn()
      let setRouteExtern!: (next: string) => void
      let setClientExtern!: (next: QueryClient) => void
      let collapseRef!: ReturnType<typeof useInboxAutoCollapse>
      let jumpRef!: ReturnType<typeof useDeferredPostPaintJump>

      function RollbackHarness() {
        const [route, setRoute] = useState("/c/channels/s1/c0")
        const [client, setClient] = useState<QueryClient>(owner.client)
        setRouteExtern = setRoute
        setClientExtern = setClient
        const collapse = useInboxAutoCollapse({
          queryClient: client,
          publishedHref: route,
          navigationPending: false,
          pendingHref: null,
        })
        const jump = useDeferredPostPaintJump({
          queryClient: client,
          publishedHref: route,
          navigationPending: false,
          pendingHref: null,
        })
        collapseRef = collapse
        jumpRef = jump
        return <div data-testid="rollback-route">{route}</div>
      }

      const view = render(
        <QueryClientProvider client={owner.client}>
          <CommunityRuntimeProvider value={{ runtime: owner.runtime }}>
            <CommunityDbProvider registry={owner.registry}>
              <RollbackHarness />
            </CommunityDbProvider>
          </CommunityRuntimeProvider>
        </QueryClientProvider>,
      )

      // 1) Fast A -> B -> A rollback between Frame 2 and Frame 3:
      // Frame 1 begins projection on A -> B; Frame 2 pushes B and schedules Frame 3.
      let epoch = -1
      act(() => {
        collapseRef.onOpenChange(true)
        epoch = collapseRef.beginProjection({ kind: "channel-direct", identity: "channel-direct:s1:c1", fingerprint: "fp-c1", confirmationChannelId: "c1", serverId: "s1", channelId: "c1" }, "/c/channels/s1/c1")
        jumpRef.schedule(
          { epoch },
          (_meta, rollback) => {
            if (rollback && collapseRef.isLatestProjection(epoch)) collapseRef.rollbackProjection(epoch, false)
          },
          (_meta, originHref) => {
            setRouteExtern("/c/channels/s1/c1")
            jumpRef.scheduleAfterPaint({
              expectedHref: "/c/channels/s1/c1",
              originHref,
              onCancel: (rollback) => {
                onCancel(rollback)
                if (rollback && collapseRef.isLatestProjection(epoch)) collapseRef.rollbackProjection(epoch, false)
              },
              onCommit: () => {
                onCommit()
                if (collapseRef.isLatestProjection(epoch) && collapseRef.markProjectionSubmitted(epoch)) {
                  afterPush()
                }
              },
            })
          },
        )
      })
      // Advance Frame 1 -> Frame 2 (route moves to B, Frame 3 queued)
      await flushFrame()
      expect(screen.getByTestId("rollback-route").textContent).toBe("/c/channels/s1/c1")
      expect(collapseRef.isLatestProjection(epoch)).toBe(true)
      expect(afterPush).not.toHaveBeenCalled()

      // Before Frame 3 fires, user navigates rapidly back to A (/c/channels/s1/c0)
      act(() => setRouteExtern("/c/channels/s1/c0"))
      // Lease must be rolled back immediately (not stuck in submitting) and Frame 3 must NOT fire afterPush!
      expect(onCancel).toHaveBeenCalledWith(true)
      expect(collapseRef.isLatestProjection(epoch)).toBe(false)
      await flushFrame()
      expect(onCommit).not.toHaveBeenCalled()
      expect(afterPush).not.toHaveBeenCalled()

      // 2) queryClient swap between Frame 2 and Frame 3 aborts cleanly and rolls back
      onCancel.mockClear()
      onCommit.mockClear()
      let epoch2 = -1
      act(() => {
        collapseRef.onOpenChange(true)
        epoch2 = collapseRef.beginProjection({ kind: "channel-direct", identity: "channel-direct:s1:c1", fingerprint: "fp-c1", confirmationChannelId: "c1", serverId: "s1", channelId: "c1" }, "/c/channels/s1/c1")
        jumpRef.scheduleAfterPaint({
          expectedHref: "/c/channels/s1/c1",
          originHref: "/c/channels/s1/c0",
          onCancel: (rollback) => {
            onCancel(rollback)
            if (rollback && collapseRef.isLatestProjection(epoch2)) collapseRef.rollbackProjection(epoch2, false)
          },
          onCommit: () => { onCommit(); afterPush() },
        })
      })
      const nextClient = new QueryClient()
      act(() => setClientExtern(nextClient))
      expect(onCancel).toHaveBeenCalledWith(true)
      await flushFrame()
      expect(onCommit).not.toHaveBeenCalled()
      expect(afterPush).not.toHaveBeenCalled()

      // 3) snapshotToken invalidation (account owner reset) between Frame 2 and Frame 3 aborts cleanly
      onCancel.mockClear()
      onCommit.mockClear()
      act(() => setClientExtern(owner.client))
      act(() => {
        setRouteExtern("/c/channels/s1/c1")
      })
      let epoch3 = -1
      act(() => {
        epoch3 = collapseRef.beginProjection({ kind: "channel-direct", identity: "channel-direct:s1:c1", fingerprint: "fp-c1", confirmationChannelId: "c1", serverId: "s1", channelId: "c1" }, "/c/channels/s1/c1")
        jumpRef.scheduleAfterPaint({
          expectedHref: "/c/channels/s1/c1",
          originHref: "/c/channels/s1/c0",
          onCancel: (rollback) => {
            onCancel(rollback)
            if (rollback && collapseRef.isLatestProjection(epoch3)) collapseRef.rollbackProjection(epoch3, false)
          },
          onCommit: () => { onCommit(); afterPush() },
        })
      })
      // Invalidate live snapshot owner before Frame 3 runs
      await act(async () => { await owner.registry.cleanup() })
      await flushFrame()
      expect(onCancel).toHaveBeenCalledWith(true)
      expect(collapseRef.isLatestProjection(epoch3)).toBe(false)
      expect(onCommit).not.toHaveBeenCalled()
      expect(afterPush).not.toHaveBeenCalled()

      view.unmount()
    } finally {
      window.requestAnimationFrame = origRaf
      window.cancelAnimationFrame = origCancelRaf
    }
  })
})
