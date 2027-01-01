import { DesktopSlotContext, DesktopTabsActionsContext, type DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { messageSeedFixture } from "@/test/community-resource-fixtures"
import { communityUserProfilePatch, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import React from "react"
import { act } from "@/test/react-dom-harness"
import { render as renderDom } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { ingestMessages } from "@/lib/community-db/sync"
let fixtureOwner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
const rtlRender = (
  node: Parameters<typeof renderDom>[0],
  options?: Parameters<typeof renderDom>[1],
) => renderDom(node, {
  ...options,
  wrapper: ({ children }) => React.createElement(
    CommunityTestProvider,
    { client: fixtureOwner.client, registry: fixtureOwner.registry, userId: "viewer_1", retainOwner: true },
    children,
  ),
})
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cancelAnalyticsTimer, peekAnalyticsTimerToken } from "@/lib/analytics-foundation"
import { useMessageChannelController } from "./message-channel-controller-state"
import type {
  MessageChannelControllerProps,
} from "./message-channel-controller-types"
import type { MessageChannelControllerValue } from "./message-channel-controller"

const mocks = vi.hoisted(() => {
  const order: string[] = []
  const router = { replace: vi.fn() }
  const storeState = {
    pendingReply: null as null | { channelId: string; target: { id: string; authorName: string; text: string } },
    setPendingReply: vi.fn(),
    registerUiHandlers: vi.fn(),
  }
  const messageActions = {
    onToggleReaction: vi.fn(), onReact: vi.fn(), onReply: vi.fn(), onPin: vi.fn(), onUnpin: vi.fn(),
    onMark: vi.fn(), onCreateThread: vi.fn(async () => {}), onCopy: vi.fn(),
    onRetry: vi.fn(), onDismiss: vi.fn(), onPreviewImage: vi.fn(),
    onPreviewAttachment: vi.fn(),
  }
  return {
    order,
    router,
    storeState,
    messageActions,
    apiFetch: vi.fn(),
    toastApiError: vi.fn(),
    sendTyping: vi.fn(),
    createActions: vi.fn((_input?: unknown): Record<string, unknown> => messageActions),
    accept: vi.fn<(...args: unknown[]) => boolean>(() => true),
    run: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
    pathname: "/c/channels/server_1/channel_1",
    seq: null as string | null,
    sendMutation: vi.fn(),
    reactionMutation: vi.fn(),
    addReactionMutation: vi.fn(),
    pinMutation: vi.fn(),
    unpinMutation: vi.fn(),
    markMutation: vi.fn(),
    threadMutation: vi.fn(),
    uploadMutation: vi.fn(),
    typingScopes: { users: [] as string[], names: [] as string[] },
    typingIds: ["u1"],
    typingNames: { u1: "Alice" },
  }
})

vi.mock("next/navigation", () => ({
  useRouter: () => mocks.router,
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(
    mocks.seq ? `seq=${mocks.seq}&keep=1` : "",
  ),
}))
vi.mock("@/lib/api/client", () => ({
  apiFetch: mocks.apiFetch,
  toastApiError: mocks.toastApiError,
}))
vi.mock("@/stores/community", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community")>();
  const useCommunityStore = Object.assign(
    (selector: (state: typeof mocks.storeState) => unknown) => {
      mocks.order.push("pending-store")
      return selector(mocks.storeState)
    },
    { getState: () => mocks.storeState },
  )
  return {
    ...actual,
    useCommunityStore,
    useTypingUsersForScope: (scope: string) => {
      mocks.order.push("typing-users")
      mocks.typingScopes.users.push(scope)
      return mocks.typingIds
    },
    useTypingNamesForScope: (scope: string) => {
      mocks.order.push("typing-names")
      mocks.typingScopes.names.push(scope)
      return mocks.typingNames
    },
  }
})
vi.mock("@/hooks/community/mutations", () => ({
  useSendMessage: () => { mocks.order.push("send"); return { mutateAsync: mocks.sendMutation } },
  useToggleReactionApi: () => { mocks.order.push("reaction"); return mocks.reactionMutation },
  useAddReactionApi: () => { mocks.order.push("reaction-add"); return mocks.addReactionMutation },
  usePinMessage: () => { mocks.order.push("pin"); return { mutate: mocks.pinMutation } },
  useUnpinMessage: () => { mocks.order.push("unpin"); return { mutate: mocks.unpinMutation } },
  useToggleMark: () => { mocks.order.push("mark"); return mocks.markMutation },
  useCreateThread: () => { mocks.order.push("thread"); return { mutateAsync: mocks.threadMutation } },
  useDeleteMessage: () => ({ mutateAsync: mocks.uploadMutation }),
  useUploadFile: () => { mocks.order.push("upload"); return { mutateAsync: mocks.uploadMutation } },
}))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSendTyping: mocks.sendTyping,
}))
vi.mock("./message-channel-controller-actions", () => ({
  createMessageActions: mocks.createActions,
}))
vi.mock("./message-channel-controller-send", () => ({
  acceptChannelMessage: mocks.accept,
  runAcceptedMessageIntent: mocks.run,
}))

