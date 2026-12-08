import { messageReadPageFixture } from "@/test/community-resource-fixtures"
import { createElement, type PropsWithChildren, Suspense, useLayoutEffect } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClientProvider, onlineManager } from "@tanstack/react-query"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { conversationEntryFixture, dmConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { communityKeys } from "@/lib/query-keys"
import { retireCommunityChannelReading } from "@/lib/community-db/sync"
import { ApiError } from "@/lib/errors"
import { COMMUNITY_CONVERSATION_ANCHOR_MISSING } from "@alook/shared"
import { ConversationReadTimeoutError } from "@/lib/community/navigation/conversation-read"
import { useMessages, useDmMessages } from "./use-messages"

const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => load(...args) }))
beforeEach(() => { load.mockReset(); return () => { onlineManager.setOnline(true) } })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function setupRetry() {
  const owner = await createCommunityQueryOwner("viewer", { defaultOptions: { queries: { retryDelay: 0 } } })
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))
  return { ...owner, wrapper }
}

function anchorPacket(anchor: string) {
  const value = conversationEntryFixture()
  return { ...value, selection: { reason: "explicit_anchor" as const, anchorMessageId: anchor },
    messages: [{ ...value.messages[0], id: anchor, content: anchor }] }
}

async function setupAnchor() {
  const owner = await createCommunityQueryOwner()
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))
  return { ...owner, wrapper }
}

const anchorTarget = (anchor: string) => ({ channelId: "c1", serverId: "s1", anchorMessageId: anchor })

function jumpPacket(kind: "channel" | "dm", anchor = "m1", channelId = "c1") {
  const value = kind === "channel" ? conversationEntryFixture() : dmConversationEntryFixture()
  return { ...value, channelId, channel: { ...value.channel, id: channelId },
    access: { ...value.access, channelId }, readState: { ...value.readState, channelId },
    surfaceReceipt: { ...value.surfaceReceipt, channelId }, selection: { reason: "explicit_anchor" as const, anchorMessageId: anchor },
    messages: [{ ...value.messages[0], id: anchor, channelId, content: anchor }], page: { ...value.page, hasMoreNewer: true } }
}

function jumpPage(id: string) {
  return messageReadPageFixture({ messages: [{ ...conversationEntryFixture().messages[0], id, content: id, seq: 8 }], latestSeq: 8, hasMoreOlder: false, hasMoreNewer: false })
}

async function setupJump(kind: "channel" | "dm", anchor = "m1", channelId = "c1") {
  const owner = await createCommunityQueryOwner()
  const serverId = kind === "channel" ? "s1" : null
  const seed = (nextAnchor: string, nextChannelId = "c1") => seedConversationEntry(owner.client, jumpPacket(kind, nextAnchor, nextChannelId), { channelId: nextChannelId, serverId, anchorMessageId: nextAnchor })
  await seed(anchor, channelId)
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))
  const useSurface = kind === "channel" ? (nextAnchor: string, nextChannelId = "c1") => useMessages(nextChannelId, { serverId: "s1", anchorMessageId: nextAnchor }) : (nextAnchor: string, nextChannelId = "c1") => useDmMessages(nextChannelId, { anchorMessageId: nextAnchor })
  return { ...owner, wrapper, seed, useSurface }
}

