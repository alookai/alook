import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { attentionSnapshotScenarioFixture, dmListRowFixture, messageResourceFixture, singleMessageReadFixture } from "@/test/community-resource-fixtures"
import "fake-indexeddb/auto"
import { createElement } from "react"
import { type QueryClient, useQueryClient, useIsRestoring } from "@tanstack/react-query"
import { act, waitFor, renderHook, render as rtlRender } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryProvider } from "@/app/c/query-provider"
import { communityKeys } from "@/lib/query-keys"
import { captureCommunityLiveSnapshotToken, ingestDms, publishAccountAttentionSnapshot, publishCommunityFriendships, getCanonicalCommunityChannels, retireCommunityChannelReading } from "@/lib/community-db/sync"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { channelMetadataOptions, isChannelMetadataTokenCurrent } from "@/lib/community/channels/channel-metadata"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { finishAnalyticsTimer, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import type { Mention, UnreadDm, UnreadServer } from "@/lib/community/models/inbox"
import { useShellInboxController } from "./use-shell-inbox-controller"

const order: string[] = []
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "viewer" } }, isPending: false, error: null }),
  currentSessionViewer: () => "viewer",
}))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }))
vi.mock("@tanstack/react-query-devtools", () => ({ ReactQueryDevtools: () => null }))
const mocks = vi.hoisted(() => ({
  markedEnabled: [] as boolean[],
  refetchAttention: vi.fn(),
  refetchMarked: vi.fn(),
  markedError: false,
  markAll: vi.fn(),
  deleteMention: vi.fn(),
  markChannel: vi.fn().mockResolvedValue(undefined),
  replyChannel: vi.fn().mockResolvedValue({ id: "m_r1", seq: 10 }),
  submitTodo: vi.fn().mockResolvedValue({ replyToId: "q1" }),
  dismissTodo: vi.fn(),
  toggleReaction: vi.fn(),
  addReaction: vi.fn(),
  unmark: vi.fn(),
  accept: vi.fn(),
  reject: vi.fn(),
  verifyDm: vi.fn(),
  armOpener: vi.fn(),
  clearOpener: vi.fn(),
  terminateOpener: vi.fn(),
  cancelProof: vi.fn(),
  warmup: vi.fn(),
  begin: vi.fn(),
  submitted: vi.fn(),
  rollback: vi.fn(),
  close: vi.fn(),
  onOpenChange: vi.fn(),
  latestEpoch: 0,
  needsInputWorkThreadCount: 0,
  inboxOpen: true,
}))

const unreadDm: UnreadDm = {
  channelId: "dm1",
  otherUserId: "u2",
  otherUserName: "Peer",
  otherUserDiscriminator: "2222",
  otherUserAvatar: "P",
  lastMessageAt: "2026-08-24T00:00:00.000Z",
}

const server: UnreadServer = {
  serverId: "s1",
  serverName: "Server",
  channels: [{
    channelId: "c1",
    channelName: "Channel",
    lastMessageAt: "2026-08-24T00:00:00.000Z",
    mentionCount: 0,
    hasDirectUnread: true,
    children: [{
      channelId: "child",
      channelName: "Child",
      lastMessageAt: "2026-08-24T00:00:00.000Z",
      mentionCount: 0,
      parentChannelId: "c1",
      openerMessageId: "opener-7",
      openerSeq: 7,
      openerUnread: true,
    }],
  }],
}

const mention: Mention = {
  id: "m1",
  server: "Server",
  serverId: "s1",
  channel: "Channel",
  channelId: "c1",
  m: { id: "msg1", seq: 4 } as Mention["m"],
}

vi.mock("@/hooks/community/use-inbox", () => ({
  useInboxAttention: () => ({
    friendRequests: [{
      id: "fr_1",
      userId: "requester",
      name: "Ada",
      avatar: "A",
      avatarVersion: 1,
      createdAt: "2026-09-12T01:00:00Z",
    }],
    servers: [server],
    dms: [unreadDm],
    mentions: [mention],
    todos: [],
    isLoading: false,
    isInitialError: false,
    hasUnread: true,
    hasMention: true,
    hasTodo: false,
    hasOutstandingFriendRequest: true,
    exactAttentionCount: 4,
    needsInputWorkThreadCount: mocks.needsInputWorkThreadCount,
    refetch: mocks.refetchAttention,
  }),
  useInboxMarked: (enabled: boolean) => {
    mocks.markedEnabled.push(enabled)
    return { marked: [], isDisplayReady: !mocks.markedError, isInitialError: mocks.markedError, refetch: mocks.refetchMarked }
  },
}))
vi.mock("@/hooks/community/use-inbox-auto-collapse", () => ({
  useInboxAutoCollapse: () => ({
    open: mocks.inboxOpen,
    onOpenChange: (...args: unknown[]) => mocks.onOpenChange(...args),
    beginProjection: (...args: unknown[]) => mocks.begin(...args),
    markProjectionSubmitted: (...args: unknown[]) => mocks.submitted(...args),
    rollbackProjection: (...args: unknown[]) => mocks.rollback(...args),
    closeWithoutProjection: (...args: unknown[]) => mocks.close(...args),
    isProjected: () => false,
    isLatestProjection: (epoch: number) => epoch === mocks.latestEpoch,
  }),
}))
vi.mock("@/hooks/community/mutations", async () => {
  const { useMutation } = await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query")
  function useRequest(action: "accept" | "reject") {
    const command = useMutation({ mutationKey: ["community", "friend-request", action], gcTime: Infinity, mutationFn: (input: { friendshipId: string }) => mocks[action](input) })
    return command
  }
  return {
  useMarkAllInboxRead: () => ({ mutate: mocks.markAll }),
  useDeleteMention: () => ({ mutate: mocks.deleteMention }),
  useReplyInboxChannel: () => ({ mutateAsync: mocks.replyChannel }),
  useSubmitInboxDecisionCard: () => ({ mutateAsync: mocks.submitTodo }),
  useDismissInboxTodo: () => ({ mutate: mocks.dismissTodo }),
  useToggleReactionApi: () => mocks.toggleReaction,
  useAddReactionApi: () => mocks.addReaction,
  useUnmarkMessage: () => ({ mutate: mocks.unmark }),
  useAcceptFriendRequest: () => useRequest("accept"),
  useRejectFriendRequest: () => useRequest("reject"),
  }
})
vi.mock("@/hooks/community/use-inbox-channel-messages", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/use-inbox-channel-messages")>(),
  useMarkInboxChannelRead: () => ({ mutateAsync: mocks.markChannel }),
}))
vi.mock("@/hooks/community/channel-route-verification", () => ({
  startChannelRouteVerification: (...args: unknown[]) => mocks.verifyDm(...args),
}))
vi.mock("@/lib/community/navigation/conversation-navigation-warmup", () => ({
  startConversationNavigationWarmup: (...args: unknown[]) => mocks.warmup(...args),
}))
vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({
  armThreadOpenerReadHandoff: (...args: unknown[]) => mocks.armOpener(...args),
  clearThreadOpenerReadHandoff: (...args: unknown[]) => mocks.clearOpener(...args),
}))
vi.mock("@/hooks/community/inbox-read-reservation", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/hooks/community/inbox-read-reservation")>()
  return {
    ...original,
    terminateThreadOpenerReservationHandoff: (...args: unknown[]) => mocks.terminateOpener(...args),
  }
})