const baseFeed = {
  messages: [{ id: "m1", seq: 1, type: "chat", authorName: "Alice", content: "hi" }],
  pinned: [],
  isError: false,
  navigationBlocked: false,
}

function makeFeed(
  overrides: Record<string, unknown> = {},
): MessageChannelControllerProps["feed"] {
  return { ...baseFeed, ...overrides } as unknown as MessageChannelControllerProps["feed"]
}

const feed = makeFeed()

function props(overrides: Partial<MessageChannelControllerProps> = {}): Omit<MessageChannelControllerProps, "children"> {
  return {
    channelId: "channel_1",
    serverId: "server_1",
    serverParam: "server_1",
    channelName: "general",
    viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
    anchorMessageId: "m1",
    feed,
    uiHandlers: {},
    onOpenThread: vi.fn(),
    onOpenPinned: vi.fn(),
    resolveUserName: (id) => id,
    ...overrides,
  }
}

let latest: MessageChannelControllerValue
function Probe({ value }: { value: Omit<MessageChannelControllerProps, "children"> }) {
  React.useLayoutEffect(() => { ingestMessages(fixtureOwner.registry, value.channelId, messageSeedFixture(value.channelId, value.feed.messages)) }, [value.channelId, value.feed.messages])
  const controller = useMessageChannelController(value)
  React.useLayoutEffect(() => { latest = controller }, [controller])
  return null
}

function PassiveActionProbe({
  value,
}: {
  value: Omit<MessageChannelControllerProps, "children">
}) {
  React.useLayoutEffect(() => { ingestMessages(fixtureOwner.registry, value.channelId, messageSeedFixture(value.channelId, value.feed.messages)) }, [value.channelId, value.feed.messages])
  const controller = useMessageChannelController(value)
  React.useLayoutEffect(() => { latest = controller }, [controller])
  React.useEffect(() => { controller.messageActions.onReply("probe") })
  return null
}

