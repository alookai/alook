import { channelHref, dmHref } from "@/lib/community/navigation/community-route"
import { DesktopPaneContext } from "@/contexts/community/desktop-pane-context"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { messageReadPageFixture } from "@/test/community-resource-fixtures"
import { messageResourceFixture } from "@/test/community-resource-fixtures"
import React from "react"
import { DesktopSlotContext, DesktopTabsActionsContext } from "@/contexts/community/desktop-tabs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, waitFor } from "@/test/react-dom-harness"
import { render as renderBase } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { beginCommunityProfileSeed } from "@/lib/community/social/profile-seed"
import type { MessageInput } from "@/lib/community/models/message"

let navigationOwner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
function render(node: React.ReactNode) {
  return renderBase(node, { wrapper: ({ children }) => React.createElement(CommunityTestProvider, { client: navigationOwner.client, registry: navigationOwner.registry, userId: "viewer_1", retainOwner: true }, children) })
}
const mocks = vi.hoisted(() => ({
  preview: undefined as undefined | ((image: import("@/lib/community/models/message").ImagePreview) => void),
  previewImage: vi.fn(),
  navigate: vi.fn(),
  push: vi.fn(),
  cancel: vi.fn(),
  close: vi.fn(),
  openThread: undefined as undefined | ((threadId: string) => void),
  createThread: undefined as undefined | ((messageId: string) => Promise<void>),
  createThreadAsync: vi.fn(),
  pin: undefined as undefined | ((messageId: string) => void),
  reply: undefined as undefined | ((messageId: string) => void),
  toggleReaction: undefined as undefined | ((messageId: string, emoji: string) => void),
  addReaction: undefined as undefined | ((messageId: string, emoji: string) => void),
  toggleReactionApi: vi.fn(),
  addReactionApi: vi.fn(),
  setQueryData: vi.fn(),
  pinMutate: vi.fn(),
  unpinMutate: vi.fn(),
  toastApiError: vi.fn(),
  apiFetch: vi.fn(),
  noData: false,
  canonicalMessages: vi.fn<(_ids?: readonly string[]) => ReadonlyMap<string, MessageInput> | undefined>(() => undefined),
}))

