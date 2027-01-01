import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createStore } from "@tanstack/react-store"
import { QueryClient } from "@tanstack/react-query"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import type { Msg } from "@/lib/community/models/message"
import { createMessageActions, type MessageActionContext } from "./message-channel-controller-actions"

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  toast: vi.fn(),
  toastApiError: vi.fn(),

}))

vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api/client", () => ({ toastApiError: mocks.toastApiError }))

const owners: CommunityDbRegistry[] = []
afterEach(async () => {
  for (const owner of owners.splice(0)) { await owner.cleanup(); owner.queryClient.clear() }
})
function setup() {
  const client = new QueryClient(), registry = createCommunityDbRegistry(client, "viewer_1")
  owners.push(registry)
  vi.spyOn(registry.runtime.messageStream.actions, "dispatch").mockImplementation(mocks.dispatch)
  const captureView = () => {
    const token = captureCommunityLiveSnapshotToken(client)
    return Object.assign(() => assertCommunityLiveSnapshotTokenCurrent(client, token, undefined), { signal: new AbortController().signal })
  }
  const setReplyTo = vi.fn()
  const onInsertQuote = vi.fn()
  const toggleReactionApi = vi.fn()
  const addReactionApi = vi.fn()
  const unpinMessageMutate = vi.fn()
  const pinMessageMutate = vi.fn()
  const toggleMark = vi.fn()
  const createThreadAsync = vi.fn(async () => ({ id: "thread_1" }))
  const deleteMessageAsync = vi.fn(async () => {})
  const runAcceptedIntent = vi.fn(async () => {})
  const onOpenThread = vi.fn()
  const onOpenPinned = vi.fn()
  const previewImage = vi.fn()
  const previewAttachment = vi.fn()
  const messages = createStore<Msg[]>([{
      id: "m1",
      seq: 4,
      type: "chat" as const,
      authorId: "viewer_1",
      authorName: "Viewer",
      content: "hello",
      createdAt: new Date(0).toISOString(),
      clientNonce: "nonce_1",
    }])
  const actionContext = createStore<MessageActionContext>({
    messageIds: ["m1"],
    pinnedIds: new Set<string>(),
    channelName: "general",
    uiHandlers: { previewImage, previewAttachment },
    onOpenThread,
    onOpenPinned,
  })
  const actions = createMessageActions({
    actionContext,
    runtime: registry.runtime,
    getMessage: (id) => messages.get().find((message) => message.id === id),
    captureView,
    serverId: "server_1",
    channelId: "channel_1",
    viewerUserId: "viewer_1",
    setReplyTo,
    onInsertQuote,
    toggleReactionApi,
    addReactionApi,
    unpinMessageMutate,
    pinMessageMutate,
    toggleMark,
    createThreadAsync,
    deleteMessageAsync,
    messageScope: { kind: "channel", id: "channel_1", serverId: "server_1" },
    runAcceptedIntent,
  })
  return {
    actions,
    actionContext,
    messages,
    setReplyTo,
    onInsertQuote,
    toggleReactionApi,
    addReactionApi,
    unpinMessageMutate,
    pinMessageMutate,
    toggleMark,
    createThreadAsync,
    deleteMessageAsync,
    runAcceptedIntent,
    onOpenThread,
    onOpenPinned,
    previewImage,
    previewAttachment,
  }
}

