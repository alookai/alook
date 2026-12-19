import React from "react"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { act, fireEvent } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { MessageChannelController } from "../messages/list/message-channel-controller"
import type { MessageChannelControllerValue } from "../messages/list/message-channel-controller"
import { ChannelHeader } from "./channel-header"
import { TextChannelSurface } from "./text-channel-surface"
import { MessageContextSheet } from "../messages/message-context-sheet"
import { preloadMessageContextSheet } from "../messages/message-context-sheet-lazy"
import { Composer } from "../messages/composer/composer"
import { ConversationFooterShell } from "../messages/composer/conversation-footer-shell"
import { MessageList } from "../messages/list/message-list"
import { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import { buildAttachmentUploadFormData } from "@/lib/community/media/attachment-upload"

const mutationMocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  toggleReaction: vi.fn(),
  addReaction: vi.fn(),
  pinMessage: vi.fn(),
  unpinMessage: vi.fn(),
  toggleMark: vi.fn(),
  createThread: vi.fn(async () => ({ id: "thread_1" })),
  uploadFile: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/c/channels/server_1/channel_1",
  useSearchParams: () => ({ get: () => null }),
}))
vi.mock("sonner", () => ({ toast: vi.fn() }))
vi.mock("@/lib/api/client", () => ({ apiFetch: vi.fn(), toastApiError: vi.fn() }))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: vi.fn(),
}))
vi.mock("@/components/community/channels/channel-header", () => ({
  ChannelHeader: vi.fn(() => null),
}))
vi.mock("@/components/community/channels/channel-shell", () => ({
  ChannelShell: ({ header, body, panels, dialogs }: {
    header: React.ReactNode
    body: React.ReactNode
    panels?: React.ReactNode
    dialogs?: React.ReactNode
  }) => React.createElement(React.Fragment, null, header, body, panels, dialogs),
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: vi.fn(function ComposerProbe() {
    const active = React.useContext(ConversationActivityContext)
    return React.createElement("div", { "data-testid": "community-composer-input", "data-composer-active": String(active) })
  }),
}))
vi.mock("@/components/community/messages/composer/conversation-footer-shell", () => ({
  ConversationFooterSlotProvider: ({ children }: { children: React.ReactNode }) => children,
  ConversationFooterShell: vi.fn(({ children, ...props }: {
    children: React.ReactNode
  }) => React.createElement("div", props, children)),
}))
vi.mock("@/components/community/messages/list/message-list", () => ({
  MessageList: vi.fn(() => null),
}))
vi.mock("@/components/community/shell/community-panel", () => ({
  CommunityPanel: vi.fn(() => null),
}))
vi.mock("@/components/community/shell/shell-overlays-bundle", async () => ({
  MessageContextSheet: (await import("@/components/community/messages/message-context-sheet")).MessageContextSheet,
}))
beforeAll(async () => {
  await preloadMessageContextSheet()
})
vi.mock("@/components/community/messages/message-context-sheet", () => ({
  MessageContextSheet: vi.fn(() => null),
}))
vi.mock("@alook/shared", async (importOriginal) => ({ ...await importOriginal<typeof import("@alook/shared")>(),
  deriveThreadName: () => "thread",
 }))
vi.mock("@/stores/community", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community")>();
  const state = {
    pendingReply: null,
    setPendingReply: vi.fn(),
    registerUiHandlers: vi.fn(),
  }
  const useCommunityStore = Object.assign(
    (selector: (value: typeof state) => unknown) => selector(state),
    { getState: () => state },
  )
  return {
    ...actual,
    useCommunityStore,
    useTypingUsersForScope: () => [],
    useTypingNamesForScope: () => ({}),
  }
})
vi.mock("@/hooks/community/mutations", () => ({
  useSendMessage: () => ({ mutateAsync: mutationMocks.sendMessage }),
  useToggleReactionApi: () => mutationMocks.toggleReaction,
  useAddReactionApi: () => mutationMocks.addReaction,
  usePinMessage: () => ({ mutate: mutationMocks.pinMessage }),
  useUnpinMessage: () => ({ mutate: mutationMocks.unpinMessage }),
  useToggleMark: () => mutationMocks.toggleMark,
  useCreateThread: () => ({ mutateAsync: mutationMocks.createThread }),
  useDeleteMessage: () => ({ mutateAsync: mutationMocks.uploadFile }),
  useUploadFile: () => ({ mutateAsync: mutationMocks.uploadFile }),
}))
vi.mock("@/lib/community/messages/message-send-input", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/messages/message-send-input")>(),
  sendNonce: () => "nonce_1",
  tempMessageId: () => "temp_1",
}))
vi.mock("@/lib/community/media/attachment-upload", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/media/attachment-upload")>(),
  zipUploadResultsWithDimensions: () => [],
}))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSendTyping: vi.fn(),
  communityWsEndTyping: vi.fn(),
}))