vi.mock("next/navigation", () => ({
  useParams: () => ({ serverId: "wrong_published_server" }),
  useRouter: () => ({ push: mocks.push }),
}))
vi.mock("@tanstack/react-query", async (importOriginal) => ({ ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQuery: () => ({
    data: mocks.noData ? undefined : {
      notFound: false,
      id: "message_1",
      proof: captureCommunityLiveSnapshotToken(navigationOwner.client, "parent_1"),
      anchorId: "message_1",
      messages: [{
        id: "message_1",
        seq: 1,
        type: "chat",
        authorId: "author_1",
        authorName: "Author",
        content: "Message",
        createdAt: "2026-08-20T00:00:00.000Z",
        thread: { id: "child_1", name: "Child", messageCount: 1 },
      }],
    },
    isLoading: false,
    isError: false,
  }),
  useQueryClient: () => navigationOwner.client,
}))
vi.mock("@/components/community/shell/community-sheet", () => ({
  CommunitySheet: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock("@/components/ui/sheet-resize-handle", () => ({
  useSheetResize: () => ({
    width: 420,
    onPointerDown: vi.fn(),
    onPointerMove: vi.fn(),
    onPointerUp: vi.fn(),
  }),
  SheetResizeHandle: () => null,
}))
vi.mock("./message-row", () => ({
  MessageRow: ({
    onPreviewImage,
    onOpenThread,
    onCreateThreadId,
    onPinId,
    onReplyId,
    onToggleReactionId,
    onReactId,
  }: {
    onPreviewImage: typeof mocks.preview
    onOpenThread: (threadId: string) => void
    onCreateThreadId?: (messageId: string) => Promise<void>
    onPinId?: (messageId: string) => void
    onReplyId?: (messageId: string) => void
    onToggleReactionId?: (messageId: string, emoji: string) => void
    onReactId?: (messageId: string, emoji: string) => void
  }) => {
    mocks.openThread = onOpenThread
    mocks.createThread = onCreateThreadId
    mocks.preview = onPreviewImage
    mocks.pin = onPinId
    mocks.reply = onReplyId
    mocks.toggleReaction = onToggleReactionId
    mocks.addReaction = onReactId
    return null
  },
}))
vi.mock("./message-share-dialog", () => ({ MessageShareDialog: () => null }))
vi.mock("../channels/channel-icon", () => ({ ChannelIcon: () => null }))
vi.mock("@/components/ui/skeleton", () => ({ Skeleton: () => null }))
vi.mock("../dividers", () => ({ DateDivider: () => null }))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer_1" }),
  useOptionalCurrentUserId: () => "viewer_1",
}))
vi.mock("@/stores/community", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community")>(), useUiHandlers: () => ({ cancelPendingNavigation: mocks.cancel, previewImage: mocks.previewImage, navigate: mocks.navigate }) }))
vi.mock("@/hooks/use-hover-capable", () => ({ useHoverCapable: () => true }))
vi.mock("@/hooks/community/mutations", () => ({
  usePinMessage: () => ({ mutate: mocks.pinMutate }),
  useUnpinMessage: () => ({ mutate: mocks.unpinMutate }),
  useCreateThread: () => ({ mutateAsync: mocks.createThreadAsync }),
  useToggleMark: () => vi.fn(),
  useToggleReactionApi: () => mocks.toggleReactionApi,
  useAddReactionApi: () => mocks.addReactionApi,
}))
vi.mock("sonner", () => ({ toast: vi.fn() }))
vi.mock("@/lib/api/client", () => ({ apiFetch: mocks.apiFetch, toastApiError: mocks.toastApiError }))
vi.mock("@/lib/community-db/projections", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community-db/projections")>(
    "@/lib/community-db/projections",
  )
  return { ...actual, useCanonicalMessagesById: mocks.canonicalMessages, useCanonicalProfilesProjection: () => ({ resourceProfiles: new Map(navigationOwner ? [...navigationOwner.registry.collections.profiles.values()].map(row => [row.id, row]) : []), isReady: true, isError: false }) }
})

import {
  MessageContextSheet,
  openMessageContextThread,
  messageContextQueryFn,
} from "./message-context-sheet"