describe("createMessageActions", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn() } })
  })
  afterEach(() => vi.unstubAllGlobals())

  it("routes reply, reactions, marks, previews, retry, and dismiss exactly", async () => {
    const harness = setup()
    harness.actions.onReply("m1")
    expect(harness.setReplyTo).toHaveBeenCalledWith({
      id: "m1",
      seq: 4,
      authorId: "viewer_1",
      authorName: "Viewer",
      text: "hello",
    })
    harness.actions.onToggleReaction("m1", "👍")
    harness.actions.onReact("m1", "🔥")
    expect(harness.toggleReactionApi).toHaveBeenNthCalledWith(1, {
      serverId: "server_1", channelId: "channel_1", messageId: "m1", emoji: "👍", userId: "viewer_1", assertActive: expect.any(Function),
    })
    expect(harness.addReactionApi).toHaveBeenCalledWith({
      serverId: "server_1", channelId: "channel_1", messageId: "m1", emoji: "🔥", userId: "viewer_1", assertActive: expect.any(Function),
    })
    expect(harness.toggleReactionApi).toHaveBeenCalledOnce()
    harness.actions.onMark("m1")
    expect(harness.toggleMark).toHaveBeenCalledWith("channel_1", "m1", expect.any(Function))
    harness.actions.onPreviewImage({ originalUrl: "image", name: "image.png" })
    harness.actions.onPreviewAttachment({ id: "a1" } as never)
    expect(harness.previewImage).toHaveBeenCalledWith({ originalUrl: "image", name: "image.png" })
    expect(harness.previewAttachment).toHaveBeenCalledWith({ id: "a1" })
    harness.actions.onRetry("m1")
    expect(mocks.dispatch).toHaveBeenCalledWith(
      { kind: "channel", id: "channel_1", serverId: "server_1" },
      { type: "retry", nonce: "nonce_1" },
    )
    expect(harness.runAcceptedIntent).toHaveBeenCalledWith("nonce_1")
    harness.actions.onDismiss("m1")
    expect(mocks.dispatch).toHaveBeenCalledWith(
      { kind: "channel", id: "channel_1", serverId: "server_1" },
      { type: "dismissFailed", nonce: "nonce_1" },
    )
    const dispatchCount = mocks.dispatch.mock.calls.length
    harness.actions.onRetry("missing")
    harness.actions.onDismiss("missing")
    harness.messages.setState(() => [{
      ...harness.messages.get()[0],
      clientNonce: undefined,
    }])
    harness.actions.onRetry("m1")
    harness.actions.onDismiss("m1")
    expect(mocks.dispatch).toHaveBeenCalledTimes(dispatchCount)
    expect(harness.runAcceptedIntent).toHaveBeenCalledOnce()
  })

  it("preserves pin/unpin, thread, copy guards and callbacks", async () => {
    const harness = setup()
    harness.actions.onPin("m1")
    expect(harness.pinMessageMutate).toHaveBeenCalled()
    expect(harness.onOpenPinned).not.toHaveBeenCalled()
    const pinOptions = harness.pinMessageMutate.mock.calls[0][1]
    pinOptions.onSuccess()
    expect(mocks.toast).toHaveBeenCalledWith("Message pinned")
    expect(harness.onOpenPinned).toHaveBeenCalledOnce()
    const pinFailure = new Error("pin failed")
    pinOptions.onError(pinFailure)
    expect(mocks.toastApiError).toHaveBeenCalledWith(pinFailure, "Failed to pin message", expect.any(Function))
    expect(harness.onOpenPinned).toHaveBeenCalledOnce()

    harness.actionContext.setState((state) => ({ ...state, pinnedIds: new Set(["m1"]) }))
    harness.actions.onPin("m1")
    expect(harness.unpinMessageMutate).toHaveBeenCalled()
    expect(harness.onOpenPinned).toHaveBeenCalledOnce()
    const unpinOptions = harness.unpinMessageMutate.mock.calls[0][1]
    unpinOptions.onSuccess()
    expect(mocks.toast).toHaveBeenCalledWith("Message unpinned")
    expect(harness.onOpenPinned).toHaveBeenCalledOnce()
    const unpinFailure = new Error("unpin failed")
    unpinOptions.onError(unpinFailure)
    expect(mocks.toastApiError).toHaveBeenCalledWith(unpinFailure, "Failed to unpin message", expect.any(Function))
    expect(harness.onOpenPinned).toHaveBeenCalledOnce()
    // Rapid duplicate unpin while in-flight must not fire a second DELETE.
    harness.actions.onUnpin("m1")
    expect(harness.unpinMessageMutate).toHaveBeenCalledTimes(1)
    unpinOptions.onSettled()
    // Retrying after settlement succeeds; unpinning an already-unpinned message never calls pinMessageMutate.
    // Synchronous throw from unpinMessageMutate releases the in-flight lock so a retry succeeds.
    harness.unpinMessageMutate.mockImplementationOnce(() => { throw new Error("AbortError") })
    expect(() => harness.actions.onUnpin("m1")).toThrow("AbortError")
    expect(harness.unpinMessageMutate).toHaveBeenCalledTimes(2)
    harness.actions.onUnpin("m1")
    expect(harness.unpinMessageMutate).toHaveBeenCalledTimes(3)
    harness.unpinMessageMutate.mock.calls[2][1].onSettled()
    harness.actionContext.setState((state) => ({ ...state, pinnedIds: new Set() }))
    harness.actions.onUnpin("m1")
    expect(harness.unpinMessageMutate).toHaveBeenCalledTimes(3)
    expect(harness.pinMessageMutate).toHaveBeenCalledTimes(1)

    let resolveThread: (value: { id: string }) => void = () => {}
    harness.createThreadAsync.mockImplementationOnce(() => new Promise((resolve) => {
      resolveThread = resolve
    }))
    const pendingThread = harness.actions.onCreateThread("m1")
    expect(harness.createThreadAsync).toHaveBeenCalledWith({
      serverId: "server_1", channelId: "channel_1", messageId: "m1", name: "hello", assertActive: expect.any(Function),
    })
    const latestOpenThread = vi.fn()
    harness.actionContext.setState((state) => ({ ...state, onOpenThread: latestOpenThread }))
    resolveThread({ id: "thread_1" })
    await pendingThread
    expect(harness.onOpenThread).not.toHaveBeenCalled()
    expect(latestOpenThread).toHaveBeenCalledWith("thread_1")
    const threadFailure = new Error("thread failed")
    harness.createThreadAsync.mockRejectedValueOnce(threadFailure)
    await harness.actions.onCreateThread("m1")
    expect(mocks.toastApiError).toHaveBeenCalledWith(threadFailure, "Failed to create thread", expect.any(Function))
    expect(latestOpenThread).toHaveBeenCalledOnce()

    harness.actions.onCopy("m1")
    await vi.waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("hello")
      expect(mocks.toast).toHaveBeenCalledWith("Copied to clipboard")
    })
    const copyCount = vi.mocked(navigator.clipboard.writeText).mock.calls.length
    await harness.actions.onCopy("missing")
    harness.messages.setState(() => [{
      ...harness.messages.get()[0], content: "",
    }])
    await harness.actions.onCopy("m1")
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(copyCount)

    harness.messages.setState(() => [{
      ...harness.messages.get()[0], content: "hello",
    }])


  })

  it("copies the selected text exactly and retains the full-message fallback", async () => {
    const harness = setup()
    await harness.actions.onCopy("m1", " ell\n")
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(" ell\n")
    await harness.actions.onCopy("m1")
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith("hello")
    const count = vi.mocked(navigator.clipboard.writeText).mock.calls.length
    await harness.actions.onCopy("missing", "selection")
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(count)
  })

  it("reports clipboard denial once with the original view qualification", async () => {
    const harness = setup()
    const failure = new DOMException("Clipboard access denied", "NotAllowedError")
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(failure)

    harness.actions.onCopy("m1")

    await vi.waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith("hello")
      expect(mocks.toast).not.toHaveBeenCalled()
      expect(mocks.toastApiError).toHaveBeenCalledExactlyOnceWith(
        failure,
        "Failed to copy message",
        expect.any(Function),
      )
    })
    const original = mocks.toastApiError.mock.calls[0][2] as (() => void) & { signal: AbortSignal }
    expect(original.signal.aborted).toBe(false)
    expect(() => original()).not.toThrow()
  })

  it("keeps an aborted clipboard write silent", async () => {
    const harness = setup()
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"))

    await harness.actions.onCopy("m1")

    expect(navigator.clipboard.writeText).toHaveBeenCalledExactlyOnceWith("hello")
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(mocks.toastApiError).not.toHaveBeenCalled()
  })

  it("accepts pin and thread completion before navigation handlers are registered", async () => {
    const harness = setup()
    harness.actionContext.setState((state) => ({ ...state, onOpenThread: undefined, onOpenPinned: undefined }))

    harness.actions.onPin("m1")
    expect(() => harness.pinMessageMutate.mock.calls[0][1].onSuccess()).not.toThrow()
    await harness.actions.onCreateThread("m1")

    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith("Message pinned")
    expect(mocks.toastApiError).not.toHaveBeenCalled()
    expect(harness.onOpenThread).not.toHaveBeenCalled()
    expect(harness.onOpenPinned).not.toHaveBeenCalled()

    harness.actionContext.setState((state) => ({ ...state, onOpenThread: harness.onOpenThread, onOpenPinned: harness.onOpenPinned }))
    harness.actions.onPin("m1")
    harness.pinMessageMutate.mock.calls[1][1].onSuccess()
    await harness.actions.onCreateThread("m1")

    expect(harness.onOpenPinned).toHaveBeenCalledOnce()
    expect(harness.onOpenThread).toHaveBeenCalledExactlyOnceWith("thread_1")
  })

  it("reads latest context through one stable action object and exposes delete action", () => {
    const harness = setup()
    const latestReply = vi.fn()
    harness.messages.setState(() => [{
      id: "m2",
      type: "chat",
      authorName: "Latest",
      content: "new",
      createdAt: new Date(1).toISOString(),
    }])
    harness.actionContext.setState((state) => ({ ...state, onOpenThread: latestReply }))
    harness.actions.onReply("m2")
    expect(harness.setReplyTo).toHaveBeenCalledWith({ id: "m2", authorName: "Latest", text: "new" })
    expect(typeof harness.actions.onDelete).toBe("function")
  })

  it("selects the exact reply content for two messages by the same author", () => {
    const harness = setup()
    harness.messages.setState(() => [
      {
        id: "same_author_a",
        type: "chat",
        authorName: "Alice",
        content: "Target A",
        createdAt: new Date(1).toISOString(),
      },
      {
        id: "same_author_b",
        type: "chat",
        authorName: "Alice",
        content: "Target B",
        createdAt: new Date(2).toISOString(),
      },
    ])

    harness.actions.onReply("same_author_a")
    harness.actions.onReply("same_author_b")

    expect(harness.setReplyTo).toHaveBeenNthCalledWith(1, {
      id: "same_author_a",
      authorName: "Alice",
      text: "Target A",
    })
    expect(harness.setReplyTo).toHaveBeenNthCalledWith(2, {
      id: "same_author_b",
      authorName: "Alice",
      text: "Target B",
    })
  })

  it("uses the complete visible reply body for actions without changing it", async () => {
    const harness = setup()
    harness.messages.setState(() => [{
      ...harness.messages.get()[0],
      content: "@Alice Smith\n> quote\n\nbody",
      replyTo: { id: "prior", authorName: "Alice Smith", text: "original" },
    }])

    harness.actions.onReply("m1")
    expect(harness.setReplyTo).toHaveBeenCalledWith({
      id: "m1",
      seq: 4,
      authorId: "viewer_1",
      authorName: "Viewer",
      text: "@Alice Smith quote body",
    })

    await harness.actions.onCopy("m1")
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("@Alice Smith\n> quote\n\nbody")

    await harness.actions.onCreateThread("m1")
    expect(harness.createThreadAsync).toHaveBeenCalledWith(expect.objectContaining({ name: "@Alice Smith quote body" }))
  })

  it("routes text and block quotes to onInsertQuote without mutating setReplyTo and skips failed messages", () => {
    const harness = setup()
    harness.actions.onQuote("m1", "  selected line  ")
    expect(harness.setReplyTo).not.toHaveBeenCalled()
    expect(harness.onInsertQuote).toHaveBeenCalledExactlyOnceWith({
      messageId: "m1",
      kind: "text",
      preview: "selected line",
      quotedText: "selected line",
      sourceSeq: 4,
      sourceChannelId: "channel_1",
    })

    harness.actions.onQuoteBlock("m1", {
      kind: "code",
      preview: "ts · const x = 1",
      quotedText: "```ts\nconst x = 1\n```",
    })
    expect(harness.setReplyTo).not.toHaveBeenCalled()
    expect(harness.onInsertQuote).toHaveBeenNthCalledWith(2, {
      messageId: "m1",
      kind: "code",
      preview: "ts · const x = 1",
      quotedText: "```ts\nconst x = 1\n```",
      sourceSeq: 4,
      sourceChannelId: "channel_1",
    })

    harness.messages.setState(() => [{ ...harness.messages.get()[0]!, failed: true }])
    harness.actions.onQuote("m1", "ignored")
    harness.actions.onQuoteBlock("m1", { kind: "html", preview: "a.html", quotedText: "[HTML preview: a.html]" })
    expect(harness.onInsertQuote).toHaveBeenCalledTimes(2)
  })

  it("emits thread.open error and cancelled outcomes via failAnalyticsTimer instead of dropping failures", async () => {
    const analytics = await import("@/lib/analytics-foundation")
    const failSpy = vi.spyOn(analytics, "failAnalyticsTimer")
    const harness = setup()
    try {
      const apiErr = Object.assign(new Error("server down"), { status: 503 })
      harness.createThreadAsync.mockRejectedValueOnce(apiErr)
      await harness.actions.onCreateThread("m1")
      expect(failSpy).toHaveBeenCalledWith("nav", apiErr, expect.any(Number))

      const abortErr = new DOMException("aborted", "AbortError")
      harness.createThreadAsync.mockRejectedValueOnce(abortErr)
      await harness.actions.onCreateThread("m1")
      expect(failSpy).toHaveBeenCalledWith("nav", abortErr, expect.any(Number))
    } finally {
      failSpy.mockRestore()
      analytics.resetAnalyticsFoundationForTests()
    }
  })

  it("reports localized delete toast on success and error fallback on failure", async () => {
    const harness = await setup()
    harness.deleteMessageAsync.mockResolvedValueOnce(undefined)
    await harness.actions.onDelete("m1")

    const err = new Error("delete failed")
    harness.deleteMessageAsync.mockRejectedValueOnce(err)
    await expect(harness.actions.onDelete("m1")).rejects.toThrow("delete failed")
    const opts = mocks.toastApiError.mock.calls.at(-1)?.[2] as
      | { map?: Record<string, () => string> }
      | undefined
    expect(opts?.map?.system_message_delete_forbidden?.()).toMatch(/System messages/i)
    expect(opts?.map?.message_delete_forbidden?.()).toMatch(/permission to delete/i)
  })
})