type Result = ReturnType<typeof useShellInboxController>

function Capture({ options, onResult }: {
  options: Omit<Parameters<typeof useShellInboxController>[0], "queryClient">
  onResult: (result: Result, client: QueryClient, restoring: boolean) => void
}) {
  const queryClient = useQueryClient()
  const restoring = useIsRestoring()
  onResult(useShellInboxController({ ...options, queryClient }), queryClient, restoring)
  return null
}

async function renderController(
  _initialDmCache: undefined = undefined,
  push?: (href: string) => void,
  options?: { seedEmptyDms?: boolean; publishedHref?: string },
) {
  const pushed: string[] = []
  const router = {
    push: (href: string) => {
      order.push("push")
      pushed.push(href)
      push?.(href)
    },
    replace: vi.fn(),
    prefetch: vi.fn(),
  }
  let queryClient!: QueryClient
  let restoring = true
  const cancelPendingNavigation = vi.fn(() => { order.push("cancel") })
  let current!: Result
  let view!: ReturnType<typeof rtlRender>
  await act(async () => {
    view = rtlRender(createElement(
      QueryProvider,
      { userId: "viewer" },
      createElement(Capture, {
        options: {
          router,
          cancelPendingNavigation,
          publishedHref: options?.publishedHref ?? "/c/channels/s1",
          navigationPending: false,
          pendingHref: null,
          viewerId: "viewer",
          accessEpoch: 0,
        },
        onResult: (result, client, pending) => { current = result; queryClient = client; restoring = pending },
      }),
    ))
  })
  await waitFor(() => expect(restoring).toBe(false))
  if (options?.seedEmptyDms !== false) {
    act(() => { queryClient.setQueryData(communityKeys.dms(), { ids: [] }) })
  }
  return {
    get current() { return current },
    order,
    pushed,
    queryClient,
    unmount: () => view.unmount(),
  }
}

afterEach(() => { vi.unstubAllGlobals() })