describe("MessageContextSheet native query publication", () => {
  beforeEach(() => mocks.apiFetch.mockReset())
  afterEach(() => vi.restoreAllMocks())

  it("publishes sorted complete context messages without inventing full author profiles from history hints", async () => {
    const owner = await createCommunityQueryOwner("context_viewer")
    const write = vi.spyOn(owner.registry.collections.profiles.utils, "writeBatch")
    const signal = new AbortController().signal
    mocks.apiFetch.mockResolvedValueOnce(messageReadPageFixture({ messages: [
      messageResourceFixture({ id: "after", channelId: "context_channel", seq: 3, content: "after", authorId: "author", authorName: "Author" }),
      messageResourceFixture({ id: "anchor", channelId: "context_channel", seq: 2, content: "anchor", authorId: "author", authorName: "Author" }),
    ], hasMore: false }))
    await expect(messageContextQueryFn("context_channel", "anchor", owner.client)({ signal })).resolves.toMatchObject({
      notFound: false, anchorId: "anchor", messages: [{ id: "anchor" }, { id: "after" }],
    })
    expect(mocks.apiFetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/community/channels/context_channel/messages?anchor=anchor&limit=11",
    ])
    expect(mocks.apiFetch.mock.calls.every(([, options]) => options.signal instanceof AbortSignal && !options.signal.aborted)).toBe(true)
    expect(write).toHaveBeenCalledTimes(1)
    expect(owner.registry.collections.messages.get("anchor")).toMatchObject({ content: "anchor", channelId: "context_channel", authorId: "author" })
    expect(owner.registry.collections.profiles.get("author")).toMatchObject({ id: "author", name: "Author", discriminator: "0042", avatar: null, avatarVersion: 0 })
    write.mockRestore()
  })

  it("fetches context directly via anchorSeq without a separate seq-to-id lookup and handles missing anchorSeq as notFound", async () => {
    const owner = await createCommunityQueryOwner("context_viewer")
    const signal = new AbortController().signal
    mocks.apiFetch.mockResolvedValueOnce(messageReadPageFixture({ messages: [
      messageResourceFixture({ id: "m_after", channelId: "context_channel", seq: 9, content: "after", authorId: "author", authorName: "Author" }),
      messageResourceFixture({ id: "m_target", channelId: "context_channel", seq: 8, content: "target", authorId: "author", authorName: "Author" }),
    ], hasMore: false }))
    await expect(messageContextQueryFn("context_channel", 8, owner.client)({ signal })).resolves.toMatchObject({
      notFound: false, anchorId: "m_target", messages: [{ id: "m_target" }, { id: "m_after" }],
    })
    expect(mocks.apiFetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/community/channels/context_channel/messages?anchorSeq=8&limit=11",
    ])

    const revision = beginCommunityProfileSeed(owner.registry).revision
    const { ApiError } = await import("@/lib/errors")
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("missing", 404, ["conversation_anchor_missing"]))
    await expect(messageContextQueryFn("context_dm", 8, owner.client)()).resolves.toMatchObject({ notFound: true })
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
    expect(beginCommunityProfileSeed(owner.registry).revision).toBe(revision)
  })

  it("rejects a late context page when its original channel scope retires", async () => {
    const owner = await createCommunityQueryOwner("context_viewer")
    const { retireCommunityChannelReading } = await import("@/lib/community-db/sync")
    let resolvePage!: (page: unknown) => void
    mocks.apiFetch.mockImplementationOnce(() => new Promise((resolve) => { resolvePage = resolve }))
    const pending = messageContextQueryFn("context_channel", "anchor", owner.client)().catch((error) => error)
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce())
    retireCommunityChannelReading(owner.registry, "context_channel", { reason: "read-denied", serverId: "context_server" })
    resolvePage(messageReadPageFixture({ messages: [messageResourceFixture({ id: "anchor", channelId: "context_channel", seq: 2, content: "late", authorId: "author", authorName: "Late Author" })], hasMore: false }))
    expect(await pending).toMatchObject({ name: "AbortError" })
    expect(owner.registry.collections.messages.get("anchor")).toBeUndefined()
    expect(owner.registry.collections.profiles.get("author")).toBeUndefined()
  })
})