function feed(overrides: Record<string, unknown> = {}) {
  return {
    navigationBlocked: false,
    messages: [],
    isLoading: false,
    isError: false,
    isFetchingOlder: false,
    isFetchingNewer: false,
    pinned: [],
    ...overrides,
  } as ReturnType<typeof useChannelMessageFeed>
}

const mockedChannelHeader = vi.mocked(ChannelHeader)
const mockedMessageContextSheet = vi.mocked(MessageContextSheet)
const mockedConversationFooterShell = vi.mocked(ConversationFooterShell)
const mockedMessageList = vi.mocked(MessageList)
const mockedUseChannelMessageFeed = vi.mocked(useChannelMessageFeed)

function renderController(
  messageFeed: ReturnType<typeof useChannelMessageFeed>,
  targetId = "m_target",
  callbacks: {
    onOpenThread?: (threadId: string) => void
    onOpenPinned?: () => void
    passivePinVersion?: number
  } = {},
) {
  return React.createElement(
    MessageChannelController,
    {
      channelId: "channel_1",
      serverId: "server_1",
      serverParam: "server_1",
      channelName: "general",
      viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
      anchorMessageId: targetId,
      feed: messageFeed,
      uiHandlers: {},
      onOpenThread: callbacks.onOpenThread ?? vi.fn(),
      onOpenPinned: callbacks.onOpenPinned ?? vi.fn(),
      resolveUserName: (userId: string) => userId,
    },
    (controller) => React.createElement(PassiveActionProbe, {
      controller,
      pinVersion: callbacks.passivePinVersion ?? 0,
    }),
  )
}

function PassiveActionProbe({
  controller,
  pinVersion,
}: {
  controller: MessageChannelControllerValue
  pinVersion: number
}) {
  React.useEffect(() => {
    if (pinVersion > 0) controller.messageActions.onPin("m_target")
  }, [controller.messageActions, pinVersion])
  return React.createElement(ControllerProbe, { controller })
}

let latestController: MessageChannelControllerValue
function ControllerProbe({ controller }: { controller: MessageChannelControllerValue }) {
  latestController = controller
  return React.createElement("div", {
    "data-scroll-target": controller.scrollTargetId,
    onClick: () => controller.consumeScrollTarget("m_target"),
  })
}