describe("useShellInboxController", () => {
  beforeEach(() => {
    order.length = 0
    mocks.markedEnabled.length = 0
    mocks.markedError = false
    mocks.needsInputWorkThreadCount = 0
    mocks.refetchMarked.mockReset()
    for (const mock of [
      mocks.markAll,
      mocks.refetchAttention,
      mocks.deleteMention,
      mocks.unmark,
      mocks.accept,
      mocks.reject,
      mocks.verifyDm,
      mocks.armOpener,
      mocks.clearOpener,
      mocks.terminateOpener,
      mocks.cancelProof,
      mocks.warmup,
      mocks.begin,
      mocks.submitted,
      mocks.rollback,
      mocks.close,
      mocks.onOpenChange,
    ]) mock.mockReset()
    mocks.latestEpoch = 0
    mocks.begin.mockImplementation(() => {
      order.push("project")
      mocks.latestEpoch += 1
      return mocks.latestEpoch
    })
    mocks.submitted.mockImplementation((epoch: number) => {
      order.push("submitted")
      return epoch === mocks.latestEpoch
    })
    mocks.rollback.mockImplementation(() => { order.push("rollback"); return true })
    mocks.close.mockImplementation(() => { order.push("close"); return true })
    mocks.onOpenChange.mockImplementation(() => { order.push("reopen") })
    mocks.clearOpener.mockImplementation(() => { order.push("clear") })
    mocks.armOpener.mockImplementation(() => {
      order.push("arm")
      return "/c/channels/s1/child?inboxThreadOpener=nonce-1"
    })
    mocks.verifyDm.mockImplementation(() => {
      order.push("verify")
      return Promise.resolve("present")
    })
    mocks.warmup.mockReturnValue(99)
    mocks.accept.mockResolvedValue(undefined)
    mocks.reject.mockResolvedValue(undefined)
  })

  it("wires only the Marked failure and Retry to its own query", async () => {
    mocks.markedError = true
    const controller = await renderController()
    expect(controller.current.popoverProps.markedError).toBe(true)
    expect(controller.current.popoverProps.markedLoading).toBe(false)
    controller.current.popoverProps.onRetryMarked?.()
    expect(mocks.refetchMarked).toHaveBeenCalledOnce()
    expect(mocks.refetchAttention).not.toHaveBeenCalled()
  })

  it("includes friend requests in the global dot while keeping navigation and actions read-neutral", async () => {
    const hook = await renderController()
    expect(hook.current.hasUnread).toBe(true)
    expect(hook.current.unreadCount).toBe(4)
    expect(hook.current.popoverProps.hasProjectedUnreads).toBe(true)
    expect(hook.current.popoverProps.friendRequests).toHaveLength(1)

    hook.current.popoverProps.onOpenFriendRequests?.()
    expect(hook.pushed).toEqual(["/c/me/friends?tab=new"])
    expect(mocks.begin).not.toHaveBeenCalled()

    const item = hook.current.popoverProps.friendRequests?.[0]
    expect(item).toBeDefined()
    await act(async () => hook.current.popoverProps.onAcceptFriendRequest?.(item!))
    expect(mocks.accept).toHaveBeenCalledWith({ friendshipId: "fr_1" })
    expect(mocks.reject).not.toHaveBeenCalled()
  })

  it("routes a rejected request through its keyed retry", async () => {
    mocks.reject
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(undefined)
    const hook = await renderController()
    const item = hook.current.popoverProps.friendRequests?.[0]
    expect(item).toBeDefined()

    await act(async () => hook.current.popoverProps.onRejectFriendRequest?.(item!))
    await waitFor(() => expect(hook.current.popoverProps.friendRequests?.[0]).toMatchObject({ action: "reject", status: "error" }))
    const failed = hook.current.popoverProps.friendRequests?.[0]
    expect(failed).toMatchObject({ action: "reject", status: "error" })
    await act(async () => hook.current.popoverProps.onRetryFriendRequest?.(failed!))

    expect(mocks.reject).toHaveBeenCalledTimes(2)
    expect(mocks.reject).toHaveBeenNthCalledWith(1, { friendshipId: "fr_1" })
    expect(mocks.reject).toHaveBeenNthCalledWith(2, { friendshipId: "fr_1" })
  })

  it("reopens Inbox when friend-request navigation throws", async () => {
    const hook = await renderController(undefined, () => { throw new Error("push failed") })
    order.length = 0

    expect(() => hook.current.popoverProps.onOpenFriendRequests?.()).toThrow("push failed")
    expect(order).toEqual(["close", "cancel", "push", "cancel", "reopen"])
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true)
  })

  it("keeps Marked lazy and latches it after first selection", async () => {
    const hook = await renderController()
    expect(mocks.markedEnabled.at(-1)).toBe(false)
    await act(async () => hook.current.popoverProps.onMarkedTabSelected?.())
    expect(mocks.markedEnabled.at(-1)).toBe(true)
  })

  it("retries the owned attention query from the popover", async () => {
    const hook = await renderController()

    hook.current.popoverProps.onRetryAttention?.()

    expect(mocks.refetchAttention).toHaveBeenCalledTimes(1)
  })

  it("retains controlled tab and per-tab scroll offsets without data work", async () => {
    const hook = await renderController()
    expect(hook.current.popoverProps.activeTab).toBe("unreads")

    await act(async () => {
      hook.current.popoverProps.onScrollOffsetChange?.("unreads", 42)
      hook.current.popoverProps.onActiveTabChange?.("marked")
    })

    expect(hook.current.popoverProps.activeTab).toBe("marked")
    expect(hook.current.popoverProps.getScrollOffset?.("unreads")).toBe(42)
    expect(hook.current.popoverProps.getScrollOffset?.("marked")).toBe(0)
    expect(mocks.markedEnabled.at(-1)).toBe(true)
    expect(mocks.markAll).not.toHaveBeenCalled()
    expect(mocks.begin).not.toHaveBeenCalled()

    // Closing keeps the current tab during exit animation; reopening always resets to Unreads.
    await act(async () => {
      hook.current.onOpenChange(false)
    })
    expect(hook.current.popoverProps.activeTab).toBe("marked")
    await act(async () => {
      hook.current.onOpenChange(true)
    })
    expect(hook.current.popoverProps.activeTab).toBe("unreads")
    expect(hook.current.popoverProps.getScrollOffset?.("unreads")).toBe(42)
  })

  it("closes/projects before cancel and pushes a direct channel without data work", async () => {
    const hook = await renderController()
    order.length = 0
    await act(async () => hook.current.popoverProps.onOpenChannel?.(
      server,
      server.channels[0]!,
      true,
    ))
    expect(order).toEqual(["project", "cancel", "clear", "push", "submitted"])
    expect(hook.pushed).toEqual(["/c/channels/s1/c1"])
  })

  it("opens a structural-only parent without projecting any unread", async () => {
    const hook = await renderController()
    order.length = 0
    await act(async () => hook.current.popoverProps.onOpenChannel?.(
      server,
      server.channels[0]!,
      false,
    ))
    expect(order).toEqual(["close", "cancel", "clear", "push"])
    expect(hook.pushed).toEqual(["/c/channels/s1/c1"])
    expect(mocks.begin).not.toHaveBeenCalled()
  })

  it("reopens a structural-only parent surface when navigation throws", async () => {
    const error = new Error("push failed")
    const hook = await renderController(undefined, () => { throw error })
    order.length = 0
    await expect(act(async () => hook.current.popoverProps.onOpenChannel?.(
      server,
      server.channels[0]!,
      false,
    ))).rejects.toThrow("push failed")
    expect(order).toEqual(["close", "cancel", "clear", "push", "cancel", "reopen"])
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true)
    expect(mocks.begin).not.toHaveBeenCalled()
  })


  it("uses the complete Attention DM resource and starts the common entry at push", async () => {
    const hook = await renderController()
    order.length = 0
    await act(async () => { await publishAccountAttentionSnapshot(hook.queryClient, {
      snapshot: attentionSnapshotScenarioFixture({ scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], messages: [],
        dms: [{ id: "dm1", userId: "u2", name: "Peer", discriminator: "2222", avatar: "P", avatarVersion: 0, lastMessageAt: unreadDm.lastMessageAt, lastUnreadSeq: 1 }],
        profiles: [{ userId: "u2", name: "Peer", discriminator: "2222", avatar: "P", avatarVersion: 0 }] } }),
      proof: { token: captureCommunityLiveSnapshotToken(hook.queryClient) },
    }) })
    order.length = 0
    await act(async () => hook.current.popoverProps.onOpenDm?.(unreadDm))
    expect(order).toEqual([
      "project",
      "cancel",
      "clear",
      "push",
      "submitted",
    ])
    expect(getCanonicalCommunityChannels(hook.queryClient)).toContainEqual(expect.objectContaining({ id: "dm1", type: "dm" }))
    expect(hook.queryClient.getQueryData(communityKeys.dms())).toEqual({ ids: [] })
    expect(hook.pushed).toEqual(["/c/me/dm1"])
  })

  it("arms an exact unread opener after stale setup is cleared and before push", async () => {
    const hook = await renderController()
    order.length = 0
    await act(async () => hook.current.popoverProps.onOpenThread?.(
      server,
      server.channels[0]!,
      server.channels[0]!.children[0]!,
    ))
    expect(order).toEqual(["project", "cancel", "clear", "arm", "push", "submitted"])
    expect(hook.pushed).toEqual(["/c/channels/s1/child?inboxThreadOpener=nonce-1"])
  })

  it("closes Marked without creating a projection", async () => {
    const hook = await renderController()
    order.length = 0
    await act(async () => hook.current.popoverProps.onOpenMarked?.({
      id: "mk1",
      serverId: "s1",
      channelId: "c1",
      m: { id: "message-7", seq: 7 },
    } as never))
    expect(order).toEqual(["close", "cancel", "clear", "push"])
    expect(hook.pushed).toEqual(["/c/channels/s1/c1?seq=7"])
    expect(mocks.warmup).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      href: "/c/channels/s1/c1?seq=7",
      anchorSeq: 7,
    }))
    expect(mocks.begin).not.toHaveBeenCalled()
  })

  it("keeps the exact seq target for a DM Marked row", async () => {
    const hook = await renderController()
    await act(async () => hook.current.popoverProps.onOpenMarked?.({
      id: "mk-dm",
      serverId: null,
      channelId: "dm1",
      m: { id: "dm-message", seq: 9 },
    } as never))
    expect(hook.pushed).toEqual(["/c/me/dm1?seq=9"])
  })

  it("reopens Inbox when navigation throws", async () => {
    const error = new Error("push failed")
    const hook = await renderController(undefined, () => { throw error })
    await expect(act(async () => hook.current.popoverProps.onOpenMarked?.({
      id: "mk1",
      serverId: "s1",
      channelId: "c1",
      m: { id: "message-7", seq: 7 },
    } as never))).rejects.toThrow("push failed")
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true)
  })

  it("rolls back and reopens the latest projection when push throws", async () => {
    const error = new Error("push failed")
    const hook = await renderController(undefined, () => { throw error })
    order.length = 0
    await expect(act(async () => hook.current.popoverProps.onOpenChannel?.(
      server,
      server.channels[0]!,
      true,
    ))).rejects.toThrow("push failed")
    expect(order).toEqual([
      "project",
      "cancel",
      "clear",
      "push",
      "cancel",
      "rollback",
    ])
    expect(mocks.rollback).toHaveBeenCalledWith(1, true)
  })

  it("terminates only the exact thread handoff and never verifies a failed DM push", async () => {
    const error = new Error("push failed")
    const hook = await renderController(undefined, () => { throw error })
    await expect(act(async () => hook.current.popoverProps.onOpenThread?.(
      server,
      server.channels[0]!,
      server.channels[0]!.children[0]!,
    ))).rejects.toThrow("push failed")
    expect(mocks.terminateOpener).toHaveBeenCalledWith(expect.anything(), "nonce-1")

    order.length = 0
    await expect(act(async () => hook.current.popoverProps.onOpenDm?.(unreadDm)))
      .rejects.toThrow("push failed")
    expect(mocks.verifyDm).not.toHaveBeenCalled()
  })

  it("lets re-entrant B keep ownership when stale A throws afterward", async () => {
    const serverB: UnreadServer = {
      ...server,
      channels: [{
        ...server.channels[0]!,
        channelId: "c2",
        channelName: "Channel B",
        children: [],
      }],
    }
    const holder: { hook?: Awaited<ReturnType<typeof renderController>> } = {}
    const hook = await renderController(undefined, (href) => {
      if (href !== "/c/channels/s1/c1") return
      holder.hook!.current.popoverProps.onOpenChannel?.(
        serverB,
        serverB.channels[0]!,
        true,
      )
      throw new Error("stale A failed")
    })
    holder.hook = hook
    order.length = 0

    await expect(act(async () => hook.current.popoverProps.onOpenChannel?.(
      server,
      server.channels[0]!,
      true,
    ))).rejects.toThrow("stale A failed")

    expect(hook.pushed).toEqual([
      "/c/channels/s1/c1",
      "/c/channels/s1/c2",
    ])
    expect(mocks.latestEpoch).toBe(2)
    expect(mocks.rollback).not.toHaveBeenCalled()
    expect(order.filter((item) => item === "cancel")).toHaveLength(2)
  })

  it("wires global read, exact channel read and unmark without navigation", async () => {
    const hook = await renderController()
    await act(async () => hook.current.popoverProps.onMarkAllRead?.())
    await act(async () => hook.current.popoverProps.onMarkChannelRead?.("child", 7))
    await act(async () => hook.current.popoverProps.onUnmark?.("msg1"))
    expect(mocks.markAll).toHaveBeenCalledWith()
    expect(mocks.markChannel).toHaveBeenCalledWith({ channelId: "child", throughSeq: 7 })
    expect(hook.pushed).toEqual([])
    expect(mocks.unmark).toHaveBeenCalledWith({ messageId: "msg1" })
  })

  it("opens server and DM Todo items with canonical seq URLs and reopens on navigation error", async () => {
    const hook = await renderController()
    order.length = 0

    await act(async () => hook.current.popoverProps.onOpenTodo?.({
      id: "question:q_srv",
      messageId: "q_srv",
      serverId: "s1",
      server: "Server",
      channelId: "c1",
      channel: "Channel",
      parentChannelId: null,
      createdAt: "2026-09-27T00:00:00.000Z",
      m: { id: "q_srv", seq: 12 },
    } as never))
    expect(order).toEqual(["close", "cancel", "clear", "push"])
    expect(hook.pushed).toEqual(["/c/channels/s1/c1?seq=12"])
    expect(mocks.warmup).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      href: "/c/channels/s1/c1?seq=12",
      serverId: "s1",
      channelId: "c1",
      scopeKind: "channel",
      anchorSeq: 12,
    }))

    await act(async () => hook.current.popoverProps.onOpenTodo?.({
      id: "question:q_noseq",
      messageId: "q_noseq",
      serverId: "s1",
      server: "Server",
      channelId: "c1",
      channel: "Channel",
      parentChannelId: null,
      createdAt: "2026-09-27T00:00:00.000Z",
      m: { id: "q_noseq" },
    } as never))
    expect(hook.pushed.at(-1)).toBe("/c/channels/s1/c1")

    await act(async () => hook.current.popoverProps.onOpenTodo?.({
      id: "question:q_dm",
      messageId: "q_dm",
      serverId: null,
      server: "Peer",
      channelId: "dm1",
      channel: "Peer",
      parentChannelId: null,
      createdAt: "2026-09-27T00:00:00.000Z",
      m: { id: "q_dm", seq: 9 },
    } as never))
    expect(hook.pushed.at(-1)).toBe("/c/me/dm1?seq=9")
    expect(mocks.warmup).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      href: "/c/me/dm1?seq=9",
      channelId: "dm1",
      scopeKind: "dm",
      expectedSurfaceKind: "dm",
    }))

    await act(async () => hook.current.popoverProps.onOpenTodo?.({
      id: "question:q_dm_noseq",
      messageId: "q_dm_noseq",
      serverId: null,
      server: "Peer",
      channelId: "dm1",
      channel: "Peer",
      parentChannelId: null,
      createdAt: "2026-09-27T00:00:00.000Z",
      m: { id: "q_dm_noseq" },
    } as never))
    expect(hook.pushed.at(-1)).toBe("/c/me/dm1")

    const errorHook = await renderController(undefined, () => { throw new Error("todo push failed") })
    await expect(act(async () => errorHook.current.popoverProps.onOpenTodo?.({
      id: "question:q_err",
      messageId: "q_err",
      serverId: "s1",
      server: "Server",
      channelId: "c1",
      channel: "Channel",
      parentChannelId: null,
      createdAt: "2026-09-27T00:00:00.000Z",
      m: { id: "q_err", seq: 3 },
    } as never))).rejects.toThrow("todo push failed")
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true)
  })

  it("wires submitTodo and dismissTodo without navigation", async () => {
    const hook = await renderController()
    const todo = {
      id: "question:q1",
      messageId: "q1",
      serverId: "s1",
      server: "Server",
      channelId: "c1",
      channel: "Channel",
      parentChannelId: null,
      createdAt: "2026-09-27T00:00:00.000Z",
      m: { id: "q1", seq: 4 },
    } as never

    let result: unknown
    await act(async () => {
      result = await hook.current.popoverProps.onSubmitTodo?.(todo, "Yes", "nonce-1")
    })
    expect(result).toEqual({ replyToId: "q1" })
    expect(mocks.submitTodo).toHaveBeenCalledWith({
      channelId: "c1",
      messageId: "q1",
      content: "Yes",
      nonce: "nonce-1",
    })

    await act(async () => {
      hook.current.popoverProps.onDismissTodo?.(todo)
    })
    expect(mocks.dismissTodo).toHaveBeenCalledWith({ messageId: "q1" })

    await act(async () => {
      await hook.current.popoverProps.onReplyTodo?.(todo, "Hold off", "nonce-reply-todo")
    })
    expect(mocks.submitTodo).toHaveBeenCalledWith({
      channelId: "c1",
      messageId: "q1",
      content: "Hold off",
      nonce: "nonce-reply-todo",
      toastMessage: "Reply sent",
    })

    await act(async () => {
      await hook.current.popoverProps.onSubmitDecisionCard?.("c1", "q1", "Ship: Yes", "nonce-unread-dc")
    })
    expect(mocks.submitTodo).toHaveBeenCalledWith({
      channelId: "c1",
      messageId: "q1",
      content: "Ship: Yes",
      nonce: "nonce-unread-dc",
    })

    await act(async () => {
      await hook.current.popoverProps.onReplyChannel?.("c1", "On it", "nonce-reply-ch")
    })
    expect(mocks.replyChannel).toHaveBeenCalledWith({
      channelId: "c1",
      content: "On it",
      nonce: "nonce-reply-ch",
    })

    const file = new File(["hello"], "note.txt", { type: "text/plain" })
    await act(async () => {
      await hook.current.popoverProps.onReplyChannel?.("c1", "With file", "nonce-reply-file", {
        replyToId: "m1",
        mentionType: "user",
        attachments: [{ file }],
      })
    })
    expect(mocks.replyChannel).toHaveBeenCalledWith({
      channelId: "c1",
      content: "With file",
      nonce: "nonce-reply-file",
      replyToId: "m1",
      mentionType: "user",
      attachments: [{ file }],
    })

    await act(async () => {
      hook.current.popoverProps.onToggleReactionMessage?.("c1", false, "m1", "👍")
      hook.current.popoverProps.onReactMessage?.("dm1", true, "m2", "🎉")
    })
    expect(mocks.toggleReaction).toHaveBeenCalledWith({
      channelId: "c1",
      messageId: "m1",
      emoji: "👍",
      userId: "viewer",
    })
    expect(mocks.addReaction).toHaveBeenCalledWith({
      dmId: "dm1",
      messageId: "m2",
      emoji: "🎉",
      userId: "viewer",
    })
    expect(hook.pushed).toEqual([])
  })

  it("opens reply targets with canonical seq URLs when cached and resolves seq via API when uncached", async () => {
    const hook = await renderController()
    const registry = getCommunityDbRegistry(hook.queryClient)!
    await act(async () => {
      registry.collections.messages.utils.writeUpsert(messageResourceFixture({
        id: "orig-ch",
        channelId: "c1",
        seq: 42,
        content: "Original channel message",
      }))
      registry.collections.messages.utils.writeUpsert(messageResourceFixture({
        id: "orig-dm",
        channelId: "dm1",
        seq: 11,
        content: "Original dm message",
      }))
    })
    order.length = 0
    await act(async () => hook.current.popoverProps.onOpenReplyTarget?.({
      channelId: "c1",
      serverId: "s1",
      messageId: "orig-ch",
    }))
    expect(order).toEqual(["close", "cancel", "clear", "push"])
    expect(hook.pushed).toEqual(["/c/channels/s1/c1?seq=42"])
    expect(mocks.warmup).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      href: "/c/channels/s1/c1?seq=42",
      serverId: "s1",
      channelId: "c1",
      scopeKind: "channel",
      anchorSeq: 42,
    }))

    await act(async () => hook.current.popoverProps.onOpenReplyTarget?.({
      channelId: "dm1",
      serverId: null,
      messageId: "orig-dm",
    }))
    expect(hook.pushed).toEqual(["/c/channels/s1/c1?seq=42", "/c/me/dm1?seq=11"])

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify(singleMessageReadFixture(messageResourceFixture({
          id: "older-uncached",
          channelId: "c1",
          seq: 7,
          authorId: "author",
          authorName: "Author",
          authorAvatarVersion: 0,
        }))),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
        },
      ),
    )
    try {
      await act(async () => {
        hook.current.popoverProps.onOpenReplyTarget?.({
          channelId: "c1",
          serverId: "s1",
          messageId: "older-uncached",
        })
      })
      await waitFor(() => {
        expect(hook.pushed).toEqual([
          "/c/channels/s1/c1?seq=42",
          "/c/me/dm1?seq=11",
          "/c/channels/s1/c1?seq=7",
        ])
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("reopens Inbox when opening a cached reply target throws", async () => {
    const hook = await renderController(undefined, () => { throw new Error("reply jump failed") })
    const registry = getCommunityDbRegistry(hook.queryClient)!
    await act(async () => {
      registry.collections.messages.utils.writeUpsert(messageResourceFixture({
        id: "orig-ch",
        channelId: "c1",
        seq: 42,
        content: "Original channel message",
      }))
    })
    await expect(act(async () => hook.current.popoverProps.onOpenReplyTarget?.({
      channelId: "c1",
      serverId: "s1",
      messageId: "orig-ch",
    }))).rejects.toThrow("reply jump failed")
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true)
  })

  it("drops stale uncached reply-target resolutions when superseded, aborted, or unmounted", async () => {
    const hook = await renderController()
    let resolveFirst!: (value: Response) => void
    let rejectSecond!: (reason?: unknown) => void
    let abortedSignals = 0
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce((_input, init) => new Promise<Response>((resolve) => {
        init?.signal?.addEventListener("abort", () => { abortedSignals += 1 })
        resolveFirst = resolve
      }))
      .mockImplementationOnce((_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedSignals += 1
          reject(new DOMException("Aborted", "AbortError"))
        })
        rejectSecond = reject
      }))
    try {
      // 1) Start an uncached reply jump, then supersede it with openMarked before the fetch settles.
      await act(async () => {
        hook.current.popoverProps.onOpenReplyTarget?.({
          channelId: "c1",
          serverId: "s1",
          messageId: "in-flight-1",
        })
      })
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))
      await act(async () => {
        hook.current.popoverProps.onOpenMarked?.({
          id: "mk1",
          serverId: "s1",
          channelId: "c1",
          m: { id: "message-7", seq: 7 },
        } as never)
      })
      expect(hook.pushed).toEqual(["/c/channels/s1/c1?seq=7"])

      // Late resolution of the superseded fetch must not hijack navigation.
      await act(async () => {
        resolveFirst(new Response(
          JSON.stringify(singleMessageReadFixture(messageResourceFixture({
            id: "in-flight-1",
            channelId: "c1",
            seq: 3,
            authorId: "author",
            authorName: "Author",
            authorAvatarVersion: 0,
          }))),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
            },
          },
        ))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(hook.pushed).toEqual(["/c/channels/s1/c1?seq=7"])

      // 2) Start another uncached reply jump, then unmount while it is in-flight -> aborted & no fallback push.
      await act(async () => {
        hook.current.popoverProps.onOpenReplyTarget?.({
          channelId: "c1",
          serverId: "s1",
          messageId: "in-flight-2",
        })
      })
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
      hook.unmount()
      await act(async () => {
        rejectSecond(new Error("late failure after unmount"))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(abortedSignals).toBe(2)
      expect(hook.pushed).toEqual(["/c/channels/s1/c1?seq=7"])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("exposes cold-route Pinned tab loading, error, retry recovery, and clean empty states without false empty flashes", async () => {
    let resolveFirst!: (value: Response) => void
    let fetchCalls = 0
    let mode: "pending-then-fail" | "pinned" | "empty" = "pending-then-fail"
    const pinnedRow = dmListRowFixture({
      id: "dm-pinned-1",
      userId: "u-pinned",
      name: "Mika",
      discriminator: "0042",
      avatar: "M",
      status: "online",
      preview: "Pinned hello",
      pinnedAt: "2026-12-14T08:00:00.000Z",
    }, "viewer")
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input)
      if (!url.includes("/api/community/users/me/dms")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`))
      }
      fetchCalls += 1
      if (mode === "pending-then-fail") {
        return new Promise<Response>((resolve) => { resolveFirst = resolve })
      }
      if (mode === "pinned") {
        return Promise.resolve(new Response(
          JSON.stringify({ conversations: [pinnedRow] }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
            },
          },
        ))
      }
      return Promise.resolve(new Response(
        JSON.stringify({ conversations: [] }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
        },
      ))
    })

    try {
      const hook = await renderController(undefined, undefined, { seedEmptyDms: false })
      hook.queryClient.setQueryDefaults(communityKeys.dms(), { retry: false })
      expect(hook.current.popoverProps.pinnedLoading).toBe(true)
      expect(hook.current.popoverProps.pinnedError).toBe(false)
      expect(hook.current.popoverProps.pinnedDms).toEqual([])
      expect(fetchCalls).toBe(0)

      await act(async () => {
        hook.current.popoverProps.onActiveTabChange?.("pinned")
      })
      await waitFor(() => expect(fetchCalls).toBe(1))
      expect(hook.current.popoverProps.pinnedLoading).toBe(true)
      expect(hook.current.popoverProps.pinnedError).toBe(false)

      await act(async () => {
        resolveFirst(new Response(JSON.stringify({ error: "dms unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }))
      })
      await waitFor(() => expect(hook.current.popoverProps.pinnedError).toBe(true))
      expect(hook.current.popoverProps.pinnedLoading).toBe(false)
      expect(hook.current.popoverProps.pinnedDms).toEqual([])

      mode = "pinned"
      await act(async () => {
        hook.current.popoverProps.onRetryPinned?.()
      })
      await waitFor(() => expect(hook.current.popoverProps.pinnedDms).toHaveLength(1))
      expect(hook.current.popoverProps.pinnedError).toBe(false)
      expect(hook.current.popoverProps.pinnedLoading).toBe(false)
      expect(hook.current.popoverProps.pinnedDms?.[0]).toMatchObject({
        channelId: "dm-pinned-1",
        name: "Mika",
      })

      await act(async () => {
        hook.current.popoverProps.onOpenPinnedDm?.(hook.current.popoverProps.pinnedDms![0]!)
      })
      expect(hook.pushed).toEqual(["/c/me/dm-pinned-1"])
      expect(mocks.clearOpener).toHaveBeenCalled()
      expect(mocks.warmup).toHaveBeenCalledWith(
        hook.queryClient,
        expect.objectContaining({ href: "/c/me/dm-pinned-1", channelId: "dm-pinned-1", scopeKind: "dm" }),
      )

      await act(async () => {
        hook.unmount()
      })

      mode = "empty"
      const emptyHook = await renderController(undefined, undefined, { seedEmptyDms: false })
      emptyHook.queryClient.setQueryDefaults(communityKeys.dms(), { retry: false })
      await act(async () => {
        emptyHook.current.popoverProps.onPinnedTabSelected?.()
      })
      await waitFor(() => expect(emptyHook.current.popoverProps.pinnedLoading).toBe(false))
      expect(emptyHook.current.popoverProps.pinnedError).toBe(false)
      expect(emptyHook.current.popoverProps.pinnedDms).toEqual([])
      await act(async () => {
        emptyHook.unmount()
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("reopens Inbox when opening a pinned DM throws during navigation", async () => {
    const hook = await renderController(undefined, () => { throw new Error("pinned push failed") })
    order.length = 0

    expect(() => hook.current.popoverProps.onOpenPinnedDm?.({
      channelId: "dm-pinned-err",
      kind: "dm",
      name: "Mika",
      userId: "u-pinned",
      avatar: "M",
      unread: false,
    })).toThrow("pinned push failed")
    expect(order).toEqual(["close", "cancel", "clear", "push", "cancel", "reopen"])
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true)
    hook.unmount()
  })

  it("includes Workbench needsInput count in dock todoCount and routes onOpenWorkThread to /c/me/threads/:id", async () => {
    mocks.needsInputWorkThreadCount = 2
    const hook = await renderController()
    expect(hook.current.todoCount).toBe(2)
    expect(hook.current.unreadCount).toBe(4)

    await act(async () => {
      hook.current.popoverProps.onOpenWorkThread?.({
        channelId: "wt-42",
        title: "Verify migration",
        status: "waiting_input",
        needsInput: true,
        lastMessageAt: "2026-12-14T10:00:00.000Z",
        lastUnreadSeq: 0,
        unreadCount: 0,
        pendingInput: null,
      })
    })
    expect(hook.pushed).toEqual(["/c/me/threads/wt-42"])
    expect(mocks.warmup).toHaveBeenCalledWith(
      hook.queryClient,
      expect.objectContaining({
        href: "/c/me/threads/wt-42",
        channelId: "wt-42",
        expectedSurfaceKind: "work_thread",
      }),
    )
    hook.unmount()
  })

  it("clears workStreamStore, inbox-live cache, and cached workThreads pendingInput on cloud respondWorkThreadInput without resurrecting stale prompts", async () => {
    const workStream = await import("@/stores/community/work-stream")
    workStream.resetWorkStreamStore()
    const hook = await renderController()
    const pendingInput = {
      requestId: "req-cloud-1",
      turnId: "turn-cloud-1",
      kind: "plan" as const,
      title: "Approve plan",
      options: [],
      createdAt: "2026-12-14T10:00:00.000Z",
    }
    workStream.hydrateWorkLiveTurn("wt-cloud", {
      channelId: "wt-cloud",
      turnId: "turn-cloud-1",
      runtime: "claude",
      streamSeq: 2,
      blocks: [],
      startedAt: "2026-12-14T10:00:00.000Z",
      pendingInput,
    })
    hook.queryClient.setQueryData(communityKeys.workThreads(), {
      projects: [],
      threads: [{
        channelId: "wt-cloud",
        projectId: null,
        machineId: null,
        cwd: null,
        title: "Cloud thread",
        runtime: "claude",
        model: null,
        effort: null,
        status: "waiting_input",
        activeTurnId: "turn-cloud-1",
        externalSessionId: null,
        pinned: false,
        archivedAt: null,
        pendingInput,
        queuedPrompts: [],
        lastMessageAt: "2026-12-14T10:00:00.000Z",
        updatedAt: "2026-12-14T10:00:00.000Z",
        createdAt: "2026-12-14T10:00:00.000Z",
      }],
    })
    hook.queryClient.setQueryData([...communityKeys.workThreads(), "inbox-live", "wt-cloud", ":"], {
      live: { channelId: "wt-cloud", turnId: "turn-cloud-1", pendingInput },
    })

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )

    try {
      await act(async () => {
        await hook.current.popoverProps.onRespondWorkInput?.("wt-cloud", {
          requestId: "req-cloud-1",
          turnId: "turn-cloud-1",
          optionId: "approve",
          approved: true,
        })
      })

      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/work/threads/wt-cloud/respond",
        expect.objectContaining({ method: "POST" }),
      )
      expect(workStream.workStreamStore.state.get("wt-cloud")?.pendingInput).toBeNull()
      expect(workStream.workStreamStore.state.get("wt-cloud")?.sessionPhase).toBe("running")
      expect(workStream.isWorkPendingInputResponded("wt-cloud", "req-cloud-1")).toBe(true)
      expect(workStream.isWorkPendingInputResponded("wt-cloud", "req-cloud-2")).toBe(false)
      expect(hook.queryClient.getQueryData([...communityKeys.workThreads(), "inbox-live", "wt-cloud", ":"])).toBeUndefined()
      const cached = hook.queryClient.getQueryData<{ threads: Array<{ channelId: string; status: string; pendingInput: unknown }> }>(
        communityKeys.workThreads(),
      )
      expect(cached?.threads[0]).toMatchObject({
        channelId: "wt-cloud",
        status: "running",
        pendingInput: null,
      })

      // Re-hydrating the same answered requestId must not resurrect it
      workStream.hydrateWorkLiveTurn("wt-cloud", {
        channelId: "wt-cloud",
        turnId: "turn-cloud-1",
        runtime: "claude",
        streamSeq: 3,
        blocks: [],
        startedAt: "2026-12-14T10:00:00.000Z",
        pendingInput,
      })
      expect(workStream.workStreamStore.state.get("wt-cloud")?.pendingInput).toBeNull()
    } finally {
      fetchSpy.mockRestore()
      workStream.resetWorkStreamStore()
      hook.unmount()
    }
  })

  it("commits attention scope read on sendWorkThreadReply success and preserves unread scope on error", async () => {
    const hook = await renderController()
    const registry = getCommunityDbRegistry(hook.queryClient)!
    await act(async () => {
      await publishAccountAttentionSnapshot(hook.queryClient, {
        snapshot: {
          scopes: [
            {
              scopeId: "wt-reply-ok",
              channelId: "wt-reply-ok",
              serverId: null,
              parentChannelId: null,
              kind: "work_thread",
              ordinaryUnread: true,
              passiveUnread: true,
              lastUnreadSeq: 9,
              unreadCount: 1,
              lastAttentionSeq: null,
              attentionCount: 0,
            },
            {
              scopeId: "wt-reply-err",
              channelId: "wt-reply-err",
              serverId: null,
              parentChannelId: null,
              kind: "work_thread",
              ordinaryUnread: true,
              passiveUnread: true,
              lastUnreadSeq: 4,
              unreadCount: 1,
              lastAttentionSeq: null,
              attentionCount: 0,
            },
          ],
          items: [],
          limit: 50,
          truncated: false,
          included: {
            servers: [],
            channels: [],
            messages: [],
            dms: [],
            profiles: [],
            workThreads: [
              {
                channelId: "wt-reply-ok",
                projectId: null,
                machineId: null,
                title: "Completed thread ok",
                status: "idle",
                lastMessageAt: "2026-12-14T10:00:00.000Z",
                lastUnreadSeq: 9,
                unreadCount: 1,
                pendingInput: null,
              },
              {
                channelId: "wt-reply-err",
                projectId: null,
                machineId: null,
                title: "Completed thread err",
                status: "idle",
                lastMessageAt: "2026-12-14T10:00:00.000Z",
                lastUnreadSeq: 4,
                unreadCount: 1,
                pendingInput: null,
              },
            ],
          },
          resources: {
            viewerId: "viewer",
            servers: [],
            serverMemberships: [],
            channels: [
              {
                id: "wt-reply-ok",
                type: "work_thread",
                serverId: null,
                categoryId: null,
                name: "Completed thread ok",
                topic: "",
                position: 0,
                parentChannelId: null,
                parentMessageId: null,
                creatorId: "viewer",
                messageCount: 9,
                archived: false,
                postingPolicy: "everyone",
                botDefaultPermission: "write",
                lastMessageAt: "2026-12-14T10:00:00.000Z",
                createdAt: "2026-12-14T09:50:00.000Z",
              },
              {
                id: "wt-reply-err",
                type: "work_thread",
                serverId: null,
                categoryId: null,
                name: "Completed thread err",
                topic: "",
                position: 0,
                parentChannelId: null,
                parentMessageId: null,
                creatorId: "viewer",
                messageCount: 4,
                archived: false,
                postingPolicy: "everyone",
                botDefaultPermission: "write",
                lastMessageAt: "2026-12-14T10:00:00.000Z",
                createdAt: "2026-12-14T09:50:00.000Z",
              },
            ],
            memberships: [
              { channelId: "wt-reply-ok", userId: "viewer", relation: "access", source: "explicit" },
              { channelId: "wt-reply-err", userId: "viewer", relation: "access", source: "explicit" },
            ],
            messages: [],
            profiles: [],
          },
        },
        proof: { token: captureCommunityLiveSnapshotToken(hook.queryClient) },
      })
    })
    expect(registry.collections.attentionScopes.get("wt-reply-ok")?.lastUnreadSeq).toBe(9)
    expect(registry.collections.attentionScopes.get("wt-reply-err")?.lastUnreadSeq).toBe(4)

    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ mode: "start", turnId: "t-ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Machine offline" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
      )

    try {
      await act(async () => {
        await hook.current.popoverProps.onSendWorkTurn?.("wt-reply-ok", "Continue with step 2", "nonce-ok")
      })
      expect(fetchSpy).toHaveBeenNthCalledWith(
        1,
        "/api/work/threads/wt-reply-ok/send",
        expect.objectContaining({ method: "POST" }),
      )
      await waitFor(() => {
        const committed = registry.collections.attentionScopes.get("wt-reply-ok")
        expect(committed === undefined || committed.lastUnreadSeq === 0).toBe(true)
      })

      await expect(
        act(async () => {
          await hook.current.popoverProps.onSendWorkTurn?.("wt-reply-err", "Retry step", "nonce-err")
        }),
      ).rejects.toThrow("Machine offline")
      expect(registry.collections.attentionScopes.get("wt-reply-err")?.lastUnreadSeq).toBe(4)
    } finally {
      fetchSpy.mockRestore()
      hook.unmount()
    }
  })

  it("arms matchId-scoped inbox.jump timers for instrumented targets and skips same-target opener/friend jumps", async () => {
    resetAnalyticsFoundationForTests()
    try {
      const sameThread = await renderController(undefined, undefined, { publishedHref: "/c/channels/s1/child" })
      await act(async () => {
        sameThread.current.popoverProps.onOpenThread?.(server, server.channels[0]!, server.channels[0]!.children![0]!)
      })
      expect(sameThread.pushed).toEqual(["/c/channels/s1/child?inboxThreadOpener=nonce-1"])
      expect(finishAnalyticsTimer("nav", { matchId: "child" })).toBe(false)
      sameThread.unmount()

      const other = await renderController(undefined, undefined, { publishedHref: "/c/channels/s1/c1?seq=42" })
      await act(async () => {
        other.current.popoverProps.onOpenChannel?.(server, server.channels[0]!, false)
      })
      expect(finishAnalyticsTimer("nav", { matchId: "c1" })).toBe(false)

      await act(async () => {
        other.current.popoverProps.onOpenFriendRequests?.()
      })
      expect(finishAnalyticsTimer("nav")).toBe(false)

      await act(async () => {
        other.current.popoverProps.onOpenThread?.(server, server.channels[0]!, server.channels[0]!.children![0]!)
      })
      expect(finishAnalyticsTimer("nav", { matchId: "c1" })).toBe(false)
      expect(finishAnalyticsTimer("nav", { matchId: "child" })).toBe(true)

      await act(async () => {
        other.current.popoverProps.onOpenWorkThread?.({
          channelId: "wt_1",
          title: "Work",
          lastMessageAt: "2026-12-14T10:00:00.000Z",
          unreadCount: 1,
          needsInput: false,
        })
      })
      expect(finishAnalyticsTimer("nav", { matchId: "c1" })).toBe(false)
      expect(finishAnalyticsTimer("nav", { matchId: "wt_1" })).toBe(false)
      other.unmount()
    } finally {
      resetAnalyticsFoundationForTests()
    }
  })

  it("does not re-render on DM or friend presence flips when Inbox is closed, and never subscribes to friend presence", async () => {
    mocks.inboxOpen = false
    let renders = 0
    let current!: Result
    let queryClient!: QueryClient
    let restoring = true
    const router = { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }
    const cancelPendingNavigation = vi.fn()
    const captureOptions = {
      router,
      cancelPendingNavigation,
      publishedHref: "/c/channels/s1",
      navigationPending: false,
      pendingHref: null,
      viewerId: "viewer",
    }
    const onResult = (result: Result, client: QueryClient, pending: boolean) => {
      renders += 1
      current = result
      queryClient = client
      restoring = pending
    }

    let view!: ReturnType<typeof rtlRender>
    try {
      await act(async () => {
        view = rtlRender(createElement(
          QueryProvider,
          { userId: "viewer" },
          createElement(Capture, { options: captureOptions, onResult }),
        ))
      })
      await waitFor(() => expect(restoring).toBe(false))
      const registry = getCommunityDbRegistry(queryClient)!
      const pinnedDmRow = dmListRowFixture({
        id: "dm-presence-1",
        userId: "u-dm-presence",
        name: "DM Peer",
        discriminator: "1234",
        avatar: "D",
        status: "offline",
        preview: "hi",
        pinnedAt: "2026-12-23T00:00:00.000Z",
      }, "viewer")
      await act(async () => {
        ingestDms(registry, { conversations: [pinnedDmRow] })
        queryClient.setQueryData(communityKeys.dms(), { ids: ["dm-presence-1"] })
        await publishCommunityFriendships(queryClient, [
          { id: "fr-1", userId: "u-friend-presence", kind: "accepted", sub: "" },
        ], { token: captureCommunityLiveSnapshotToken(queryClient) })
      })

      const rendersWhileClosed = renders
      await act(async () => {
        registry.runtime.ws.actions.setPresence("u-dm-presence", "online")
        registry.runtime.ws.actions.setPresence("u-friend-presence", "online")
        await Promise.resolve()
      })
      expect(renders).toBe(rendersWhileClosed)

      // Open Inbox and switch to Pinned tab -> DM presence subscribes while friend presence stays unsubscribed
      mocks.inboxOpen = true
      await act(async () => {
        view.rerender(createElement(
          QueryProvider,
          { userId: "viewer" },
          createElement(Capture, { options: captureOptions, onResult }),
        ))
      })
      await act(async () => {
        current.popoverProps.onActiveTabChange?.("pinned")
      })
      expect(current.popoverProps.pinnedDms?.[0]?.presence).toBe("online")

      const rendersOnPinnedTab = renders
      await act(async () => {
        registry.runtime.ws.actions.setPresence("u-friend-presence", "offline")
        await Promise.resolve()
      })
      expect(renders).toBe(rendersOnPinnedTab)

      await act(async () => {
        registry.runtime.ws.actions.setPresence("u-dm-presence", "offline")
        await Promise.resolve()
      })
      expect(current.popoverProps.pinnedDms?.[0]?.presence).toBe("offline")

      view.unmount()
    } finally {
      mocks.inboxOpen = true
    }
  })
})