describe("entry failure and explicit recovery", () => {
  it.each(["channel", "dm"] as const)("keeps a cold %s failure local through remount and recovers with Retry", async kind => {
    const { wrapper } = await setupRetry()
    load.mockRejectedValue(new ApiError("temporary", 503))
    const useSurface = kind === "channel" ? () => useMessages("c1", { serverId: "s1" }) : () => useDmMessages("c1")
    const first = renderHook(useSurface, { wrapper })
    await waitFor(() => expect(first.result.current.initialLoadError).toBeTruthy())
    expect(first.result.current.readSnapshot).toBeNull()
    expect(load).toHaveBeenCalledTimes(kind === "dm" ? 1 : 2)
    first.unmount()
    const returned = renderHook(useSurface, { wrapper })
    expect(returned.result.current.initialLoadError).toBeTruthy()
    await act(async () => { onlineManager.setOnline(false); onlineManager.setOnline(true) })
    expect(load).toHaveBeenCalledTimes(kind === "dm" ? 1 : 2)
    load.mockResolvedValue(kind === "channel" ? conversationEntryFixture() : dmConversationEntryFixture())
    const failedAttempt = returned.result.current.positionEntry
    await act(async () => returned.result.current.retryInitialLoad())
    await waitFor(() => expect(returned.result.current.initialPositionKnown).toBe(true))
    expect(returned.result.current.messages.map(row => row.id)).toEqual(["m1"])
    expect(returned.result.current.readSnapshot?.lastReadMessageId).toBe("m1")
    expect(returned.result.current.positionEntry).not.toBe(failedAttempt)
    expect(returned.result.current.positionDataState).toBe("ready")
    expect(load).toHaveBeenCalledTimes(kind === "dm" ? 2 : 3)
    returned.unmount()
  })

  it.each([false, true])("keeps a confirmed window ready during a failed background read, empty=%s", async empty => {
    const { wrapper } = await setupRetry()
    const packet = conversationEntryFixture()
    if (empty) { packet.messages = []; packet.selection = { reason: "tail", anchorMessageId: null }; packet.readState.lastReadMessageId = null; packet.page.hasMoreOlder = false }
    load.mockResolvedValue(packet)
    const hook = renderHook(() => useMessages("c1", { serverId: "s1" }), { wrapper })
    await waitFor(() => expect(hook.result.current.initialPositionKnown).toBe(true))
    const pointer = hook.result.current.readSnapshot
    const positionEntry = hook.result.current.positionEntry
    load.mockRejectedValue(new ConversationReadTimeoutError())
    await act(async () => { await hook.result.current.refetch() })
    expect(hook.result.current.isLoading).toBe(false)
    expect(hook.result.current.initialLoadError).toBeNull()
    expect(hook.result.current.initialPositionKnown).toBe(true)
    expect(hook.result.current.readSnapshot).toBe(pointer)
    expect(hook.result.current.positionEntry).toBe(positionEntry)
    expect(hook.result.current.positionDataState).toBe(empty ? "empty" : "ready")
    expect(hook.result.current.messages).toHaveLength(empty ? 0 : 1)
    hook.unmount()
  })

  it("binds an explicit Retry to its own result even when a prior valid window remains", async () => {
    const { wrapper } = await setupRetry()
    load.mockResolvedValue(conversationEntryFixture())
    const hook = renderHook(() => useMessages("c1", { serverId: "s1" }), { wrapper })
    await waitFor(() => expect(hook.result.current.positionDataState).toBe("ready"))
    const first = hook.result.current.positionEntry
    let fail!: (error: Error) => void
    load.mockReturnValue(new Promise((_, reject) => { fail = reject }))
    await act(async () => hook.result.current.retryInitialLoad())
    const retry = hook.result.current.positionEntry
    expect(retry).not.toBe(first)
    expect(hook.result.current.positionDataState).toBe("pending")
    await act(async () => fail(new ConversationReadTimeoutError()))
    await waitFor(() => expect(hook.result.current.positionDataState).toBe("error"))
    expect(hook.result.current.messages.map(row => row.id)).toEqual(["m1"])
    expect(hook.result.current.positionEntry).toBe(retry)
    load.mockResolvedValue(messageReadPageFixture({ messages: conversationEntryFixture().messages, latestSeq: 1, hasMoreOlder: false, hasMoreNewer: false }))
    await act(async () => hook.result.current.retryInitialLoad())
    await waitFor(() => expect(hook.result.current.positionDataState).toBe("ready"))
    expect(hook.result.current.positionEntry).not.toBe(retry)
    hook.unmount()
  })

  it("keeps a missing explicit message local while a fallback qualifies the channel", async () => {
    const { wrapper, registry } = await setupRetry()
    load.mockRejectedValueOnce(new ApiError("missing anchor", 404, [COMMUNITY_CONVERSATION_ANCHOR_MISSING])).mockResolvedValue(conversationEntryFixture())
    const hook = renderHook(() => useMessages("c1", { serverId: "s1", anchorMessageId: "gone" }), { wrapper })
    await waitFor(() => expect(hook.result.current.entryCanRead).toBe(true))
    expect(hook.result.current.entryDenied).toBe(false)
    expect(hook.result.current.entryAnchorMissing).toBe(true)
    expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"])
    expect(hook.result.current.readSnapshotFetching).toBe(true)
    expect(registry.collections.channels.has("c1")).toBe(true)
    expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?entry=1&anchor=gone&includeRefs=1", "/api/community/channels/c1/messages?entry=1&window=tail&includeRefs=1"])
    hook.unmount()
  })
})