describe("useMessageChannelController", () => {
  beforeEach(async () => {
    fixtureOwner = await createCommunityQueryOwner("viewer_1")
    mocks.storeState.setPendingReply = vi.spyOn(fixtureOwner.registry.runtime.ui.actions, "setPendingReply")
    vi.clearAllMocks()
    mocks.order.length = 0
    mocks.pathname = "/c/channels/server_1/channel_1"
    mocks.seq = null
    mocks.storeState.pendingReply = null
    mocks.apiFetch.mockResolvedValue({ results: [] })
    mocks.accept.mockReturnValue(true)
    mocks.createActions.mockImplementation(() => mocks.messageActions)
    mocks.typingScopes.users.length = 0
    mocks.typingScopes.names.length = 0
    mocks.typingIds = ["u1"]
    mocks.typingNames = { u1: "Alice" }
  })
  afterEach(() => vi.clearAllMocks())

  it("preserves mutation/selector hook order and keeps action/typing callbacks stable across feed updates", async () => {
    const valueProps = props()
    let renderer: ReturnType<typeof rtlRender>
    act(() => { renderer = rtlRender(React.createElement(Probe, { value: valueProps })) })
    expect(mocks.order.slice(0, 9)).toEqual([
      "send", "reaction", "reaction-add", "pin", "unpin", "mark", "thread", "upload",
      "pending-store",
    ])
    expect(mocks.typingScopes.users).toEqual([])
    expect(mocks.typingScopes.names).toEqual([])
    expect(latest.typingScope).toBe("ch:channel_1")
    const firstValue = latest
    const firstActions = latest.messageActions
    const firstThreadActions = latest.threadActions
    const firstTyping = latest.handleTyping
    act(() => { renderer!.rerender(React.createElement(Probe, { value: valueProps })) })
    expect(latest).toBe(firstValue)
    expect(latest.threadActions).toBe(firstThreadActions)
    expect(latest.handleTyping).toBe(firstTyping)
    expect(latest.feed).toBe(valueProps.feed)

    const updatedFeed = { ...feed, messages: [...feed.messages] }
    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: { ...valueProps, feed: updatedFeed },
      }))
    })
    expect(latest).not.toBe(firstValue)
    expect(latest.messageActions).toBe(firstActions)
    expect(latest.threadActions).toBe(firstThreadActions)
    expect(latest.handleTyping).toBe(firstTyping)
    expect(latest.feed).toBe(updatedFeed)

    const afterFeed = latest
    const latestOpenThread = vi.fn()
    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: { ...valueProps, feed: updatedFeed, onOpenThread: latestOpenThread },
      }))
    })
    expect(latest).toBe(afterFeed)
    expect(latest.messageActions).toBe(firstActions)
  })

  it("keeps the scroll target while clearing reply and context after channel reset", () => {
    let renderer: ReturnType<typeof rtlRender>
    act(() => { renderer = rtlRender(React.createElement(Probe, { value: props() })) })
    act(() => latest.setReplyTo({ id: "r1", authorName: "A", text: "x" }))
    act(() => latest.setContextTarget({ serverId: "server_1", channelId: "channel_1", label: "general", seq: 42 }))
    expect(latest.contextTarget?.seq).toBe(42)
    act(() => { renderer!.rerender(React.createElement(Probe, { value: props({ channelId: "channel_2", channelName: "random" }) })) })
    expect(latest.replyTo).toBeNull()
    expect(latest.contextTarget).toBeNull()
    expect(latest.scrollTargetId).toBe("m1")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("rejects new send admission while the current feed window is blocked without consuming reply or uploads", () => {
    const reply = { id: "reply", authorName: "Alice", text: "keep reply" }
    rtlRender(React.createElement(Probe, { value: props({ feed: { ...feed, navigationBlocked: true } }) }))
    act(() => latest.setReplyTo(reply))
    let accepted = true
    act(() => { accepted = latest.acceptMessage("keep draft", [{ file: {} as File }]) })
    expect(accepted).toBe(false)
    expect(mocks.accept).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
    expect(mocks.uploadMutation).not.toHaveBeenCalled()
    expect(mocks.sendMutation).not.toHaveBeenCalled()
    expect(latest.replyTo).toEqual(reply)
    expect(latest.localSubmitVersion).toBe(0)
  })

  it("rejects a retained earlier send callback after its current committed feed loses readiness", () => {
    const value = props()
    const view = rtlRender(React.createElement(Probe, { value }))
    const earlier = latest.acceptMessage
    view.rerender(React.createElement(Probe, { value: { ...value, feed: { ...feed, navigationBlocked: true } } }))
    let accepted = true
    act(() => { accepted = earlier("keep draft") })
    expect(accepted).toBe(false)
    expect(mocks.accept).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it("keeps an already accepted command under its original guards when the feed later blocks new sends", async () => {
    const value = props()
    const view = rtlRender(React.createElement(Probe, { value }))
    act(() => { expect(latest.acceptMessage("accepted draft")).toBe(true) })
    const accepted = mocks.accept.mock.calls.at(-1)?.[0] as { runAcceptedIntent: (nonce: string) => Promise<void> }
    view.rerender(React.createElement(Probe, { value: { ...value, feed: { ...feed, navigationBlocked: true } } }))
    await act(async () => { await accepted.runAcceptedIntent("accepted-nonce") })
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nonce: "accepted-nonce", assertCommand: expect.any(Function) }))
    const command = mocks.run.mock.calls[0]?.[0] as { assertCommand: () => void }
    expect(() => command.assertCommand()).not.toThrow()
  })

  it("forwards complete accept input, run-helper wiring, and helper-owned reply clearing", async () => {
    const reply = { id: "r1", authorName: "Alice", text: "reply" }
    const attachments = [{ file: {} as File }]
    act(() => {
      rtlRender(React.createElement(Probe, {
        value: props({ forumParentChannelId: "forum_1" }),
      }))
    })
    act(() => latest.setReplyTo(reply))

    let accepted = false
    act(() => { accepted = latest.acceptMessage("hello", attachments, "everyone") })
    expect(accepted).toBe(true)
    expect(mocks.accept).toHaveBeenCalledWith({
      runtime: fixtureOwner.registry.runtime,
      queryClient: fixtureOwner.client,
      markdown: "hello",
      attachments,
      mentionType: "everyone",
      messageScope: { kind: "channel", id: "channel_1", serverId: "server_1" },
      viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
      replyTo: reply,
      runAcceptedIntent: expect.any(Function),
      channelId: "channel_1",
      clearReply: expect.any(Function),
    })
    const input = mocks.accept.mock.calls.at(-1)?.[0] as {
      clearReply: () => void
      runAcceptedIntent: (nonce: string) => Promise<void>
    }
    await act(async () => input.runAcceptedIntent("nonce_1"))
    expect(mocks.run).toHaveBeenCalledWith({
      assertActive: expect.any(Function),
      assertCommand: expect.any(Function),
      runtime: fixtureOwner.registry.runtime,
      messageScope: { kind: "channel", id: "channel_1", serverId: "server_1" },
      nonce: "nonce_1",
      uploadFileAsync: mocks.uploadMutation,
      sendMessageAsync: mocks.sendMutation,
      channelId: "channel_1",
      forumParentChannelId: "forum_1",
      serverId: "server_1",
      viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
    })
    act(() => input.clearReply())
    expect(latest.replyTo).toBeNull()
  })

  it("publishes one local intent per accepted submission and requests the newest history window", () => {
    const jumpToPresent = vi.fn()
    const view = rtlRender(React.createElement(Probe, {
      value: props({ feed: { ...feed, hasMoreNewer: true, jumpToPresent } }),
    }))
    expect(latest.localSubmitVersion).toBe(0)
    mocks.accept.mockReturnValueOnce(false)
    act(() => { expect(latest.acceptMessage("")).toBe(false) })
    expect(latest.localSubmitVersion).toBe(0)
    expect(jumpToPresent).not.toHaveBeenCalled()
    act(() => { expect(latest.acceptMessage("new text")).toBe(true) })
    expect(latest.localSubmitVersion).toBe(1)
    expect(jumpToPresent).toHaveBeenCalledOnce()
    act(() => { expect(latest.acceptMessage("", [{ file: {} as File }])).toBe(true) })
    expect(latest.localSubmitVersion).toBe(2)
    expect(jumpToPresent).toHaveBeenCalledTimes(2)
    act(() => latest.messageActions.onRetry("failed-nonce"))
    expect(latest.localSubmitVersion).toBe(2)
    view.rerender(React.createElement(Probe, {
      value: props({ feed: { ...feed, hasMoreNewer: false, jumpToPresent } }),
    }))
    act(() => { expect(latest.acceptMessage("at present")).toBe(true) })
    expect(latest.localSubmitVersion).toBe(3)
    expect(jumpToPresent).toHaveBeenCalledTimes(2)
  })

  it.each([null, "server_1"])("focused source chip uses the parent and seq without escaping on refusal (%s)", serverId => {
    const navigate = vi.fn()
    const navigatePath = vi.fn()
    const openInTab = vi.fn(() => false)
    const value = props({ serverId, serverParam: serverId, uiHandlers: { navigate, navigatePath } })
    rtlRender(React.createElement(DesktopTabsActionsContext, { value: { openInTab } as unknown as DesktopTabNavigationBridge },
      React.createElement(DesktopSlotContext, { value: "focused" }, React.createElement(Probe, { value }))))
    act(() => latest.jumpToQuote({ sourceRef: null, messageId: "starter", sourceChannelId: "parent", sourceSeq: 14 }))
    expect(openInTab).toHaveBeenCalledExactlyOnceWith(serverId ? "/c/channels/server_1/parent?seq=14" : "/c/me/parent?seq=14", { activate: true })
    expect(navigate).not.toHaveBeenCalled()
    expect(navigatePath).not.toHaveBeenCalled()
  })

  it("preserves pending/context/seq navigation without claiming global pane handlers", () => {
    mocks.seq = "7"
    const navigate = vi.fn()
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(React.createElement(Probe, {
        value: props({ uiHandlers: { navigate } }),
      }))
    })
    expect(latest.contextTarget).toEqual({
      serverId: "server_1", channelId: "channel_1", label: "general", seq: 7,
    })
    expect(mocks.router.replace).toHaveBeenCalledWith(
      "/c/channels/server_1/channel_1?keep=1", { scroll: false },
    )
    expect(mocks.storeState.registerUiHandlers).not.toHaveBeenCalled()

    act(() => latest.setContextTarget({
      serverId: "server_2", channelId: "channel_2", label: "other", seq: 2,
    }))
    act(() => latest.onSheetReply({ id: "r1", authorName: "Alice", text: "reply" }))
    expect(mocks.storeState.setPendingReply).toHaveBeenCalledWith({
      channelId: "channel_2",
      target: { id: "r1", authorName: "Alice", text: "reply" },
    })
    expect(navigate).toHaveBeenCalledWith("server_2", "channel_2")
    act(() => renderer!.unmount())
    expect(mocks.storeState.registerUiHandlers).not.toHaveBeenCalled()
  })

  it("consumes seq on the current canonical child route and preserves other query state", () => {
    mocks.pathname = "/c/channels/server_1/channel_1"
    mocks.seq = "7"
    act(() => {
      rtlRender(React.createElement(Probe, { value: props() }))
    })

    expect(latest.contextTarget).toEqual({
      serverId: "server_1", channelId: "channel_1", label: "general", seq: 7,
    })
    expect(mocks.router.replace).toHaveBeenCalledWith(
      "/c/channels/server_1/channel_1?keep=1",
      { scroll: false },
    )
  })

  it("gives a split route URL seq only to the child while preserving parent local jumps", () => {
    mocks.pathname = "/c/channels/server_1/child"
    mocks.seq = "7"
    const controllers = new Map<string, MessageChannelControllerValue>()
    function Pane({ channelId }: { channelId: string }) {
      const controller = useMessageChannelController(props({ channelId }))
      React.useLayoutEffect(() => { controllers.set(channelId, controller) }, [channelId, controller])
      return null
    }
    const panes = React.createElement(React.Fragment, null,
      React.createElement(Pane, { channelId: "parent" }),
      React.createElement(Pane, { channelId: "child" }),
    )
    const view = rtlRender(panes)
    expect(controllers.get("parent")!.contextTarget).toBeNull()
    expect(controllers.get("child")!.contextTarget).toMatchObject({ channelId: "child", seq: 7 })
    expect(mocks.router.replace).toHaveBeenCalledOnce()
    expect(mocks.router.replace).toHaveBeenCalledWith("/c/channels/server_1/child?keep=1", { scroll: false })
    mocks.seq = null
    view.rerender(panes)
    act(() => controllers.get("child")!.setContextTarget(null))
    act(() => controllers.get("parent")!.jumpToSeq(99))
    expect(controllers.get("parent")!.contextTarget).toMatchObject({ channelId: "parent", seq: 99 })
    expect(controllers.get("child")!.contextTarget).toBeNull()
    mocks.seq = "7"
    view.rerender(React.createElement(React.Fragment, null,
      React.createElement(Pane, { channelId: "parent" }),
      React.createElement(Pane, { channelId: "child" }),
    ))
    expect(controllers.get("parent")!.contextTarget).toMatchObject({ channelId: "parent", seq: 99 })
    expect(controllers.get("child")!.contextTarget).toMatchObject({ channelId: "child", seq: 7 })
    expect(mocks.router.replace).toHaveBeenCalledTimes(2)
  })

  it("scrolls in-place without opening MessageContextSheet when URL seq is already loaded and renews after scroll consumption", () => {
    mocks.seq = "1"
    const value = props({ anchorMessageId: null })
    const view = rtlRender(React.createElement(Probe, { value }))
    expect(latest.scrollTargetId).toBe("m1")
    expect(latest.contextTarget).toBeNull()
    mocks.seq = null
    view.rerender(React.createElement(Probe, { value }))
    act(() => { latest.consumeScrollTarget("m1") })
    expect(latest.scrollTargetId).toBeNull()
    mocks.seq = "1"
    view.rerender(React.createElement(Probe, { value }))
    expect(latest.scrollTargetId).toBe("m1")
    expect(latest.contextTarget).toBeNull()
  })

  it("waits while the anchored feed for URL seq is still loading instead of prematurely opening MessageContextSheet", () => {
    mocks.seq = "42"
    const loadingFeed = makeFeed({
      messages: [],
      isLoading: true,
      initialDisplayReady: false,
    })
    const view = rtlRender(React.createElement(Probe, {
      value: props({ anchorMessageId: null, anchorSeq: 42, feed: loadingFeed }),
    }))
    expect(latest.contextTarget).toBeNull()
    expect(mocks.router.replace).not.toHaveBeenCalled()

    const loadedFeed = makeFeed({
      messages: [{ id: "m42", seq: 42, content: "anchored", type: "chat" } as never],
      isLoading: false,
      initialDisplayReady: true,
    })
    view.rerender(React.createElement(Probe, {
      value: props({ anchorMessageId: null, anchorSeq: 42, feed: loadedFeed }),
    }))
    expect(latest.scrollTargetId).toBe("m42")
    expect(latest.contextTarget).toBeNull()
    expect(mocks.router.replace).toHaveBeenCalledWith("/c/channels/server_1/channel_1?keep=1", { scroll: false })
  })

  it("waits on a warm cached window when targetPositionDataState is pending for anchorSeq === seq", () => {
    mocks.seq = "151"
    const warmCachedFeed = makeFeed({
      messages: [{ id: "m1", seq: 1, content: "cached old window", type: "chat" } as never],
      isLoading: false,
      isFetching: false,
      initialDisplayReady: true,
      retryingInitialLoad: true,
      targetPositionDataState: "pending",
    })
    const view = rtlRender(React.createElement(Probe, {
      value: props({ anchorMessageId: null, anchorSeq: 151, feed: warmCachedFeed }),
    }))
    expect(latest.contextTarget).toBeNull()
    expect(mocks.router.replace).not.toHaveBeenCalled()

    const anchoredFeed = makeFeed({
      messages: [{ id: "m151", seq: 151, content: "middle anchored", type: "chat" } as never],
      isLoading: false,
      isFetching: false,
      initialDisplayReady: true,
      retryingInitialLoad: false,
      targetPositionDataState: "ready",
      resolvedAnchorMessageId: "m151",
    })
    view.rerender(React.createElement(Probe, {
      value: props({ anchorMessageId: null, anchorSeq: 151, feed: anchoredFeed }),
    }))
    expect(latest.scrollTargetId).toBe("m151")
    expect(latest.contextTarget).toBeNull()
    expect(mocks.router.replace).toHaveBeenCalledWith("/c/channels/server_1/channel_1?keep=1", { scroll: false })
  })

  it("renews the same consumed anchor only when the feed admits a fresh entry", () => {
    const entry = { href: "/c/channels/server_1/channel_1" }
    const nextEntry = { href: "/c/channels/server_1/channel_1?next=1" }
    const value = props({ feed: { ...feed, positionEntry: entry } })
    const view = rtlRender(React.createElement(Probe, { value }))
    act(() => latest.consumeScrollTarget("m1"))
    expect(latest.scrollTargetId).toBeNull()
    view.rerender(React.createElement(Probe, { value: { ...value, feed: { ...value.feed } } }))
    expect(latest.scrollTargetId).toBeNull()
    view.rerender(React.createElement(Probe, { value: { ...value, feed: { ...value.feed, positionEntry: nextEntry } } }))
    expect(latest.scrollTargetId).toBe("m1")
  })

  it("does not re-trigger scrollTargetId when resolvedAnchorMessageId revalidates on the same positionEntry after consumption", () => {
    const entry = {}
    const value = props({
      anchorMessageId: null,
      feed: makeFeed({ positionEntry: entry, resolvedAnchorMessageId: "m1" }),
    })
    const view = rtlRender(React.createElement(Probe, { value }))
    expect(latest.scrollTargetId).toBe("m1")

    act(() => latest.consumeScrollTarget("m1"))
    expect(latest.scrollTargetId).toBeNull()

    // Background revalidation toggles or updates resolvedAnchorMessageId without a fresh positionEntry.
    view.rerender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        feed: makeFeed({ positionEntry: entry, resolvedAnchorMessageId: null }),
      }),
    }))
    view.rerender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        feed: makeFeed({ positionEntry: entry, resolvedAnchorMessageId: "m1" }),
      }),
    }))
    expect(latest.scrollTargetId).toBeNull()

    view.rerender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        feed: makeFeed({ positionEntry: entry, resolvedAnchorMessageId: "m2" }),
      }),
    }))
    expect(latest.scrollTargetId).toBeNull()
  })

  it("adopts a late initial resolvedAnchorMessageId once before user takeover, and suppresses it after user takeover", () => {
    const entryA = {}
    const feedTakeoverA = vi.fn()
    const view = rtlRender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        anchorSeq: 42,
        feed: makeFeed({
          positionEntry: entryA,
          resolvedAnchorMessageId: null,
          targetPositionDataState: "pending",
          onUserTakeover: feedTakeoverA,
        }),
      }),
    }))
    expect(latest.scrollTargetId).toBeNull()

    // Late resolution on untouched entry adopts the anchor once.
    view.rerender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        anchorSeq: 42,
        feed: makeFeed({
          positionEntry: entryA,
          resolvedAnchorMessageId: "m42",
          targetPositionDataState: "ready",
          onUserTakeover: feedTakeoverA,
        }),
      }),
    }))
    expect(latest.scrollTargetId).toBe("m42")

    // Fresh entry where the user scrolls away before anchor resolves must suppress the late jump.
    const entryB = {}
    const feedTakeoverB = vi.fn()
    mocks.seq = "99"
    view.rerender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        anchorSeq: 99,
        feed: makeFeed({
          positionEntry: entryB,
          resolvedAnchorMessageId: null,
          targetPositionDataState: "pending",
          onUserTakeover: feedTakeoverB,
        }),
      }),
    }))
    expect(latest.scrollTargetId).toBeNull()

    act(() => latest.onUserTakeover?.())
    expect(feedTakeoverB).toHaveBeenCalledOnce()

    view.rerender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        anchorSeq: 99,
        feed: makeFeed({
          messages: [{ id: "m99", seq: 99, content: "late", type: "chat" } as never],
          positionEntry: entryB,
          resolvedAnchorMessageId: "m99",
          targetPositionDataState: "ready",
          onUserTakeover: feedTakeoverB,
        }),
      }),
    }))
    expect(latest.scrollTargetId).toBeNull()
    expect(mocks.router.replace).toHaveBeenCalledWith("/c/channels/server_1/channel_1?keep=1", { scroll: false })
  })

  it("clears missing anchors only on authoritative error and consumes only the matching target", () => {
    const missingFeed = { ...feed, messages: [], isError: false }
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(React.createElement(Probe, {
        value: props({ feed: missingFeed, anchorMessageId: "missing" }),
      }))
    })
    expect(latest.scrollTargetId).toBe("missing")
    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: props({ feed: { ...missingFeed, isError: true }, anchorMessageId: "missing" }),
      }))
    })
    expect(latest.scrollTargetId).toBeNull()
    act(() => renderer!.unmount())

    act(() => {
      renderer = rtlRender(React.createElement(Probe, { value: props() }))
    })
    act(() => latest.consumeScrollTarget("other"))
    expect(latest.scrollTargetId).toBe("m1")
    act(() => latest.consumeScrollTarget("m1"))
    expect(latest.scrollTargetId).toBeNull()
  })

  it("handles same-channel and pending replies plus loaded/fallback seq jumps", () => {
    const pendingTarget = { id: "pending", authorId: "pending-author", authorName: "Pending", text: "reply" }
    mocks.storeState.pendingReply = { channelId: "channel_1", target: pendingTarget }
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(React.createElement(Probe, { value: props() }))
    })
    expect(latest.replyTo).toEqual(pendingTarget)
    expect(mocks.storeState.setPendingReply).toHaveBeenCalledWith(null)

    act(() => latest.setContextTarget({
      serverId: "server_1", channelId: "channel_1", label: "general", seq: 1,
    }))
    const localTarget = { id: "local", authorId: "local-author", authorName: "Local", text: "same" }
    act(() => latest.onSheetReply(localTarget))
    expect(latest.replyTo).toEqual(localTarget)
    expect(latest.contextTarget).toBeNull()

    act(() => latest.setScrollTargetId(null))
    act(() => latest.jumpToSeq(1))
    expect(latest.scrollTargetId).toBe("m1")
    act(() => latest.jumpToSeq(99))
    expect(latest.contextTarget).toEqual({
      serverId: "server_1", channelId: "channel_1", label: "general", seq: 99,
    })
    act(() => latest.openContextSeq(100))
    expect(latest.contextTarget?.seq).toBe(100)
    act(() => latest.setContextTarget(null))
    act(() => latest.openContextSeq(2))
    expect(latest.contextTarget).toEqual({
      serverId: "server_1", channelId: "channel_1", label: "general", seq: 2,
    })
    act(() => renderer!.unmount())
  })

  it("publishes the latest action context in layout before descendant passive actions", () => {
    mocks.createActions.mockImplementation((input) => {
      const { actionContext } = input as {
        actionContext: { get: () => { onOpenThread: (threadId: string) => void } }
      }
      return {
        ...mocks.messageActions,
        onReply: () => actionContext.get().onOpenThread("from-passive"),
      }
    })
    const first = vi.fn()
    const second = vi.fn()
    const valueProps = props({ onOpenThread: first })
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(React.createElement(PassiveActionProbe, { value: valueProps }))
    })
    expect(first).toHaveBeenCalledWith("from-passive")
    const firstActions = latest.messageActions
    act(() => {
      renderer!.rerender(React.createElement(PassiveActionProbe, {
        value: { ...valueProps, onOpenThread: second },
      }))
    })
    expect(second).toHaveBeenCalledWith("from-passive")
    expect(latest.messageActions).toBe(firstActions)
  })

  it("reads only the clicked current canonical or local failed message with current author profiles", () => {
    act(() => { rtlRender(React.createElement(Probe, { value: props() })) })
    const { getMessage } = mocks.createActions.mock.calls[0][0] as Parameters<typeof import("./message-channel-controller-actions").createMessageActions>[0]
    const runtime = fixtureOwner.registry.runtime
    const scope = { kind: "channel" as const, id: "channel_1", serverId: "server_1" }
    act(() => {
      writeCommunityProfilePatches([communityUserProfilePatch("u1", { name: "Current Author", discriminator: "0001", avatar: "current.png", avatarVersion: 7 })], fixtureOwner.registry)
      ingestMessages(fixtureOwner.registry, scope.id, messageSeedFixture(scope.id, [{ id: "m1", seq: 1, type: "chat", content: "current body", authorId: "u1", authorName: "Current Author", authorAvatar: "current.png", authorAvatarVersion: 7 }]))
      ingestMessages(fixtureOwner.registry, "other_channel", messageSeedFixture("other_channel", [{ id: "other", seq: 2, type: "chat", content: "private other" }]))
      runtime.messageStream.actions.accept(scope, { nonce: "clicked_failed", tempId: "temp_clicked_failed", message: { type: "chat", authorId: "u1", content: "local body" }, localUploads: [] })
      runtime.messageStream.actions.dispatch(scope, { type: "postFail", nonce: "clicked_failed" })
    })
    expect(getMessage("m1")).toMatchObject({ id: "m1", content: "current body", authorName: "Current Author", authorAvatar: "current.png", authorAvatarVersion: 7 })
    expect(getMessage("temp_clicked_failed")).toMatchObject({ content: "local body", failed: true, clientNonce: "clicked_failed", authorName: "Current Author", authorAvatarVersion: 7 })
    expect(getMessage("other")).toBeUndefined()
    act(() => {
      const confirmed = messageSeedFixture(scope.id, [{ id: "confirmed", seq: 3, content: "confirmed body", authorId: "u1", clientNonce: "clicked_failed" }])[0]
      ingestMessages(fixtureOwner.registry, scope.id, [confirmed])
      runtime.messageStream.actions.dispatch(scope, { type: "wsMessage", message: confirmed })
    })
    expect(getMessage("temp_clicked_failed")).toBeUndefined()
    expect(getMessage("confirmed")).toMatchObject({ id: "confirmed", content: "confirmed body", authorName: "Current Author", authorAvatarVersion: 7 })
  })

  it("ignores non-finite seq params and preserves independent thread actions", () => {
    mocks.seq = "not-a-number"
    mocks.typingIds = ["u1", "u2"]
    mocks.typingNames = { u1: "Alice" }
    const resolveUserName = vi.fn((id: string) => `resolved:${id}`)
    const projectedFeed = { ...feed, pinned: [{ ...feed.messages[0], id: "p1" }] }
    act(() => {
      rtlRender(React.createElement(Probe, {
        value: props({
          feed: projectedFeed,
          resolveUserName,
        }),
      }))
    })
    expect(mocks.router.replace).not.toHaveBeenCalled()
    expect(latest.contextTarget).toBeNull()
    expect(latest.pinnedIds).toEqual(new Set(["p1"]))
    expect(latest.typingScope).toBe("ch:channel_1")
    expect(latest.feed).toBe(projectedFeed)
    expect(resolveUserName).not.toHaveBeenCalled()
    expect(latest.threadActions.onCreateThread).toBeUndefined()
  })

  it("rejects direct and retained typing admission after the committed window blocks", () => {
    const value = props()
    const view = rtlRender(React.createElement(Probe, { value }))
    const earlier = latest.handleTyping
    act(() => earlier())
    expect(mocks.sendTyping).toHaveBeenCalledOnce()
    view.rerender(React.createElement(Probe, { value: { ...value, feed: { ...feed, navigationBlocked: true } } }))
    mocks.sendTyping.mockClear()
    act(() => { earlier(); latest.handleTyping() })
    expect(mocks.sendTyping).not.toHaveBeenCalled()
    view.rerender(React.createElement(Probe, { value }))
    act(() => latest.handleTyping())
    expect(mocks.sendTyping).toHaveBeenCalledOnce()
  })

  it("submits decision card replies optimistically via acceptChannelMessage without clearing composer reply state", async () => {
    const seeded = messageSeedFixture("channel_1", [{ id: "m_card", seq: 2, content: "Confirm ship", authorId: "bot_1" }])[0]
    ingestMessages(fixtureOwner.registry, "channel_1", [seeded])
    const jumpToPresent = vi.fn()
    const value = props({
      feed: makeFeed({ hasMoreNewer: true, jumpToPresent }),
    })
    const view = rtlRender(React.createElement(Probe, { value }))

    act(() => latest.setReplyTo({ id: "m1", authorName: "Alice", text: "hi" }))
    let receipt: { replyToId: string | null; queued?: boolean } | undefined
    await act(async () => {
      receipt = await latest.sendDecisionReply("m_card", "Confirm ship: Yes", "dc-nonce-1")
    })
    expect(receipt).toEqual({ replyToId: "m_card", queued: true })
    expect(mocks.sendMutation).not.toHaveBeenCalled()
    expect(mocks.accept).toHaveBeenCalledWith(expect.objectContaining({
      markdown: "Confirm ship: Yes",
      nonce: "dc-nonce-1",
      analyticsOperation: "decision_card.respond",
      replyTo: expect.objectContaining({ id: "m_card", text: "Confirm ship" }),
      channelId: "channel_1",
    }))
    expect(mocks.accept.mock.calls[0]?.[0]).not.toHaveProperty("clearReply")
    expect(latest.replyTo?.id).toBe("m1")
    expect(jumpToPresent).toHaveBeenCalledOnce()

    mocks.accept.mockReturnValueOnce(false)
    await expect(latest.sendDecisionReply("m_card", "Confirm ship: No", "dc-nonce-2")).rejects.toThrow("Could not send answer")

    view.rerender(React.createElement(Probe, { value: { ...value, feed: { ...feed, navigationBlocked: true } } }))
    await expect(latest.sendDecisionReply("m_card", "Confirm ship: No", "dc-nonce-3")).rejects.toThrow("Conversation is unavailable")
  })

  it("suppresses scrollTargetId highlight flash, router.replace, and MessageContextSheet when silentAnchorRestore is true", () => {
    const entrySilent = {}
    const pendingSilentFeed = makeFeed({
      positionEntry: entrySilent,
      resolvedAnchorMessageId: null,
      targetPositionDataState: "pending",
    })

    const view = rtlRender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        anchorSeq: 42,
        silentAnchorRestore: true,
        feed: pendingSilentFeed,
      }),
    }))
    expect(latest.scrollTargetId).toBeNull()
    expect(latest.contextTarget).toBeNull()
    expect(mocks.router.replace).not.toHaveBeenCalled()

    const resolvedSilentFeed = makeFeed({
      messages: [{ id: "m42", seq: 42, content: "restored", type: "chat" } as never],
      positionEntry: entrySilent,
      resolvedAnchorMessageId: "m42",
      targetPositionDataState: "ready",
    })

    view.rerender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        anchorSeq: 42,
        silentAnchorRestore: true,
        feed: resolvedSilentFeed,
      }),
    }))
    expect(latest.scrollTargetId).toBeNull()
    expect(latest.contextTarget).toBeNull()
    expect(mocks.router.replace).not.toHaveBeenCalled()

    const entryExplicit = { href: "/c/channels/server_1/channel_1?explicit=1" }
    view.rerender(React.createElement(Probe, {
      value: props({
        anchorMessageId: null,
        anchorSeq: 42,
        silentAnchorRestore: false,
        feed: { ...resolvedSilentFeed, positionEntry: entryExplicit },
      }),
    }))
    expect(latest.scrollTargetId).toBe("m42")
    expect(latest.contextTarget).toBeNull()
    expect(mocks.router.replace).not.toHaveBeenCalled()
  })

  it("starts anchor.jump analytics timer on local quote jump for loaded and uncached messages", () => {
    cancelAnalyticsTimer("anchor.jump")
    rtlRender(React.createElement(Probe, { value: props() }))

    act(() => latest.jumpToQuote({
      sourceChannelId: null, sourceRef: null, sourceSeq: null, messageId: "m1",
    }))
    expect(peekAnalyticsTimerToken("anchor.jump")).toBeGreaterThan(0)
    expect(latest.scrollTargetId).toBe("m1")
    cancelAnalyticsTimer("anchor.jump")

    act(() => latest.jumpToQuote({
      sourceChannelId: null, sourceRef: null, sourceSeq: null, messageId: "m_remote",
    }))
    expect(peekAnalyticsTimerToken("anchor.jump")).toBeGreaterThan(0)
    expect(latest.contextTarget).toMatchObject({ messageId: "m_remote" })
    cancelAnalyticsTimer("anchor.jump")
  })

  it("preserves replyTo.seq when inferring a quote reply in acceptMessage", () => {
    mocks.accept.mockReturnValueOnce(true)
    rtlRender(React.createElement(Probe, { value: props() }))
    let accepted = false
    act(() => {
      accepted = latest.acceptMessage("quoted", undefined, undefined, { inferredReplyToId: "m1" })
    })
    expect(accepted).toBe(true)
    expect(mocks.accept).toHaveBeenCalledWith(expect.objectContaining({
      replyTo: { id: "m1", seq: 1, authorId: "viewer", authorName: "Alice", text: "hi" },
    }))
  })
})