describe("MessageChannelController scroll target ownership", () => {
  beforeEach(() => {
    vi.useFakeTimers()

  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it("passes the route anchor through while the feed is loading", async () => {
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(renderController(feed({ isLoading: true })))
    })

    expect(renderer!.container.querySelector("div")).toHaveAttribute("data-scroll-target", "m_target")
  })

  it("keeps a loaded target until MessageList reports consumption", async () => {
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(renderController(feed({ messages: [{ id: "m_target" }] })))
    })

    expect(renderer!.container.querySelector("div")).toHaveAttribute("data-scroll-target", "m_target")
    act(() => vi.advanceTimersByTime(5000))
    expect(renderer!.container.querySelector("div")).toHaveAttribute("data-scroll-target", "m_target")
    fireEvent.click(renderer!.container.querySelector("div")!)
    expect(renderer!.container.querySelector("div")).not.toHaveAttribute("data-scroll-target")
  })

  it("keeps a missing target across warm cache until the anchor request errors", async () => {
    let messageFeed = feed({ messages: [{ id: "m_unrelated" }] })
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(renderController(messageFeed))
    })

    expect(renderer!.container.querySelector("div")).toHaveAttribute("data-scroll-target", "m_target")
    messageFeed = feed({ messages: [{ id: "m_unrelated" }], isError: true })
    act(() => renderer!.rerender(renderController(messageFeed)))
    expect(renderer!.container.querySelector("div")).not.toHaveAttribute("data-scroll-target")
  })

  it("does not start a visual highlight timer for a loaded target", async () => {
    const schedule = vi.spyOn(globalThis, "setTimeout")
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(renderController(feed({ messages: [{ id: "m_target" }] })))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(schedule.mock.calls.some(([, delay]) => delay === 1_600)).toBe(false)
    act(() => vi.advanceTimersByTime(5_000))
    expect(renderer!.container.querySelector("div")).toHaveAttribute("data-scroll-target", "m_target")
    act(() => renderer!.unmount())
    schedule.mockRestore()
  })

  it("keeps message action references stable while calling the latest surface callbacks", async () => {
    const firstOpenThread = vi.fn()
    const firstOpenPinned = vi.fn()
    const latestOpenThread = vi.fn()
    const latestOpenPinned = vi.fn()
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(renderController(
        feed({ messages: [{ id: "m_target", content: "first" }] }),
        "m_target",
        { onOpenThread: firstOpenThread, onOpenPinned: firstOpenPinned },
      ))
    })
    const firstActions = latestController.messageActions

    act(() => {
      renderer!.rerender(renderController(
        feed({ messages: [{ id: "m_target", content: "latest" }] }),
        "m_target",
        { onOpenThread: latestOpenThread, onOpenPinned: latestOpenPinned },
      ))
    })
    const latestActions = latestController.messageActions

    expect(latestActions).toBe(firstActions)
    act(() => latestActions.onPin("m_target"))
    expect(latestOpenPinned).not.toHaveBeenCalled()
    expect(firstOpenPinned).not.toHaveBeenCalled()
    act(() => mutationMocks.pinMessage.mock.calls.at(-1)?.[1]?.onSuccess?.())
    expect(latestOpenPinned).toHaveBeenCalledTimes(1)
    await act(async () => {
      await latestActions.onCreateThread("m_target")
    })
    expect(latestOpenThread).toHaveBeenCalledWith("thread_1")
    expect(firstOpenThread).not.toHaveBeenCalled()
  })

  it("updates latest action callbacks before descendant passive effects run", async () => {
    const firstOpenPinned = vi.fn()
    const latestOpenPinned = vi.fn()
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(renderController(
        feed({ messages: [{ id: "m_target" }] }),
        "m_target",
        { onOpenPinned: firstOpenPinned },
      ))
    })
    act(() => {
      renderer!.rerender(renderController(
        feed({ messages: [{ id: "m_target" }] }),
        "m_target",
        { onOpenPinned: latestOpenPinned, passivePinVersion: 1 },
      ))
    })

    expect(latestOpenPinned).not.toHaveBeenCalled()
    act(() => mutationMocks.pinMessage.mock.calls.at(-1)?.[1]?.onSuccess?.())
    expect(latestOpenPinned).toHaveBeenCalledTimes(1)
    expect(firstOpenPinned).not.toHaveBeenCalled()
  })

  it("retries a failed channel upload with the identical thumbnail Blob in multipart", async () => {
    const thumbnailBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
    const file = new File(["original"], "photo.png", { type: "image/png" })
    mutationMocks.uploadFile
      .mockRejectedValueOnce(new Error("upload failed"))
      .mockResolvedValueOnce({
        id: "att_thumb",
        filename: "photo.png",
        contentType: "image/png",
        size: 8,
        hasThumbnail: true,
      })
    mutationMocks.sendMessage.mockResolvedValueOnce({ message: { id: "server_thumb", seq: 10 } })
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(renderController(feed()))
    })
    const firstController = latestController
    await act(async () => {
      firstController.acceptMessage("photo", [{
        file,
        thumbnailBlob,
        previewObjectUrl: "blob:thumbnail",
        width: 640,
        height: 480,
      }])
      await Promise.resolve()
      await Promise.resolve()
    })

    act(() => {
      renderer!.rerender(renderController(feed({
        messages: [{ id: "temp_1", clientNonce: "nonce_1", type: "chat", content: "photo" }],
      })))
    })
    const retriedController = latestController
    await act(async () => {
      retriedController.messageActions.onRetry("temp_1")
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mutationMocks.uploadFile).toHaveBeenCalledTimes(2)
    for (const [args] of mutationMocks.uploadFile.mock.calls) {
      expect(args.thumbnailBlob).toBe(thumbnailBlob)
      expect((buildAttachmentUploadFormData(args).get("thumbnail") as File).size).toBe(4)
    }
  })
})