describe("MessageContextSheet thread navigation", () => {
  beforeEach(async () => {
    navigationOwner = await createCommunityQueryOwner("viewer_1")
    const { publishCommunityMessages, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
    await publishCommunityMessages(navigationOwner.client, { channelId: "parent_1", messages: [messageResourceFixture({ id: "message_1", channelId: "parent_1", authorId: "author_1", authorName: "Author" })], profiles: [{ id: "author_1", name: "Author", discriminator: "0042", avatar: null, avatarVersion: 0 }], proof: { token: captureCommunityLiveSnapshotToken(navigationOwner.client) } })
    vi.clearAllMocks()
    mocks.openThread = undefined
    mocks.createThread = undefined
    mocks.createThreadAsync.mockReset()
    mocks.pin = undefined
    mocks.reply = undefined
    mocks.canonicalMessages.mockReturnValue(new Map([["message_1", messageResourceFixture({
      id: "message_1", seq: 1, type: "chat", authorId: "author_1", authorName: "Author", content: "Message",
      createdAt: "2026-08-20T00:00:00.000Z", thread: { id: "child_1", name: "Child", messageCount: 1 },
    })]]))
    mocks.toggleReaction = undefined
    mocks.addReaction = undefined
    mocks.noData = false
  })

  it("does not render or act on transport rows while the canonical owner is unavailable", () => {
    mocks.canonicalMessages.mockReturnValue(undefined)
    render(React.createElement(MessageContextSheet, { open: true, onOpenChange: mocks.close, channelId: "parent_1", targetSeq: 1 }))
    expect(mocks.reply).toBeUndefined()
    expect(mocks.pin).toBeUndefined()
    expect(mocks.toggleReaction).toBeUndefined()
  })

  it("does not label an uncached target as deleted", () => {
    mocks.canonicalMessages.mockReturnValue(new Map())
    const view = render(React.createElement(MessageContextSheet, { open: true, onOpenChange: mocks.close, channelId: "parent_1", targetSeq: 1 }))
    expect(view.queryByText("Message not found — it may have been deleted.")).toBeNull()
    expect(mocks.reply).toBeUndefined()
    expect(mocks.pin).toBeUndefined()
  })

  it("carries the source author ID and complete visible body into a sheet reply", () => {
    mocks.canonicalMessages.mockReturnValue(new Map([["message_1", messageResourceFixture({
      id: "message_1",
      type: "chat",
      authorId: "author_1",
      authorName: "Author",
      content: "@Author#1234 body",
      replyTo: { id: "prior", authorId: "author_1", authorName: "Author" },
    })]]))
    const onReply = vi.fn()
    render(React.createElement(MessageContextSheet, {
      open: true, onOpenChange: mocks.close, channelId: "parent_1", targetSeq: 1, onReply,
    }))
    act(() => mocks.reply?.("message_1"))
    expect(onReply).toHaveBeenCalledExactlyOnceWith({
      id: "message_1", seq: 1, authorId: "author_1", authorName: "Author", text: "@Author body",
    })
  })

  it("selects only context window IDs and no canonical rows without query data", () => {
    const view = render(React.createElement(MessageContextSheet, {
      open: true, onOpenChange: mocks.close, channelId: "parent_1", targetSeq: 1,
    }))
    expect(mocks.canonicalMessages).toHaveBeenCalledWith(["message_1"])
    mocks.canonicalMessages.mockClear()
    mocks.noData = true
    view.rerender(React.createElement(MessageContextSheet, {
      open: true, onOpenChange: mocks.close, channelId: "parent_1", targetSeq: 2,
    }))
    expect(mocks.canonicalMessages).toHaveBeenCalledWith([])
  })

  describe.each([
    { type: "channel", serverId: "target_server" },
    { type: "dm", serverId: undefined },
  ] as const)("focused context child in $type", ({ type, serverId }) => {
    function mountFocused(accepted: boolean) {
      const openInTab = vi.fn().mockReturnValue(accepted)
      const bridge = {
        accountId: "viewer_1", openInTab, closeActiveTab: vi.fn(), openNewTab: vi.fn(), reopenClosedTab: vi.fn(),
        peekSilentRestoreAnchorSeq: vi.fn(), clearSilentRestoreAnchorSeq: vi.fn(),
      }
      const view = render(React.createElement(DesktopTabsActionsContext, { value: bridge },
        React.createElement(DesktopSlotContext, { value: JSON.stringify(["viewer_1", "focused"]) },
          React.createElement(MessageContextSheet, {
            embedded: true, open: true, onOpenChange: mocks.close, channelId: "parent_1",
            targetSeq: 1, type, serverId, isGroupDm: type === "dm",
          }))))
      return { view, openInTab }
    }

    it("ignores a thread created after the context was closed", async () => {
      const { view, openInTab } = mountFocused(true)
      let resolve!: (value: { id: string }) => void
      mocks.createThreadAsync.mockReturnValue(new Promise(done => { resolve = done }))
      const completion = mocks.createThread!("message_1")
      expect(mocks.createThreadAsync).toHaveBeenCalledOnce()
      view.unmount()
      await act(async () => { resolve({ id: "late" }); await completion })
      expect(openInTab).not.toHaveBeenCalled()
      expect(mocks.push).not.toHaveBeenCalled()
      expect(mocks.close).not.toHaveBeenCalled()
    })

    it.each([
      { fresh: false, accepted: false }, { fresh: false, accepted: true },
      { fresh: true, accepted: false }, { fresh: true, accepted: true },
    ])("uses the slot action and closes only on acceptance, fresh=$fresh accepted=$accepted", async ({ fresh, accepted }) => {
      const { openInTab } = mountFocused(accepted)
      mocks.createThreadAsync.mockResolvedValue({ id: "created" })
      if (fresh) {
        await act(async () => { await mocks.createThread!("message_1") })
        expect(mocks.createThreadAsync).toHaveBeenCalledWith(expect.objectContaining({
          serverId: serverId ?? null, channelId: "parent_1", messageId: "message_1",
        }))
      } else act(() => mocks.openThread!("child_1"))
      const id = fresh ? "created" : "child_1"
      const href = type === "channel" ? channelHref(serverId, id) : dmHref(id)
      expect(openInTab).toHaveBeenCalledExactlyOnceWith(href, { activate: true })
      expect(mocks.push).not.toHaveBeenCalled()
      expect(mocks.cancel).not.toHaveBeenCalled()
      if (accepted) expect(mocks.close).toHaveBeenCalledExactlyOnceWith(false)
      else expect(mocks.close).not.toHaveBeenCalled()
    })
  })

  it("opens a rendered channel thread by its flat child id and closes the sheet", () => {
    render(React.createElement(MessageContextSheet, {
      open: true,
      onOpenChange: mocks.close,
      channelId: "parent_1",
      serverId: "target_server",
      targetSeq: 1,
    }))
    act(() => mocks.openThread?.("child_1"))

    expect(mocks.cancel).toHaveBeenCalledOnce()
    expect(mocks.cancel.mock.invocationCallOrder[0]).toBeLessThan(mocks.push.mock.invocationCallOrder[0]!)
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith(channelHref("target_server", "child_1"))
    expect(mocks.push).toHaveBeenCalledWith("/c/channels/target_server/child_1")
    expect(mocks.close).toHaveBeenCalledWith(false)
  })

  it("does not navigate from a DM or without a server route", () => {
    const push = vi.fn()
    const close = vi.fn()

    expect(openMessageContextThread({
      type: "dm",
      serverId: "server_1",
      threadId: "child_1",
      push,
      close,
    })).toBe(false)
    expect(openMessageContextThread({
      type: "channel",
      threadId: "child_1",
      push,
      close,
    })).toBe(false)
    expect(push).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
  })

  it("routes chips to toggle and picker choices to add through the sheet cache", () => {
    render(React.createElement(MessageContextSheet, {
      open: true,
      onOpenChange: mocks.close,
      channelId: "parent_1",
      targetSeq: 1,
    }))

    act(() => mocks.toggleReaction?.("message_1", "👍"))
    act(() => mocks.addReaction?.("message_1", "🔥"))

    expect(mocks.toggleReactionApi).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "parent_1",
      messageId: "message_1",
      emoji: "👍",
      currentMe: false,
      userId: "viewer_1",
      onError: expect.any(Function),
    }))
    expect(mocks.addReactionApi).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "parent_1",
      messageId: "message_1",
      emoji: "🔥",
      currentMe: false,
      userId: "viewer_1",
      onError: expect.any(Function),
    }))

    expect(mocks.setQueryData).not.toHaveBeenCalled()
  })

  it("keeps context image preview in the original ImageLightbox even inside a DesktopPaneContext", () => {
    const openPane = vi.fn()
    render(React.createElement(DesktopPaneContext, { value: openPane },
      React.createElement(MessageContextSheet, { open: true, onOpenChange: mocks.close, channelId: "parent_1", targetSeq: 1 })))
    act(() => mocks.preview?.({ attachmentId: "img1", key: "message_1:0", name: "photo.png", originalUrl: "/original" }))
    expect(openPane).not.toHaveBeenCalled()
    expect(mocks.previewImage).toHaveBeenCalledWith(expect.objectContaining({ attachmentId: "img1", originalUrl: "/original" }))
  })

  it("focused source cannot replace a newer active document on delayed Pin success", () => {
    const onOpenPinned = vi.fn()
    const sheet = (active: boolean) => React.createElement(DesktopSlotContext, { value: "focused" },
      React.createElement(ConversationActivityContext, { value: active },
        React.createElement(MessageContextSheet, {
          open: true, onOpenChange: mocks.close, channelId: "parent_1", targetSeq: 1, canManagePins: true, onOpenPinned,
        })))
    const view = render(sheet(true))
    act(() => mocks.pin?.("message_1"))
    const options = mocks.pinMutate.mock.calls.at(-1)?.[1]
    view.rerender(sheet(false))
    act(() => options.onSuccess())
    expect(onOpenPinned).not.toHaveBeenCalled()
    expect(mocks.close).not.toHaveBeenCalled()
  })

  it("exposes preview Pin only to managers and opens pinned only after success", () => {
    const onOpenPinned = vi.fn()
    const member = render(React.createElement(MessageContextSheet, {
      open: true,
      onOpenChange: mocks.close,
      channelId: "parent_1",
      targetSeq: 1,
      canManagePins: false,
      onOpenPinned,
    }))
    expect(mocks.pin).toBeUndefined()

    member.rerender(React.createElement(MessageContextSheet, {
      open: true,
      onOpenChange: mocks.close,
      channelId: "parent_1",
      targetSeq: 1,
      canManagePins: true,
      onOpenPinned,
    }))
    expect(mocks.pin).toEqual(expect.any(Function))

    act(() => mocks.pin?.("message_1"))
    expect(mocks.pinMutate).toHaveBeenCalledWith(
      { channelId: "parent_1", messageId: "message_1" },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    )
    expect(mocks.close).not.toHaveBeenCalled()
    expect(onOpenPinned).not.toHaveBeenCalled()

    const options = mocks.pinMutate.mock.calls.at(-1)?.[1]
    const error = new Error("role changed")
    act(() => options.onError(error))
    expect(mocks.toastApiError).toHaveBeenCalledWith(error, "Failed to pin message")
    expect(mocks.close).not.toHaveBeenCalled()
    expect(onOpenPinned).not.toHaveBeenCalled()

    act(() => options.onSuccess())
    expect(mocks.close).toHaveBeenCalledWith(false)
    expect(onOpenPinned).toHaveBeenCalledOnce()
  })

  it("never opens pinned automatically after preview Unpin", () => {
    const onOpenPinned = vi.fn()
    render(React.createElement(MessageContextSheet, {
      open: true,
      onOpenChange: mocks.close,
      channelId: "parent_1",
      targetSeq: 1,
      pinnedIds: new Set(["message_1"]),
      canManagePins: true,
      onOpenPinned,
    }))

    act(() => mocks.pin?.("message_1"))
    const options = mocks.unpinMutate.mock.calls.at(-1)?.[1]
    act(() => options.onSuccess())
    expect(mocks.close).not.toHaveBeenCalled()
    expect(onOpenPinned).not.toHaveBeenCalled()
  })

  it("dispatches pendingReply and navigates back when replying from a side-panel MessageContext after switching channels", async () => {
    const { LazyMessageContextSheet, preloadMessageContextSheet } = await import("./message-context-sheet-lazy")
    const { DesktopPaneTabs } = await import("@/components/community/shell/desktop-tabs/desktop-chat-pane")
    await preloadMessageContextSheet()
    mocks.navigate.mockClear()
    navigationOwner.runtime.ui.actions.setCurrentChannelId("other_channel")

    const opened: import("@/contexts/community/desktop-pane-context").DesktopPaneContent[] = []
    const onReply = vi.fn()
    const onOpenPinned = vi.fn()
    const onOpenChange = vi.fn()
    const view = render(React.createElement(DesktopPaneContext, { value: item => opened.push(item) },
      React.createElement(LazyMessageContextSheet, {
        open: true,
        onOpenChange,
        channelId: "parent_1",
        serverId: "target_server",
        targetSeq: 1,
        canManagePins: true,
        onReply,
        onOpenPinned,
      })))
    expect(opened).toHaveLength(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)

    const closePane = vi.fn()
    view.rerender(React.createElement(DesktopPaneTabs, {
      items: opened,
      active: opened[0]!.key,
      select: vi.fn(),
      close: closePane,
      guard: () => vi.fn(),
    }))
    await waitFor(() => expect(mocks.reply).toBeTypeOf("function"))

    act(() => mocks.pin?.("message_1"))
    act(() => mocks.pinMutate.mock.calls.at(-1)?.[1].onSuccess())
    expect(onOpenPinned).not.toHaveBeenCalled()

    act(() => mocks.reply?.("message_1"))
    expect(onReply).not.toHaveBeenCalled()
    expect(navigationOwner.runtime.ui.get().pendingReply).toMatchObject({
      channelId: "parent_1",
      target: { id: "message_1" },
    })
    expect(mocks.navigate).toHaveBeenCalledWith("target_server", "parent_1")
    expect(closePane).toHaveBeenCalledWith(opened[0]!.key)
  })
})