describe("anchor windows keep native identity and history", () => {
  it("shares one pending entry between two consumers and aborts only when both leave", async () => {
    const { wrapper } = await setupAnchor()
    const request = deferred<ReturnType<typeof anchorPacket>>()
    load.mockReturnValue(request.promise)
    const first = renderHook(() => useMessages("c1", anchorTarget("a")), { wrapper })
    const second = renderHook(() => useMessages("c1", anchorTarget("a")), { wrapper })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    const signal = load.mock.calls[0][1].signal as AbortSignal
    first.unmount()
    expect(signal.aborted).toBe(false)
    await act(async () => request.resolve(anchorPacket("a")))
    await waitFor(() => expect(second.result.current.messages.map(row => row.id)).toEqual(["a"]))
    second.unmount()
  })

  it("keeps simultaneous anchor identities on independent requests and windows", async () => {
    const { wrapper, client } = await setupAnchor()
    const a = deferred<ReturnType<typeof anchorPacket>>(), b = deferred<ReturnType<typeof anchorPacket>>()
    load.mockImplementation((url: string) => new URL(url, "https://example.test").searchParams.get("anchor") === "a" ? a.promise : b.promise)
    const first = renderHook(() => useMessages("c1", anchorTarget("a")), { wrapper })
    const second = renderHook(() => useMessages("c1", anchorTarget("b")), { wrapper })
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    await act(async () => { b.resolve(anchorPacket("b")); a.resolve(anchorPacket("a")) })
    await waitFor(() => expect(first.result.current.messages.map(row => row.id)).toEqual(["a"]))
    expect(second.result.current.messages.map(row => row.id)).toEqual(["b"])
    expect(client.getQueryData(communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "a" }))).not.toBe(client.getQueryData(communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "b" })))
    first.unmount(); second.unmount()
  })

  it("keeps three loaded history pages intact when another explicit anchor opens", async () => {
    const { wrapper, client } = await setupAnchor()
    await seedConversationEntry(client, anchorPacket("a"), anchorTarget("a"))
    const key = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "a" })
    client.setQueryData(key, { pages: ["a", "older-1", "older-2"].map(id => ({ messages: [{ id }], latestSeq: 8, hasMoreNewer: false, hasMoreOlder: false })),
      pageParams: [{ mode: "anchor", anchor: "a" }, { mode: "older", cursor: "one" }, { mode: "older", cursor: "two" }] })
    const history = client.getQueryData(key)
    load.mockResolvedValue(anchorPacket("b"))
    const hook = renderHook(() => useMessages("c1", anchorTarget("b")), { wrapper })
    await waitFor(() => expect(hook.result.current.messages.map(row => row.id)).toEqual(["b"]))
    expect(client.getQueryData(key)).toBe(history)
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
  })

  it("reuses a qualified settled window on return without rewriting its page parameters", async () => {
    const { wrapper, client } = await setupAnchor()
    load.mockResolvedValue(anchorPacket("a"))
    const first = renderHook(() => useMessages("c1", anchorTarget("a")), { wrapper })
    await waitFor(() => expect(first.result.current.initialPositionKnown).toBe(true))
    first.unmount()
    const key = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "a" })
    const before = client.getQueryData(key)
    const returned = renderHook(() => useMessages("c1", anchorTarget("a")), { wrapper })
    expect(returned.result.current.messages.map(row => row.id)).toEqual(["a"])
    expect(client.getQueryData(key)).toBe(before)
    expect(load).toHaveBeenCalledOnce()
    returned.unmount()
  })

  it.each(["resolves", "rejects"] as const)("does not restore evicted content when an old anchor request %s", async outcome => {
    const { wrapper, registry, client } = await setupAnchor()
    const request = deferred<ReturnType<typeof anchorPacket>>()
    load.mockReturnValue(request.promise)
    const hook = renderHook(() => useMessages("c1", anchorTarget("a")), { wrapper })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    await act(async () => {
      retireCommunityChannelReading(registry, "c1", { reason: "read-denied", serverId: "s1" })
      hook.unmount()
      if (outcome === "resolves") request.resolve(anchorPacket("a"))
      else request.reject(new Error("old request"))
    })
    expect(registry.collections.messages.has("a")).toBe(false)
    expect(client.getQueryData(communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "a" }))).toBeUndefined()
  })
})