describe("TextChannelSurface header hierarchy", () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it("passes complete cache to local placement while reading and actions remain pending", () => {
    mockedUseChannelMessageFeed.mockReturnValue(feed({
      messages: [{ id: "cached", type: "chat", seq: 1, authorId: "peer", content: "Cached" }],
      initialDisplayReady: true, readSnapshotFetching: true, positionDataState: "pending", navigationBlocked: true,
    }))
    render(React.createElement(TextChannelSurface, {
      channelId: "channel_1", serverId: "server_1", serverParam: "server_1", channelName: "general",
      viewer: { id: "viewer_1", name: "Viewer", avatar: "V" }, canManagePins: false, anchorMessageId: null,
      notificationLevel: "default", onSetNotificationLevel: vi.fn(), composerMembers: [], channelRefCandidates: [],
      memberPanelProps: { members: [] }, manageMembersDialog: null, uiHandlers: {}, onOpenThread: vi.fn(),
      onOpenProfile: vi.fn(), resolveUserName: (id: string) => id,
    }))
    expect(mockedMessageList.mock.calls.at(-1)?.[0]).toMatchObject({ initialScrollReady: true, positionDataState: "pending" })
    expect(mockedConversationFooterShell.mock.calls.at(-1)?.[0].inert).toBe(true)
  })

  it("forwards the explicit mobile parent Back callback", async () => {
    const onNavigateParent = vi.fn()
    mockedUseChannelMessageFeed.mockReturnValue(feed())

    await act(async () => {
      render(React.createElement(TextChannelSurface, {
        channelId: "channel_1",
        serverId: "server_1",
        serverParam: "server_1",
        channelName: "general",
        viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
        canManagePins: false,
        anchorMessageId: null,
        onNavigateParent,
        notificationLevel: "default",
        onSetNotificationLevel: vi.fn(),
        composerMembers: [],
        composerMentionCandidates: undefined,
        channelRefCandidates: [],
        memberPanelProps: { members: [] },
        manageMembersDialog: null,
        uiHandlers: {},
        onOpenThread: vi.fn(),
        onOpenProfile: vi.fn(),
        resolveUserName: (userId: string) => userId,
      }))
    })

    const headerProps = mockedChannelHeader.mock.calls.at(-1)![0]
    expect(headerProps.mobileBack).toBe(onNavigateParent)
    expect(headerProps.kind).toBe("text")
    expect(headerProps).not.toHaveProperty("onBack")
  })

  it("wires cached canShowLeaveChannel to ChannelHeader while live onLeaveChannel is pending", () => {
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const baseProps = {
      channelId: "channel_1",
      serverId: "server_1",
      serverParam: "server_1",
      channelName: "general",
      viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
      canManagePins: false,
      anchorMessageId: null,
      notificationLevel: "default" as const,
      onSetNotificationLevel: vi.fn(),
      composerMembers: [],
      composerMentionCandidates: undefined,
      channelRefCandidates: [],
      memberPanelProps: { members: [] },
      manageMembersDialog: null,
      uiHandlers: {},
      onOpenThread: vi.fn(),
      onOpenProfile: vi.fn(),
      resolveUserName: (userId: string) => userId,
    }
    const view = render(React.createElement(TextChannelSurface, { ...baseProps, canShowLeaveChannel: true }))
    expect(mockedChannelHeader.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({
      showLeave: true,
      onLeave: undefined,
    }))
    view.rerender(React.createElement(TextChannelSurface, { ...baseProps, canShowLeaveChannel: false }))
    expect(mockedChannelHeader.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({
      showLeave: false,
      onLeave: undefined,
    }))
    view.unmount()
  })

  it("keeps pinned reads available while gating live and preview Pin actions", async () => {
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const baseProps = {
      channelId: "channel_1",
      serverId: "server_1",
      serverParam: "server_1",
      channelName: "general",
      viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
      anchorMessageId: null,
      notificationLevel: "default" as const,
      onSetNotificationLevel: vi.fn(),
      composerMembers: [],
      composerMentionCandidates: undefined,
      channelRefCandidates: [],
      memberPanelProps: { members: [] },
      manageMembersDialog: null,
      uiHandlers: {},
      onOpenThread: vi.fn(),
      onOpenProfile: vi.fn(),
      resolveUserName: (userId: string) => userId,
    }
    let renderer: ReturnType<typeof render>

    await act(async () => {
      renderer = render(React.createElement(TextChannelSurface, {
        ...baseProps,
        canManagePins: true,
      }))
    })
    expect(mockedMessageList.mock.calls.at(-1)?.[0].onPin).toEqual(expect.any(Function))
    expect(mockedMessageContextSheet).not.toHaveBeenCalled()
    act(() => {
      mockedMessageList.mock.calls.at(-1)?.[0].onOpenContextSeq?.(4)
    })
    expect(mockedMessageContextSheet.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      canManagePins: true,
      onOpenPinned: expect.any(Function),
    }))
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0].onToggle).toEqual(expect.any(Function))

    act(() => {
      renderer!.rerender(React.createElement(TextChannelSurface, {
        ...baseProps,
        canManagePins: false,
      }))
    })
    expect(mockedMessageList.mock.calls.at(-1)?.[0].onPin).toBeUndefined()
    expect(mockedMessageContextSheet.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({
      canManagePins: false,
      onOpenPinned: expect.any(Function),
    }))
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0].onToggle).toEqual(expect.any(Function))
  })

  it("keeps the composer in the shared normal-flow footer", () => {
    mockedUseChannelMessageFeed.mockReturnValue(feed())
    const renderer = render(React.createElement(TextChannelSurface, {
      channelId: "channel_1",
      serverId: "server_1",
      serverParam: "server_1",
      channelName: "general",
      viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
      anchorMessageId: null,
      notificationLevel: "default",
      onSetNotificationLevel: vi.fn(),
      composerMembers: [],
      composerMentionCandidates: undefined,
      channelRefCandidates: [],
      memberPanelProps: { members: [] },
      manageMembersDialog: null,
      uiHandlers: {},
      onOpenThread: vi.fn(),
      onOpenProfile: vi.fn(),
      resolveUserName: (userId: string) => userId,
    }))

    expect(mockedConversationFooterShell).toHaveBeenCalled()
    expect(renderer.container.querySelector('[data-slot="community-conversation-surface"]'))
      .toHaveAttribute("data-channel-id", "channel_1")
    expect(mockedMessageList.mock.calls.at(-1)?.[0]).not.toHaveProperty("composerOverlap")
    expect(mockedMessageList.mock.calls.at(-1)?.[0].typingScope).toBe("ch:channel_1")
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0]).not.toHaveProperty("typingUsers")
  })
})

it.each([false, true])("projects current pending on the existing text surface and keeps embedded=%s ownership", async embedded => {
  const props = {
    channelId: "channel_1", serverId: "server_1", serverParam: "server_1", channelName: "general",
    viewer: { id: "viewer_1", name: "Viewer", avatar: "V" }, canManagePins: false, anchorMessageId: null,
    notificationLevel: "default" as const, onSetNotificationLevel: vi.fn(), composerMembers: [], channelRefCandidates: [],
    memberPanelProps: { members: [] }, manageMembersDialog: null, uiHandlers: {}, onOpenThread: vi.fn(),
    onOpenProfile: vi.fn(), resolveUserName: (id: string) => id, embedded,
  }
  let renderer: ReturnType<typeof render> | undefined
  let original: Element | null = null
  for (const state of ["pending", "ready", "empty", "error"] as const) {
    mockedUseChannelMessageFeed.mockReturnValue(feed({ positionDataState: state, targetPositionDataState: state, isLoading: state === "pending" }))
    await act(async () => {
      if (renderer) renderer.rerender(React.createElement(TextChannelSurface, props))
      else renderer = render(React.createElement(TextChannelSurface, props))
    })
    const body = renderer!.container.querySelector('[data-slot="community-conversation-surface"]')!
    if (original) expect(body).toBe(original)
    original = body
    expect(body.tagName).toBe(embedded ? "DIV" : "MAIN")
    expect(body).toHaveAttribute("data-channel-id", "channel_1")
    expect(body).toHaveAttribute("data-community-conversation-subtype", "text")
    if (!embedded && state === "pending") {
      expect(body).toHaveAttribute("aria-busy", "true")
      expect(body).toHaveAttribute("aria-label", "Loading conversation")
      if (!embedded) expect(body).toHaveAttribute("data-testid", "community-conversation-resolution-pending")
    } else {
      expect(body).not.toHaveAttribute("aria-busy")
      expect(body).not.toHaveAttribute("aria-label")
    }
    if (embedded || state !== "pending") expect(body).not.toHaveAttribute("data-testid")
    expect(mockedChannelHeader.mock.calls.at(-1)?.[0]).toMatchObject({ channel: "general", kind: "text" })
    expect(mockedConversationFooterShell).toHaveBeenCalled()
  }
  renderer!.unmount()
})