describe("Jump to present preserves native history", () => {
  it.each(["channel", "dm"] as const)("joins repeated pending clicks and commits one successful %s tail", async kind => {
    const { wrapper, useSurface, client } = await setupJump(kind)
    const request = deferred<ReturnType<typeof jumpPage>>()
    load.mockReturnValue(request.promise)
    const hook = renderHook(() => useSurface("m1"), { wrapper })
    await waitFor(() => expect(hook.result.current.messages.map(row => row.id)).toEqual(["m1"]))
    const key = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "m1" })
    const history = client.getQueryData(key)
    await act(async () => { hook.result.current.jumpToPresent(); hook.result.current.jumpToPresent() })
    expect(load).toHaveBeenCalledOnce()
    expect(hook.result.current.messages.map(row => row.id)).toEqual(["m1"])
    expect(hook.result.current.isFetchingNewer).toBe(true)
    expect(hook.result.current.presentPending).toBe(true)
    expect(hook.result.current.presentError).toBeNull()
    await act(async () => request.resolve(jumpPage("newest")))
    await waitFor(() => expect(hook.result.current.messages.map(row => row.id)).toEqual(["newest"]))
    expect(hook.result.current.presentVersion).toBe(1)
    expect(hook.result.current.presentPending).toBe(false)
    expect(hook.result.current.presentError).toBeNull()
    expect(client.getQueryData(key)).toBe(history)
    expect(hook.result.current.readSnapshot?.lastReadMessageId).toBe("m1")
    hook.unmount()
  })

  it("retains the anchored window after failure and allows a fresh attempt", async () => {
    const { wrapper, useSurface } = await setupJump("channel")
    load.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(jumpPage("newest"))
    const hook = renderHook(() => useSurface("m1"), { wrapper })
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
    await act(async () => hook.result.current.jumpToPresent())
    await waitFor(() => expect(hook.result.current.isFetchingNewer).toBe(false))
    expect(hook.result.current.messages.map(row => row.id)).toEqual(["m1"])
    expect(hook.result.current.presentVersion).toBe(0)
    expect(hook.result.current.presentError?.message).toBe("offline")
    await act(async () => hook.result.current.jumpToPresent())
    await waitFor(() => expect(hook.result.current.messages.map(row => row.id)).toEqual(["newest"]))
    expect(load).toHaveBeenCalledTimes(2)
    expect(hook.result.current.presentError).toBeNull()
    hook.unmount()
  })

  it("resets a present selection when the explicit anchor changes", async () => {
    const { wrapper, useSurface, seed } = await setupJump("channel")
    await seed("other")
    load.mockResolvedValue(jumpPage("newest"))
    const hook = renderHook(({ anchor }) => useSurface(anchor), { wrapper, initialProps: { anchor: "m1" } })
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
    await act(async () => hook.result.current.jumpToPresent())
    await waitFor(() => expect(hook.result.current.presentVersion).toBe(1))
    hook.rerender({ anchor: "other" })
    await waitFor(() => expect(hook.result.current.messages.map(row => row.id)).toEqual(["other"]))
    expect(hook.result.current.presentVersion).toBe(0)
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
  })

  it("drops the old override across A to B to A and rejects the old target completion", async () => {
    const { wrapper, useSurface, seed } = await setupJump("channel")
    await seed("b1", "c2")
    const request = deferred<ReturnType<typeof jumpPage>>()
    load.mockReturnValue(request.promise)
    const hook = renderHook(({ id, anchor }) => useSurface(anchor, id), { wrapper, initialProps: { id: "c1", anchor: "m1" } })
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
    await act(async () => hook.result.current.jumpToPresent())
    hook.rerender({ id: "c2", anchor: "b1" })
    await act(async () => request.resolve(jumpPage("old-completion")))
    await waitFor(() => expect(hook.result.current.messages.map(row => row.id)).toEqual(["b1"]))
    expect(hook.result.current.presentVersion).toBe(0)
    hook.rerender({ id: "c1", anchor: "m1" })
    await waitFor(() => expect(hook.result.current.messages.map(row => row.id)).toEqual(["m1"]))
    expect(hook.result.current.presentVersion).toBe(0)
    hook.unmount()
  })

  it.each(["channel", "dm"] as const)("does not let an uncommitted %s target steal the committed window", async kind => {
    const { wrapper: Wrapper, useSurface, seed } = await setupJump(kind)
    await seed("b1", "c2")
    const commits: string[][] = []
    const blocker = new Promise<never>(() => {})
    function Capture({ id, anchor, suspend }: { id: string; anchor: string; suspend: boolean }) {
      const value = useSurface(anchor, id)
      const signature = value.messages.map(row => row.id).join(",")
      useLayoutEffect(() => { commits.push(signature ? signature.split(",") : []) }, [signature])
      if (suspend) throw blocker
      return null
    }
    const tree = (id: string, anchor: string, suspend: boolean) => createElement(Wrapper, null, createElement(Suspense, { fallback: null }, createElement(Capture, { id, anchor, suspend })))
    const view = render(tree("c1", "m1", false))
    await waitFor(() => expect(commits.at(-1)).toEqual(["m1"]))
    view.rerender(tree("c2", "b1", true))
    expect(commits.at(-1)).toEqual(["m1"])
    view.rerender(tree("c1", "m1", false))
    expect(commits.at(-1)).toEqual(["m1"])
    expect(load).not.toHaveBeenCalled()
    view.unmount()
  })
})