it.each([false, true])("retains the text composer shell while qualifying its inherited input activity (embedded=%s)", async embedded => {
  const props = { channelId: "channel_1", serverId: "server_1", serverParam: "server_1", channelName: "general",
    viewer: { id: "viewer_1", name: "Viewer", avatar: "V" }, canManagePins: false, anchorMessageId: null,
    notificationLevel: "default" as const, onSetNotificationLevel: vi.fn(), composerMembers: [], channelRefCandidates: [],
    memberPanelProps: { members: [] }, manageMembersDialog: null, uiHandlers: {}, onOpenThread: vi.fn(),
    onOpenProfile: vi.fn(), resolveUserName: (id: string) => id, embedded }
  let view: ReturnType<typeof render> | undefined
  let original: Element | null = null
  for (const [routeActive, navigationBlocked] of [[true, true], [true, false], [false, false], [true, true], [true, false]]) {
    mockedUseChannelMessageFeed.mockReturnValue(feed({ navigationBlocked }))
    const node = React.createElement(ConversationActivityContext.Provider, { value: routeActive }, React.createElement(TextChannelSurface, props))
    await act(async () => { if (view) view.rerender(node); else view = render(node) })
    const shell = view!.getByTestId("community-composer-shell")
    const input = view!.getByTestId("community-composer-input")
    if (original) expect(input).toBe(original)
    original = input
    expect(input).toBeVisible()
    expect(input).toHaveAttribute("data-composer-active", String(routeActive && !navigationBlocked))
    expect(shell.hasAttribute("inert")).toBe(!routeActive || navigationBlocked)
  }
  view!.unmount()
})

it("passes composer members ordered by recent channel speakers descending while keeping non-speakers in original order", async () => {
  const mockedComposer = vi.mocked(Composer)
  mockedComposer.mockClear()
  mockedUseChannelMessageFeed.mockReturnValue(feed({
    messages: [
      { id: "m1", type: "chat", authorId: "u_bob" },
      { id: "m2", type: "chat", authorId: "u_carol" },
      { id: "m3", type: "system", authorId: "u_dave" },
    ],
  }))
  const member = (id: string, name: string) => ({
    id, userId: id, name, discriminator: "0001", avatar: name[0]!, status: "online" as const, sub: "", role: "member" as const,
  })
  const props = {
    channelId: "channel_1", serverId: "server_1", serverParam: "server_1", channelName: "general",
    viewer: { id: "viewer_1", name: "Viewer", avatar: "V" }, canManagePins: false, anchorMessageId: null,
    notificationLevel: "default" as const, onSetNotificationLevel: vi.fn(),
    composerMembers: [member("u_alice", "Alice"), member("u_bob", "Bob"), member("u_carol", "Carol"), member("u_dave", "Dave")],
    composerMentionCandidates: { loading: false, failed: false },
    channelRefCandidates: [], memberPanelProps: { members: [] }, manageMembersDialog: null, uiHandlers: {},
    onOpenThread: vi.fn(), onOpenProfile: vi.fn(), resolveUserName: (id: string) => id,
  }
  const view = render(React.createElement(TextChannelSurface, props))
  const passedMembers = mockedComposer.mock.calls.at(-1)?.[0]?.members ?? []
  expect(passedMembers.map((m) => m.userId)).toEqual(["u_carol", "u_bob", "u_alice", "u_dave"])
  view.unmount()
})

it("renders solo private-channel welcome hero with role-gated Add members CTA and hides once resolved roster changes", () => {
  mockedMessageList.mockClear()
  mockedUseChannelMessageFeed.mockReturnValue(feed({ messages: [] }))
  const onAddMember = vi.fn()
  const member = (id: string, name: string) => ({
    id, userId: id, name, discriminator: "0001", avatar: name[0]!, status: "online" as const, sub: "", role: "member" as const,
  })
  const baseProps = {
    channelId: "channel_private",
    serverId: "server_1",
    serverParam: "server_1",
    channelName: "launch-notes",
    viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
    isPrivate: true,
    canManagePins: false,
    anchorMessageId: null,
    notificationLevel: "default" as const,
    onSetNotificationLevel: vi.fn(),
    composerMembers: [],
    composerMentionCandidates: { loading: false, failed: false },
    channelRefCandidates: [],
    manageMembersDialog: null,
    uiHandlers: {},
    onOpenThread: vi.fn(),
    onOpenProfile: vi.fn(),
    resolveUserName: (id: string) => id,
  }

  // Solo viewer in resolved private channel with memberActionsEnabled=true shows hero + Add members CTA.
  const view = render(React.createElement(TextChannelSurface, {
    ...baseProps,
    memberPanelProps: {
      members: [member("viewer_1", "Viewer")],
      membersKnown: true,
      membersLoading: false,
      membersFailed: false,
      membersHasMore: false,
      memberActionsEnabled: true,
      onAddMember,
    },
  }))
  const soloHero = mockedMessageList.mock.calls.at(-1)?.[0]?.hero
  expect(soloHero).toBeDefined()
  const heroView = render(React.createElement("div", null, soloHero))
  expect(heroView.getByRole("heading", { name: "launch-notes", level: 2 })).toBeVisible()
  expect(heroView.getByText("Only you are in this private channel — add members or bots to start chatting.")).toBeVisible()
  fireEvent.click(heroView.getByRole("button", { name: "Add members" }))
  expect(onAddMember).toHaveBeenCalledOnce()
  heroView.unmount()

  // Role-gated: memberActionsEnabled=false omits the Add members CTA while keeping the solo copy.
  view.rerender(React.createElement(TextChannelSurface, {
    ...baseProps,
    memberPanelProps: {
      members: [member("viewer_1", "Viewer")],
      membersKnown: true,
      membersLoading: false,
      membersFailed: false,
      membersHasMore: false,
      memberActionsEnabled: false,
      onAddMember,
    },
  }))
  const readOnlyHero = mockedMessageList.mock.calls.at(-1)?.[0]?.hero
  expect(readOnlyHero).toBeDefined()
  const readOnlyHeroView = render(React.createElement("div", null, readOnlyHero))
  expect(readOnlyHeroView.getByText("Only you are in this private channel — add members or bots to start chatting.")).toBeVisible()
  expect(readOnlyHeroView.queryByRole("button", { name: "Add members" })).toBeNull()
  readOnlyHeroView.unmount()

  // Auto-hides once a 2nd member joins or on non-private / unresolved channels.
  view.rerender(React.createElement(TextChannelSurface, {
    ...baseProps,
    memberPanelProps: {
      members: [member("viewer_1", "Viewer"), member("u_bob", "Bob")],
      membersKnown: true,
      membersLoading: false,
      membersFailed: false,
      membersHasMore: false,
      memberActionsEnabled: true,
      onAddMember,
    },
  }))
  expect(mockedMessageList.mock.calls.at(-1)?.[0]?.hero).toBeUndefined()

  view.rerender(React.createElement(TextChannelSurface, {
    ...baseProps,
    isPrivate: false,
    memberPanelProps: {
      members: [member("viewer_1", "Viewer")],
      membersKnown: true,
      memberActionsEnabled: true,
      onAddMember,
    },
  }))
  expect(mockedMessageList.mock.calls.at(-1)?.[0]?.hero).toBeUndefined()
  view.unmount()
})

it("passes embedded=true to MessageList when secondary is omitted", () => {
  mockedUseChannelMessageFeed.mockReturnValue(feed())
  const view = render(React.createElement(TextChannelSurface, {
    channelId: "channel_1",
    serverId: "server_1",
    serverParam: "server_1",
    channelName: "general",
    viewer: { id: "viewer_1", name: "Viewer", avatar: "V" },
    embedded: true,
    composerMembers: [],
    memberPanelProps: { members: [] },
    uiHandlers: {},
    onOpenThread: vi.fn(),
    onOpenProfile: vi.fn(),
    resolveUserName: (id: string) => id,
  }))
  expect(mockedMessageList.mock.calls.at(-1)?.[0]).toMatchObject({
    embedded: true,
    secondary: false,
  })
  view.unmount()
})
