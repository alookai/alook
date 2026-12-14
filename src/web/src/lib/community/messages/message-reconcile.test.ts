import { messageReadPageFixture } from "@/test/community-resource-fixtures"
import { dmListRowFixture, messageSeedFixture, profileResourceFixture, serverDirectoryFixture } from "@/test/community-resource-fixtures"
import { COMMUNITY_CONVERSATION_ANCHOR_MISSING } from "@alook/shared"
import { captureCommunityLiveSnapshotToken, ingestDms, ingestMessages, ingestServerDetail, publishCommunityMessages, retireCommunityChannelReading } from "@/lib/community-db/sync"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { messageWindowPage, type MessagesPage } from "@/lib/community/models/message"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  CancelledError,
  InfiniteQueryObserver,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityWsStore } from "@/stores/community/ws"
import { ApiError } from "@/lib/errors"
import { CONVERSATION_READ_TIMEOUT_MS, ConversationReadTimeoutError } from "@/lib/community/navigation/conversation-read"
import { messageWindowOptions, viewportFillFetchMeta, type InitialMessageWindow } from "@/lib/community/messages/message-window"
import {
  appendContiguousTailMessageToWindow,
  cancelMessageRepairs,
  isFailedMessageRepair,
  mergeContiguousTailMessagesIntoPage,
  messageReconcileOptions,
  reconcileFocusedMessageQueries,
  retryFailedMessageRepairs,
  reconcileWindow,
  scheduleFocusedMessageGapRepair,
} from "@/lib/community/messages/message-reconcile"

const apiFetchMock = vi.hoisted(() => vi.fn())
const captureCommunityLiveSnapshotTokenMock = vi.hoisted(() => vi.fn())
const publishCommunityMessagesMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

vi.mock("@/lib/community-db/sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/sync")>()
  captureCommunityLiveSnapshotTokenMock.mockImplementation(actual.captureCommunityLiveSnapshotToken)
  publishCommunityMessagesMock.mockImplementation(actual.publishCommunityMessages)
  return {
  ...actual,
  captureCommunityLiveSnapshotToken: (...args: unknown[]) => (
    captureCommunityLiveSnapshotTokenMock(...args)
  ),
  publishCommunityMessages: (...args: unknown[]) => publishCommunityMessagesMock(...args),
  }
})

function seedActiveQuery(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  initialWindow: InitialMessageWindow = { mode: "newest" },
) {
  const data = {
    pages: [
      {
        messages: [{
          id: "m_2",
          type: "chat",
          seq: 2,
          createdAt: "2026-08-15T00:00:02.000Z",
        }],
        hasMore: true,
        cursor: "older-2",
        latestSeq: 2,
      },
      {
        messages: [{
          id: "m_1",
          type: "chat",
          seq: 1,
          createdAt: "2026-08-15T00:00:01.000Z",
        }],
        hasMore: false,
        latestSeq: 2,
      },
    ],
    pageParams: [
      initialWindow,
      { mode: "older", cursor: "older-2" },
    ],
  }
  queryClient.setQueryData(queryKey, { ...data, pages: data.pages.map((page) => messageWindowPage(page as MessagesPage)) })
  const queryFn = vi.fn(async () => ({ stale: true }))
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn,
    staleTime: Infinity,
  })
  return { queryFn, unsubscribe: observer.subscribe(() => undefined) }
}

function seedEmptyActiveQuery(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
) {
  queryClient.setQueryData(queryKey, {
    pages: [{
      messages: [],
      hasMore: false,
      latestSeq: 0,
    }],
    pageParams: [{ mode: "newest" }],
  })
  const queryFn = vi.fn(async () => ({ stale: true }))
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn,
    staleTime: Infinity,
  })
  return { queryFn, unsubscribe: observer.subscribe(() => undefined) }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  captureCommunityLiveSnapshotTokenMock.mockClear()
  publishCommunityMessagesMock.mockClear()
})

describe("focused message reconnect catch-up", () => {
  it("rejects an inactive window without a live entry owner", async () => {
    const { client } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("inactive")
    const { unsubscribe } = seedActiveQuery(client, key)
    unsubscribe()
    const before = client.getQueryData(key)
    await reconcileWindow(client, { kind: "channel", scopeId: "inactive" }, key)
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(client.getQueryData(key)).toBe(before)
  })

  it("lets an active message observer retain shared work after its entry owner retires", async () => {
    const { client, registry } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("handoff")
    seedActiveQuery(client, key).unsubscribe()
    const parentKey = ["entry-owner"]
    client.setQueryData(parentKey, true)
    const parent = new QueryObserver(client, { queryKey: parentKey, queryFn: async () => true, staleTime: Infinity })
    const stopParent = parent.subscribe(() => undefined)
    const controller = new AbortController()
    let signal: AbortSignal | undefined
    let release!: (value: unknown) => void
    apiFetchMock.mockImplementation((_url: string, request: { signal: AbortSignal }) => {
      signal = request.signal
      return new Promise((resolve) => { release = resolve })
    })
    const repair = reconcileWindow(client, { kind: "channel", scopeId: "handoff" }, key, 0, undefined, {
      query: client.getQueryCache().find({ queryKey: parentKey, exact: true })!, signal: controller.signal,
    })
    await vi.waitFor(() => expect(signal).toBeDefined())
    const observer = new QueryObserver(client, { queryKey: key, queryFn: async () => undefined, staleTime: Infinity })
    const stopWindow = observer.subscribe(() => undefined)
    controller.abort()
    stopParent()
    expect(signal?.aborted).toBe(false)
    release(messageReadPageFixture({ messages: messageSeedFixture("handoff", [{ id: "m_2", seq: 2, content: "owned by window" }]), latestSeq: 2 }))
    await repair
    expect(registry.collections.messages.get("m_2")?.content).toBe("owned by window")
    stopWindow()
  })

  it.each([0, 500, 502, 503, 504, "deadline"] as const)("retries transient %s through the existing Query and publishes canonical content", async (failure) => {
    const { client, registry } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("retry")
    const { unsubscribe } = seedActiveQuery(client, key)
    apiFetchMock.mockRejectedValueOnce(failure === "deadline" ? new ConversationReadTimeoutError() : new ApiError("temporary", failure))
      .mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture("retry", [{ id: "m_2", seq: 2, content: "refreshed" }]), latestSeq: 2 }))
    await client.query({ ...messageReconcileOptions(client, { kind: "channel", scopeId: "retry" }, key), retryDelay: 0 })
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(registry.collections.messages.get("m_2")?.content).toBe("refreshed")
    unsubscribe()
  })

  it("exhausts after two retries, keeps cached pages and lets the same repair entry recover", async () => {
    const { client, registry } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("exhausted")
    const { unsubscribe } = seedActiveQuery(client, key)
    const before = client.getQueryData(key)
    apiFetchMock.mockRejectedValue(new ApiError("unavailable", 503))
    await expect(client.query({ ...messageReconcileOptions(client, { kind: "channel", scopeId: "exhausted" }, key), retryDelay: 0 })).rejects.toThrow("unavailable")
    expect(apiFetchMock).toHaveBeenCalledTimes(3)
    expect(client.getQueryData(key)).toBe(before)
    const repair = client.getQueryCache().find({ queryKey: [...key, "reconcile"], exact: true })!
    expect(isFailedMessageRepair(client, repair)).toBe(true)
    apiFetchMock.mockResolvedValue(messageReadPageFixture({ messages: messageSeedFixture("exhausted", [{ id: "m_2", seq: 2, content: "recovered" }]), latestSeq: 2 }))
    await retryFailedMessageRepairs(client)
    expect(apiFetchMock).toHaveBeenCalledTimes(4)
    expect(registry.collections.messages.get("m_2")?.content).toBe("recovered")
    expect(isFailedMessageRepair(client, repair)).toBe(false)
    unsubscribe()
  })

  it("keeps one-page repair cursors usable by the real subsequent newer-page fetch", async () => {
    const { client, registry } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("scroll-newer")
    const { unsubscribe } = seedActiveQuery(client, key)
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture("scroll-newer", [{ id: "m_2", seq: 2 }]), latestSeq: 100 }))
      .mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture("scroll-newer", [{ id: "m_3", seq: 3, createdAt: "2026-08-15T00:00:03.000Z" }]), latestSeq: 100, hasMoreNewer: true, newerCursor: "next-page" }))
      .mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture("scroll-newer", [{ id: "m_4", seq: 4, content: "from scroll" }]), latestSeq: 100, hasMoreNewer: true, newerCursor: "later-page" }))
    await reconcileFocusedMessageQueries(client, "channel", "scroll-newer")
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    const observer = new InfiniteQueryObserver(client, {
      ...messageWindowOptions(client, "scroll-newer", { mode: "newest" }), queryKey: key, staleTime: Infinity,
    })
    const stop = observer.subscribe(() => undefined)
    await observer.fetchPreviousPage()
    expect(apiFetchMock).toHaveBeenCalledTimes(3)
    expect(apiFetchMock.mock.calls[2][0]).toBe("/api/community/channels/scroll-newer/messages?since=next-page&includeRefs=1")
    expect(registry.collections.messages.get("m_4")?.content).toBe("from scroll")
    expect(client.getQueryData<{ pages: unknown[]; pageParams: unknown[] }>(key)?.pageParams).toEqual([
      { mode: "newer", cursor: "next-page" }, { mode: "newest" }, { mode: "older", cursor: "older-2" },
    ])
    stop(); unsubscribe()
  })

  it.each([400, 401, 429, 501, "unknown", "abort"] as const)("does not automatically retry terminal %s", async (failure) => {
    const { client } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("terminal")
    const { unsubscribe } = seedActiveQuery(client, key)
    const error = failure === "unknown" ? new Error("unknown") : failure === "abort" ? new DOMException("retired", "AbortError") : new ApiError("terminal", failure)
    apiFetchMock.mockRejectedValue(error)
    await expect(client.query({ ...messageReconcileOptions(client, { kind: "channel", scopeId: "terminal" }, key), retryDelay: 0 })).rejects.toBe(error)
    expect(apiFetchMock).toHaveBeenCalledOnce()
    unsubscribe()
  })

  it("bounds hung HTTP attempts with the existing deadline and aborts every request", async () => {
    const { client } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("hung")
    const { unsubscribe } = seedActiveQuery(client, key)
    const before = client.getQueryData(key)
    const signals: AbortSignal[] = []
    apiFetchMock.mockImplementation((_url: string, options: { signal: AbortSignal }) => {
      signals.push(options.signal)
      return new Promise(() => undefined)
    })
    vi.useFakeTimers()
    try {
      const result = client.query({ ...messageReconcileOptions(client, { kind: "channel", scopeId: "hung" }, key), retryDelay: 0 }).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(CONVERSATION_READ_TIMEOUT_MS * 3 + 10)
      expect(await result).toBeInstanceOf(ConversationReadTimeoutError)
      expect(signals).toHaveLength(3)
      expect(signals.every((signal) => signal.aborted)).toBe(true)
      expect(client.getQueryData(key)).toBe(before)
    } finally { vi.useRealTimers(); unsubscribe() }
  })

  it.each(["background", "window"] as const)("cancels pending retry on %s retirement and starts a fresh repair later", async (reason) => {
    const { client } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("cancelled")
    const first = seedActiveQuery(client, key)
    apiFetchMock.mockRejectedValue(new ApiError("offline", 0))
    vi.useFakeTimers()
    try {
      const result = reconcileFocusedMessageQueries(client, "channel", "cancelled")
      await vi.advanceTimersByTimeAsync(1)
      expect(apiFetchMock).toHaveBeenCalledOnce()
      if (reason === "window") first.unsubscribe()
      await cancelMessageRepairs(client, reason === "window")
      await result
      await vi.advanceTimersByTimeAsync(10_000)
      expect(apiFetchMock).toHaveBeenCalledOnce()
      const next = reason === "window" ? seedActiveQuery(client, key) : first
      apiFetchMock.mockResolvedValue(messageReadPageFixture({ messages: messageSeedFixture("cancelled", []), latestSeq: 2 }))
      await reconcileFocusedMessageQueries(client, "channel", "cancelled")
      expect(apiFetchMock).toHaveBeenCalledTimes(2)
      next.unsubscribe()
    } finally { vi.useRealTimers(); first.unsubscribe() }
  })

  it("short-circuits cancelMessageRepairs in O(1) with zero cancelQueries or QueryCache scans when no repair is active", async () => {
    const { client } = await createCommunityQueryOwner("a")
    const cancelSpy = vi.spyOn(client, "cancelQueries")
    const getAllSpy = vi.spyOn(client.getQueryCache(), "getAll")
    await cancelMessageRepairs(client, true)
    await cancelMessageRepairs(client, false)
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(getAllSpy).not.toHaveBeenCalled()
  })

  it.each(["account", "parent", "replacement"] as const)("drops old reconnect data after %s changes", async (change) => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("child")
    const { unsubscribe } = seedActiveQuery(queryClient, key)
    let release!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const result = reconcileFocusedMessageQueries(queryClient, "channel", "child")
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    const state = getCommunityRuntime(queryClient).ws.get()
    if (change === "account") {
      getCommunityRuntime(queryClient).ws.actions.activateProfileAccount("b")
      getCommunityRuntime(queryClient).ws.actions.activateProfileAccount("a")
    } else if (change === "parent") getCommunityRuntime(queryClient).ws.actions.revokeChannelAccess("server", "parent")
    else {
      queryClient.removeQueries({ queryKey: key, exact: true })
      queryClient.setQueryData(key, { pages: [{ messages: [{ id: "new-account-message" }] }], pageParams: [] })
    }
    const expected = queryClient.getQueryData(key)
    release(messageReadPageFixture({ messages: messageSeedFixture("child", [{ id: "old-reconnect-message" }]), latestSeq: 2, hasMore: false }))
    await result
    expect(queryClient.getQueryData(key)).toBe(expected)
    unsubscribe()
    queryClient.clear()
  })

  it.each(["channel", "dm"] as const)("shares in-flight %s window work across foreground, reconnect and gap repair", async (kind) => {
    const { client: client } = await createCommunityQueryOwner("a")
    const key = kind === "channel" ? communityKeys.channelMessages("shared") : communityKeys.dmMessages("shared")
    const { unsubscribe } = seedActiveQuery(client, key)
    let release!: (page: unknown) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const cancel = vi.spyOn(client, "cancelQueries")
    const first = reconcileFocusedMessageQueries(client, kind, "shared")
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    const reconnect = reconcileFocusedMessageQueries(client, kind, "shared")
    const gap = scheduleFocusedMessageGapRepair(client, { kind, scopeId: "shared" }, 5)
    expect(client.getQueryCache().find({ queryKey: [...key, "reconcile"], exact: true })?.state.fetchStatus).toBe("fetching")
    expect(cancel).toHaveBeenCalledOnce()
    expect(apiFetchMock).toHaveBeenCalledOnce()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture("shared", [3, 4, 5].map((seq) => ({ id: `m_${seq}`, seq, createdAt: `2026-08-15T00:00:0${seq}.000Z` }))), latestSeq: 5, hasMoreNewer: false }))
    release(messageReadPageFixture({ messages: messageSeedFixture("shared", []), latestSeq: 2, hasMore: false }))
    await Promise.all([first, reconnect, gap])
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)?.pages.flatMap((page) => page.messages.map((message) => message.id))).toEqual(["m_2", "m_3", "m_4", "m_5", "m_1"])
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture("shared", []), latestSeq: 5, hasMore: false }))
    await reconcileFocusedMessageQueries(client, kind, "shared")
    expect(apiFetchMock).toHaveBeenCalledTimes(3)
    unsubscribe()
    client.clear()
  })

  it("keeps an active history anchor outside the first authentication read", async () => {
    const { client } = await createCommunityQueryOwner("a")
    const scopeId = "initial-focus"
    const newestKey = communityKeys.channelMessages(scopeId)
    const anchor = { mode: "anchor", anchor: "m_2" } as const
    const historyKey = communityKeys.channelMessagesWindow(scopeId, anchor)
    const newest = seedActiveQuery(client, newestKey)
    const history = seedActiveQuery(client, historyKey, anchor)
    const originalHistory = client.getQueryData(historyKey)
    apiFetchMock.mockResolvedValue(messageReadPageFixture({ messages: [], latestSeq: 2, hasMore: false }))

    try {
      await reconcileFocusedMessageQueries(client, "channel", scopeId, undefined, "newest")
      expect(apiFetchMock.mock.calls.map(([url]) => url)).toEqual([`/api/community/channels/${scopeId}/messages?includeRefs=1`])
      expect(client.getQueryData(historyKey)).toBe(originalHistory)

      await reconcileFocusedMessageQueries(client, "channel", scopeId)
      expect(apiFetchMock.mock.calls.map(([url]) => url)).toContain(`/api/community/channels/${scopeId}/messages?anchor=m_2&includeRefs=1`)
    } finally {
      newest.unsubscribe()
      history.unsubscribe()
      client.clear()
    }
  })

  it("lets an in-flight older page settle during initial authentication reconcile without aborting or replaying it", async () => {
    const { client } = await createCommunityQueryOwner("a")
    const key = communityKeys.dmMessages("dm_initial_older")
    let olderCalls = 0
    const olderSignals: AbortSignal[] = []
    let releaseOlder!: (page: ReturnType<typeof messageReadPageFixture>) => void
    const newest = messageReadPageFixture({
      messages: messageSeedFixture("dm_initial_older", [{ id: "m_2", seq: 2, createdAt: "2026-08-15T00:00:02.000Z" }]),
      latestSeq: 2,
      hasMore: true,
      cursor: "older-2",
    })
    const observer = new InfiniteQueryObserver(client, {
      queryKey: key,
      queryFn: async ({ pageParam, signal }) => {
        if (pageParam.mode === "newest") return newest
        olderCalls += 1
        olderSignals.push(signal)
        return new Promise<ReturnType<typeof messageReadPageFixture>>((resolve) => {
          releaseOlder = resolve
        })
      },
      initialPageParam: { mode: "newest" as const },
      getNextPageParam: (last) => last.hasMore ? { mode: "older" as const } : undefined,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true))
      const pendingOlder = observer.fetchNextPage()
      await vi.waitFor(() => expect(olderCalls).toBe(1))
      apiFetchMock.mockResolvedValueOnce(newest)
      const initialAuth = reconcileFocusedMessageQueries(client, "dm", "dm_initial_older", undefined, "newest")
      await Promise.resolve()
      expect(olderSignals[0]?.aborted).toBe(false)
      releaseOlder(messageReadPageFixture({
        messages: messageSeedFixture("dm_initial_older", [{ id: "m_1", seq: 1, createdAt: "2026-08-15T00:00:01.000Z" }]),
        latestSeq: 2,
        hasMore: false,
      }))
      await Promise.all([pendingOlder, initialAuth])
      expect(olderSignals[0]?.aborted).toBe(false)
      expect(olderCalls).toBe(1)
      expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)?.pages.flatMap((page) => page.messages.map((message) => message.id))).toEqual(["m_2", "m_1"])
    } finally {
      unsubscribe()
      client.clear()
    }
  })

  it("propagates one shared non-cancellation failure to both callers and retains a usable retry", async () => {
    const { client, registry } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("shared-failure")
    const { unsubscribe } = seedActiveQuery(client, key)
    const before = client.getQueryData(key)
    const error = new Error("shared read failed")
    let reject!: (reason: unknown) => void
    apiFetchMock.mockReturnValueOnce(new Promise((_, rejectPromise) => { reject = rejectPromise }))
    const first = reconcileWindow(client, { kind: "channel", scopeId: "shared-failure" }, key)
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    const shared = reconcileWindow(client, { kind: "channel", scopeId: "shared-failure" }, key)
    const settled = Promise.allSettled([first, shared])
    reject(error)
    for (const result of await settled) {
      expect(result.status).toBe("rejected")
      if (result.status === "rejected") expect(result.reason).toBe(error)
    }
    expect(apiFetchMock).toHaveBeenCalledOnce()
    expect(client.getQueryData(key)).toBe(before)
    const repair = client.getQueryCache().find({ queryKey: [...key, "reconcile"], exact: true })!
    expect(isFailedMessageRepair(client, repair)).toBe(true)
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture("shared-failure", [{ id: "m_2", seq: 2, content: "retry recovered" }]), latestSeq: 2 }))
    await retryFailedMessageRepairs(client)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(registry.collections.messages.get("m_2")?.content).toBe("retry recovered")
    expect(isFailedMessageRepair(client, repair)).toBe(false)
    unsubscribe()
  })

  it("refreshes a completed query variant when another variant still holds the scope owner", async () => {
    const { client: client } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("variants")
    const taggedKey = communityKeys.channelMessagesWindow("variants", { mode: "newest" }, "selected")
    const subscriptions = [seedActiveQuery(client, key), seedActiveQuery(client, taggedKey)]
    let releaseTagged!: (page: unknown) => void
    const tagged = new Promise((resolve) => { releaseTagged = resolve })
    const fresh = messageReadPageFixture({ messages: messageSeedFixture("variants", [3, 4, 5].map((seq) => ({ id: `m_${seq}`, seq, createdAt: `2026-08-15T00:00:0${seq}.000Z` }))), latestSeq: 5, hasMoreNewer: false })
    apiFetchMock.mockImplementation((url: string) => {
      if (url.includes("since=")) return Promise.resolve(fresh)
      if (url.includes("tag=")) return tagged
      return Promise.resolve(messageReadPageFixture({ messages: messageSeedFixture("variants", []), latestSeq: apiFetchMock.mock.calls.length > 2 ? 5 : 2, hasMore: false }))
    })
    const first = reconcileFocusedMessageQueries(client, "channel", "variants")
    await vi.waitFor(() => expect(publishCommunityMessagesMock).toHaveBeenCalledOnce())
    const gap = scheduleFocusedMessageGapRepair(client, { kind: "channel", scopeId: "variants" }, 5)
    await vi.waitFor(() => expect(publishCommunityMessagesMock).toHaveBeenCalledTimes(2))
    releaseTagged(messageReadPageFixture({ messages: messageSeedFixture("variants", []), latestSeq: 2, hasMore: false }))
    await Promise.all([first, gap])
    for (const queryKey of [key, taggedKey]) {
      expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(queryKey)?.pages.flatMap((page) => page.messages.map((message) => message.id))).toEqual(["m_2", "m_3", "m_4", "m_5", "m_1"])
    }
    expect(apiFetchMock.mock.calls.filter(([url]) => String(url).includes("tag=") && !String(url).includes("since="))).toHaveLength(1)
    for (const subscription of subscriptions) subscription.unsubscribe()
    client.clear()
  })

  it.each(["account", "permission", "replacement"] as const)("does not share an old repair after %s changes or let its cleanup remove the new owner", async (change) => {
    const { client: client } = await createCommunityQueryOwner("a")
    getCommunityRuntime(client).ws.actions.activateProfileAccount("a")
    const key = communityKeys.channelMessages("changed")
    const subscriptions = [seedActiveQuery(client, key).unsubscribe]
    let rejectOld!: (reason: unknown) => void
    let releaseNew!: (page: unknown) => void
    apiFetchMock.mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject }))
    const first = reconcileFocusedMessageQueries(client, "channel", "changed")
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    if (change === "account") getCommunityRuntime(client).ws.actions.activateProfileAccount("b")
    else if (change === "permission") {
      getCommunityRuntime(client).ws.actions.revokeChannelAccess("server", "changed")
      getCommunityRuntime(client).ws.actions.rememberChannelAccess("server", "changed")
    } else {
      client.removeQueries({ queryKey: key, exact: true })
      subscriptions.push(seedActiveQuery(client, key).unsubscribe)
    }
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { releaseNew = resolve }))
    const second = reconcileFocusedMessageQueries(client, "channel", "changed")
    expect(second).not.toBe(first)
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    rejectOld(new ApiError("old denial", 403))
    await first
    expect(client.getQueryData(key)).toBeDefined()
    const shared = reconcileFocusedMessageQueries(client, "channel", "changed")
    expect(scheduleFocusedMessageGapRepair(client, { kind: "channel", scopeId: "changed" }, 5)).not.toBeNull()
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture("changed", []), latestSeq: 5, hasMoreNewer: false }))
    releaseNew(messageReadPageFixture({ messages: messageSeedFixture("changed", [{ id: "m_2", content: "current", seq: 2, createdAt: "2026-08-15T00:00:02.000Z" }]), latestSeq: 2, hasMore: false }))
    await Promise.all([second, shared])
    expect(publishCommunityMessagesMock).toHaveBeenCalledOnce()
    expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)?.pages[0].messages[0].id).toBe("m_2")
    expect(getCommunityDbRegistry(client)?.collections.messages.get("m_2")?.content).toBe("current")
    for (const unsubscribe of subscriptions) unsubscribe()
    client.clear()
  })

  it("does not repair exact-next, duplicate, or out-of-order frames", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_contiguous")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)

    expect(scheduleFocusedMessageGapRepair(
      queryClient,
      { kind: "channel", scopeId: "ch_contiguous", serverId: "s1" },
      3,
    )).toBeNull()
    expect(scheduleFocusedMessageGapRepair(
      queryClient,
      { kind: "channel", scopeId: "ch_contiguous", serverId: "s1" },
      2,
    )).toBeNull()
    expect(scheduleFocusedMessageGapRepair(
      queryClient,
      { kind: "channel", scopeId: "ch_contiguous", serverId: "s1" },
      1,
    )).toBeNull()
    expect(apiFetchMock).not.toHaveBeenCalled()
    unsubscribe()
  })

  it("coalesces simultaneous gap frames onto one focused catch-up", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_gap")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    const setQueryDataSpy = vi.spyOn(queryClient, "setQueryData")
    apiFetchMock
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_gap", [{
          id: "m_2",
          type: "chat",
          seq: 2,
          createdAt: "2026-08-15T00:00:02.000Z",
        }]),
        latestSeq: 6,
        hasMore: false,
      }))
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_gap", [3, 4, 5, 6].map((seq) => ({
          id: `m_${seq}`,
          type: "chat",
          seq,
          createdAt: `2026-08-15T00:00:0${seq}.000Z`,
        }))),
        latestSeq: 6,
        hasMoreNewer: false,
      }))

    const first = scheduleFocusedMessageGapRepair(
      queryClient,
      { kind: "channel", scopeId: "ch_gap", serverId: "s1" },
      5,
    )
    const second = scheduleFocusedMessageGapRepair(
      queryClient,
      { kind: "channel", scopeId: "ch_gap", serverId: "s1" },
      6,
    )
    expect(first).not.toBeNull()
    expect(queryClient.getQueryCache().find({ queryKey: [...queryKey, "reconcile"], exact: true })?.state.fetchStatus).toBe("fetching")
    await first
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(captureCommunityLiveSnapshotTokenMock).toHaveBeenCalledWith(queryClient, "ch_gap")
    expect(publishCommunityMessagesMock).toHaveBeenCalledWith(queryClient, {
      profiles: expect.arrayContaining([expect.objectContaining({ id: "viewer", discriminator: "0042", avatar: null, avatarVersion: 0 })]),
      channelId: "ch_gap",
      relatedMessages: [],
      messages: expect.arrayContaining([
        expect.objectContaining({ id: "m_2" }),
        expect.objectContaining({ id: "m_3" }),
        expect.objectContaining({ id: "m_6" }),
      ]),
      proof: { token: expect.objectContaining({ queryClient }), signal: expect.any(AbortSignal) },
    })
    expect(captureCommunityLiveSnapshotTokenMock.mock.invocationCallOrder[0])
      .toBeLessThan(apiFetchMock.mock.invocationCallOrder[0]!)
    expect(publishCommunityMessagesMock.mock.invocationCallOrder[0])
      .toBeLessThan(setQueryDataSpy.mock.invocationCallOrder[setQueryDataSpy.mock.calls.findIndex(([key]) => JSON.stringify(key) === JSON.stringify(queryKey))]!)
    unsubscribe()
  })

  it("does not mistake a page latestSeq watermark for a locally cached row", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.dmMessages("dm_gap")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    queryClient.setQueryData<any>(queryKey, (current: any) => ({
      ...current,
      pages: current.pages.map((page: any) => ({ ...page, latestSeq: 99 })),
    }))
    apiFetchMock.mockResolvedValue(messageReadPageFixture({
      messages: [],
      latestSeq: 2,
      hasMore: false,
    }))

    const repair = scheduleFocusedMessageGapRepair(
      queryClient,
      { kind: "dm", scopeId: "dm_gap" },
      5,
    )
    expect(repair).not.toBeNull()
    await repair
    expect(apiFetchMock).toHaveBeenCalled()
    unsubscribe()
  })

  it("keeps the painted message cache visible while reconnect reconciliation is in flight", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_visible")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    let resolveRefresh!: (page: {
      messages: Array<Record<string, unknown>>
      hasMore: boolean
      cursor: string
      latestSeq: number
    }) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => {
      resolveRefresh = resolve
    }))

    const reconciliation = reconcileFocusedMessageQueries(
      queryClient,
      "channel",
      "ch_visible",
    )
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())

    expect(queryClient.getQueryData<{
      pages: Array<{ messages: Array<{ id: string }> }>
    }>(queryKey)?.pages.flatMap((page) => page.messages.map((message) => message.id))).toEqual([
      "m_2",
      "m_1",
    ])

    resolveRefresh(messageReadPageFixture({
      messages: messageSeedFixture("ch_visible", [{
        id: "m_2",
        type: "chat",
        seq: 2,
        createdAt: "2026-08-15T00:00:02.000Z",
      }]),
      hasMore: true,
      cursor: "older-2",
      latestSeq: 2,
    }))
    await reconciliation
    unsubscribe()
  })

  it("evicts a focused scope only after an authoritative access denial", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_denied")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    apiFetchMock.mockRejectedValueOnce(new ApiError("forbidden", 403))

    await reconcileFocusedMessageQueries(queryClient, "channel", "ch_denied")

    expect(queryClient.getQueryData(queryKey)).toBeUndefined()
    unsubscribe()
  })

  it.each([403, 404])("retires a denied DM through its real scope and keeps the DM shell for status %s", async (status) => {
    const { client, registry, runtime } = await createCommunityQueryOwner("a")
    ingestDms(registry, { conversations: ["denied", "sibling"].map((id) => dmListRowFixture({ id, userId: id + "-peer", name: id, discriminator: "0001", avatar: "P", avatarVersion: 0, status: "offline", preview: "old" }, registry.accountId!)) })
    ingestMessages(registry, "denied", messageSeedFixture("denied", [{ id: "private", type: "chat", content: "remove" }]))
    ingestMessages(registry, "sibling", messageSeedFixture("sibling", [{ id: "sibling-message", type: "chat", content: "keep" }]))
    const scope = { kind: "dm" as const, id: "denied" }
    runtime.messageStream.actions.accept(scope, { nonce: "pending", tempId: "temp", message: { type: "chat", content: "pending", authorId: "a" }, localUploads: [] })
    const key = communityKeys.dmMessages(scope.id), sibling = communityKeys.dmMessages("sibling")
    const subscriptions = [seedActiveQuery(client, key), seedActiveQuery(client, sibling)]
    apiFetchMock.mockRejectedValueOnce(new ApiError("denied", status))
    try {
      await reconcileFocusedMessageQueries(client, "dm", scope.id)
      expect(client.getQueryData(key)).toBeUndefined()
      expect(client.getQueryData(sibling)).toBeDefined()
      expect(registry.collections.messages.has("private")).toBe(false)
      expect(registry.collections.messages.get("sibling-message")?.content).toBe("keep")
      expect(registry.collections.channels.get(scope.id)?.type).toBe("dm")
      expect(runtime.ws.actions.isChannelAccessRevoked(scope.id, null)).toBe(true)
      expect(runtime.messageStream.get().entries.has("dm:" + scope.id)).toBe(false)
    } finally { for (const subscription of subscriptions) subscription.unsubscribe() }
  })

  it("retires a denied channel using its captured server and leaves the sibling readable", async () => {
    const { client, registry, runtime } = await createCommunityQueryOwner("a")
    ingestServerDetail(registry, serverDirectoryFixture({ id: "server", name: "Server", discriminator: "0001", description: "", icon: null, ownerId: "a",
      categories: [{ id: "category", name: "Chats", channels: ["denied-channel", "sibling-channel"].map((id) => ({ id, name: id, active: false, unread: false })) }] }))
    ingestMessages(registry, "denied-channel", messageSeedFixture("denied-channel", [{ id: "private", type: "chat", content: "remove" }]))
    ingestMessages(registry, "sibling-channel", messageSeedFixture("sibling-channel", [{ id: "public", type: "chat", content: "keep" }]))
    const key = communityKeys.channelMessages("denied-channel"), sibling = communityKeys.channelMessages("sibling-channel")
    const subscriptions = [seedActiveQuery(client, key), seedActiveQuery(client, sibling)]
    apiFetchMock.mockRejectedValueOnce(new ApiError("forbidden", 403))
    try {
      await reconcileFocusedMessageQueries(client, "channel", "denied-channel", "server")
      expect(client.getQueryData(key)).toBeUndefined()
      expect(client.getQueryData(sibling)).toBeDefined()
      expect(registry.collections.channels.has("denied-channel")).toBe(false)
      expect(registry.collections.messages.has("private")).toBe(false)
      expect(registry.collections.messages.get("public")?.content).toBe("keep")
      expect(runtime.ws.actions.isChannelAccessRevoked("denied-channel", "server")).toBe(true)
      expect(runtime.ws.actions.isChannelAccessRevoked("sibling-channel", "server")).toBe(false)
    } finally { for (const subscription of subscriptions) subscription.unsubscribe() }
  })

  it.each(["account", "replacement"] as const)("ignores a late denial after %s ownership changes", async (change) => {
    const { client, registry, runtime } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("late-denial")
    const subscriptions = [seedActiveQuery(client, key)]
    ingestMessages(registry, "late-denial", messageSeedFixture("late-denial", [{ id: "keep", type: "chat", content: "current" }]))
    let reject!: (error: Error) => void
    apiFetchMock.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail }))
    const repair = reconcileFocusedMessageQueries(client, "channel", "late-denial", "server")
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    if (change === "account") { runtime.ws.actions.activateProfileAccount("b"); runtime.ws.actions.activateProfileAccount("a") }
    else { client.removeQueries({ queryKey: key, exact: true }); subscriptions.push(seedActiveQuery(client, key)) }
    const current = client.getQueryCache().find({ queryKey: key, exact: true })
    reject(new ApiError("forbidden", 403))
    await repair
    expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(current)
    expect(registry.collections.messages.get("keep")?.content).toBe("current")
    expect(runtime.ws.actions.isChannelAccessRevoked("late-denial", "server")).toBe(false)
    for (const subscription of subscriptions) subscription.unsubscribe()
  })

  it("keeps a missing anchor local to its window and retains its canonical body and pending intent", async () => {
    const { client, registry, runtime } = await createCommunityQueryOwner("a")
    const scope = { kind: "channel" as const, id: "anchor-scope", serverId: "server" }
    const key = communityKeys.channelMessagesWindow(scope.id, { mode: "anchor", anchor: "gone" })
    const { unsubscribe } = seedActiveQuery(client, key)
    ingestMessages(registry, scope.id, messageSeedFixture(scope.id, [{ id: "readable", type: "chat", content: "keep" }]))
    runtime.messageStream.actions.accept(scope, { nonce: "pending", tempId: "temp", message: { type: "chat", content: "pending", authorId: "a" }, localUploads: [] })
    const missing = new ApiError("anchor not found", 404, [COMMUNITY_CONVERSATION_ANCHOR_MISSING])
    apiFetchMock.mockRejectedValueOnce(missing)
    try {
      await expect(reconcileFocusedMessageQueries(client, "channel", scope.id, scope.serverId)).rejects.toBe(missing)
      expect(client.getQueryData(key)).toBeDefined()
      expect(registry.collections.messages.get("readable")?.content).toBe("keep")
      expect(runtime.ws.actions.isChannelAccessRevoked(scope.id, scope.serverId)).toBe(false)
      expect(runtime.messageStream.get().entries.get("channel:" + scope.id)?.state.outboxByNonce.has("pending")).toBe(true)
    } finally { unsubscribe() }
  })

  it("does not turn a late denial after explicit DM deletion into read-denied retirement or restore its shell", async () => {
    const { client, registry } = await createCommunityQueryOwner("a")
    ingestDms(registry, { conversations: [dmListRowFixture({ id: "deleted", userId: "peer", name: "Peer", discriminator: "0001", avatar: "P", avatarVersion: 0, status: "offline", preview: "" }, registry.accountId!)] })
    const key = communityKeys.dmMessages("deleted"), { unsubscribe } = seedActiveQuery(client, key)
    let reject!: (error: Error) => void
    apiFetchMock.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail }))
    const repair = reconcileFocusedMessageQueries(client, "dm", "deleted")
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    retireCommunityChannelReading(registry, "deleted", { reason: "resource-deleted", serverId: null })
    reject(new ApiError("gone", 404))
    await repair
    expect(registry.collections.channels.has("deleted")).toBe(false)
    expect(client.getQueryData(key)).toBeUndefined()
    unsubscribe()
  })

  it("retains the focused scope on transient reconnect failure", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_offline")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    apiFetchMock.mockRejectedValue(new ApiError("unavailable", 503))

    await expect(
      reconcileFocusedMessageQueries(queryClient, "channel", "ch_offline"),
    ).rejects.toThrow("unavailable")

    expect(queryClient.getQueryData(queryKey)).toBeDefined()
    unsubscribe()
  })

  it.each([
    { request: "reader", calls: 2, ids: ["m_2", "m_3", "m_1"] },
    { request: "viewport fill", calls: 1, ids: ["m_2", "m_3"] },
  ])("reconciles a newer window while an in-flight $request request is held", async ({ request, calls, ids }) => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_race")
    let resolveStaleOlder!: (page: {
      messages: Array<Record<string, unknown>>
      hasMore: boolean
      latestSeq: number
    }) => void
    const staleOlder = new Promise<{
      messages: Array<Record<string, unknown>>
      hasMore: boolean
      latestSeq: number
    }>((resolve) => {
      resolveStaleOlder = resolve
    })
    const olderSignals: AbortSignal[] = []
    let olderCallCount = 0
    const queryFn = vi.fn(async ({
      pageParam,
      signal,
    }: {
      pageParam: { mode: string }
      signal: AbortSignal
    }) => {
      if (pageParam.mode === "newest") {
        return {
          messages: messageSeedFixture("ch_race", [{
            id: "m_2",
            type: "chat",
            seq: 2,
            createdAt: "2026-08-15T00:00:02.000Z",
          }]),
          hasMore: true,
          cursor: "older-2",
          latestSeq: 2,
        }
      }
      olderCallCount += 1
      olderSignals.push(signal)
      if (olderCallCount === 1) return staleOlder
      return {
        messages: messageSeedFixture("ch_race", [{
          id: "m_1",
          type: "chat",
          seq: 1,
          createdAt: "2026-08-15T00:00:01.000Z",
        }]),
        hasMore: false,
        latestSeq: 3,
      }
    })
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey,
      queryFn,
      initialPageParam: { mode: "newest" } as const,
      getNextPageParam: (last) => last.hasMore && last.cursor
        ? { mode: "older" as const, cursor: last.cursor }
        : undefined,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().isSuccess).toBe(true)
    })
    const pendingOlder = request === "viewport fill"
      ? queryClient.getQueryCache().find({ queryKey, exact: true })!.fetch(undefined, { meta: viewportFillFetchMeta })
        .catch((error: unknown) => error)
      : observer.fetchNextPage()
    await vi.waitFor(() => {
      expect(olderCallCount).toBe(1)
    })
    apiFetchMock
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_race", [{
          id: "m_2",
          type: "chat",
          seq: 2,
          createdAt: "2026-08-15T00:00:02.000Z",
        }, {
          id: "m_3",
          type: "chat",
          seq: 3,
          createdAt: "2026-08-15T00:00:03.000Z",
        }]),
        hasMore: true,
        cursor: "older-2",
        latestSeq: 3,
      }))
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_race", [{
          id: "m_3",
          type: "chat",
          seq: 3,
          createdAt: "2026-08-15T00:00:03.000Z",
        }]),
        hasMoreNewer: false,
        latestSeq: 3,
      }))

    const cancel = vi.spyOn(queryClient, "cancelQueries")
    const foreground = reconcileFocusedMessageQueries(queryClient, "channel", "ch_race")
    const reconnect = reconcileFocusedMessageQueries(queryClient, "channel", "ch_race")
    expect(queryClient.getQueryCache().find({ queryKey: [...queryKey, "reconcile"], exact: true })?.state.fetchStatus).toBe("fetching")
    await Promise.all([foreground, reconnect])
    expect(cancel).toHaveBeenCalledOnce()
    resolveStaleOlder(messageReadPageFixture({
      messages: messageSeedFixture("ch_race", [{ id: "stale_m_1" }]),
      hasMore: false,
      latestSeq: 2,
    }))
    const outcome = await pendingOlder
    if (request === "viewport fill") expect(outcome).toBeInstanceOf(CancelledError)

    expect(olderSignals[0]?.aborted).toBe(true)
    expect(olderCallCount).toBe(calls)
    expect(queryClient.getQueryData<{
      pages: Array<{ messages: Array<{ id: string }> }>
    }>(queryKey)?.pages.flatMap((page) => page.messages.map((message) => message.id))).toEqual(ids)
    unsubscribe()
  })

  it("consumes a new gap arriving while the one pagination replay is still pending", async () => {
    const { client: client } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("late-replay")
    let olderCalls = 0
    const newest = messageReadPageFixture({ messages: messageSeedFixture("late-replay", [{ id: "m_2", seq: 2, createdAt: "2026-08-15T00:00:02.000Z" }]), latestSeq: 2, hasMore: true, cursor: "older" })
    const older = messageReadPageFixture({ messages: messageSeedFixture("late-replay", [{ id: "m_1", seq: 1, createdAt: "2026-08-15T00:00:01.000Z" }]), latestSeq: 2, hasMore: false })
    let releaseStale!: (value: typeof older) => void
    let releaseReplay!: (value: typeof older) => void
    const observer = new InfiniteQueryObserver(client, {
      queryKey: key,
      queryFn: async ({ pageParam }) => {
        if (pageParam.mode === "newest") return newest
        olderCalls += 1
        return new Promise<typeof newest | typeof older>((resolve) => {
          if (olderCalls === 1) releaseStale = resolve
          else releaseReplay = resolve
        })
      },
      initialPageParam: { mode: "newest" },
      getNextPageParam: (last) => last.hasMore ? { mode: "older" } : undefined,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true))
    const pagination = observer.fetchNextPage()
    await vi.waitFor(() => expect(olderCalls).toBe(1))
    apiFetchMock.mockResolvedValueOnce(newest).mockResolvedValueOnce(messageReadPageFixture({
      messages: messageSeedFixture("late-replay", [3, 4, 5].map((seq) => ({ id: `m_${seq}`, seq, createdAt: `2026-08-15T00:00:0${seq}.000Z` }))), latestSeq: 5, hasMoreNewer: false,
    }))
    const cancel = vi.spyOn(client, "cancelQueries")
    const foreground = reconcileFocusedMessageQueries(client, "channel", "late-replay")
    await vi.waitFor(() => expect(olderCalls).toBe(2))
    const gap = scheduleFocusedMessageGapRepair(client, { kind: "channel", scopeId: "late-replay" }, 5)
    expect(apiFetchMock).toHaveBeenCalledOnce()
    releaseReplay(older)
    releaseStale(older)
    await Promise.all([foreground, gap, pagination])
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(cancel).toHaveBeenCalledOnce()
    expect(olderCalls).toBe(2)
    expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)?.pages.flatMap((entry) => entry.messages.map((row) => row.id))).toEqual(["m_2", "m_3", "m_4", "m_5", "m_1"])
    unsubscribe()
    client.clear()
  })

  it("does not replay completed pagination whose fetch metadata remains idle", async () => {
    const { client: client } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("idle-pagination")
    let olderCalls = 0
    const newest = messageReadPageFixture({ messages: messageSeedFixture("idle-pagination", [{ id: "m_2", seq: 2, createdAt: "2026-08-15T00:00:02.000Z" }]), latestSeq: 2, hasMore: true, cursor: "older-2" })
    const observer = new InfiniteQueryObserver(client, {
      queryKey: key,
      queryFn: async ({ pageParam }) => {
        if (pageParam.mode === "newest") return newest
        olderCalls += 1
        return { messages: messageSeedFixture("idle-pagination", [{ id: "m_1", seq: 1 }]), latestSeq: 2, hasMore: true, cursor: "older-1" }
      },
      initialPageParam: { mode: "newest", cursor: "" },
      getNextPageParam: (last) => last.hasMore ? { mode: "older", cursor: last.cursor } : undefined,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true))
    await observer.fetchNextPage()
    expect(client.getQueryState(key)?.fetchStatus).toBe("idle")
    expect(client.getQueryState(key)?.fetchMeta?.fetchMore?.direction).toBe("forward")
    apiFetchMock.mockResolvedValue(newest)
    await reconcileFocusedMessageQueries(client, "channel", "idle-pagination")
    expect(olderCalls).toBe(1)
    unsubscribe()
    client.clear()
  })

  it.each([
    ["channel", communityKeys.channelMessages("ch_empty"), "ch_empty"],
    ["dm", communityKeys.dmMessages("dm_empty"), "dm_empty"],
  ] as const)(
    "refreshes an empty active %s query so its first missed message appears",
    async (kind, queryKey, scopeId) => {
      const { client: queryClient } = await createCommunityQueryOwner("a")
      const { queryFn, unsubscribe } = seedEmptyActiveQuery(queryClient, queryKey)
      apiFetchMock.mockResolvedValue(messageReadPageFixture({
        messages: messageSeedFixture(scopeId, [{
          id: "m_first",
          type: "chat",
          seq: 1,
          createdAt: "2026-08-15T00:00:01.000Z",
        }]),
        hasMore: false,
        latestSeq: 1,
      }))

      await reconcileFocusedMessageQueries(queryClient, kind, scopeId)

      expect(apiFetchMock).toHaveBeenCalledOnce()
      expect(apiFetchMock).toHaveBeenCalledWith(
        `/api/community/channels/${scopeId}/messages?includeRefs=1`, expect.objectContaining({ assertActive: expect.any(Function) }),
      )
      expect(queryFn).not.toHaveBeenCalled()
      const messages = queryClient.getQueryData<{
        pages: Array<{ messages: Array<{ id: string }> }>
      }>(queryKey)?.pages[0].messages ?? []
      expect(messages.map((message) => message.id)).toEqual(["m_first"])
      unsubscribe()
    },
  )

  it.each(["channel", "dm"] as const)("rechecks a stale empty %s window when an in-flight foreground repair receives its first gap", async (kind) => {
    const { client: client } = await createCommunityQueryOwner("a")
    const scopeId = "first-gap"
    const key = kind === "channel" ? communityKeys.channelMessages(scopeId) : communityKeys.dmMessages(scopeId)
    const { queryFn, unsubscribe } = seedEmptyActiveQuery(client, key)
    let release!: (page: unknown) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const repair = reconcileFocusedMessageQueries(client, kind, scopeId)
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    const gap = scheduleFocusedMessageGapRepair(client, { kind, scopeId }, 2)
    expect(gap).not.toBeNull()
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({
      messages: messageSeedFixture(scopeId, [1, 2].map((seq) => ({ id: `m_${seq}`, seq, createdAt: `2026-08-15T00:00:0${seq}.000Z` }))),
      latestSeq: 2,
      hasMore: false,
    }))
    release(messageReadPageFixture({ messages: messageSeedFixture(scopeId, []), latestSeq: 0, hasMore: false }))
    await Promise.all([repair, gap])
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(apiFetchMock.mock.calls.map(([url]) => url)).toEqual([
      `/api/community/channels/${scopeId}/messages?includeRefs=1`,
      `/api/community/channels/${scopeId}/messages?includeRefs=1`,
    ])
    expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)?.pages[0].messages.map((message) => message.id)).toEqual(["m_1", "m_2"])
    expect(queryFn).not.toHaveBeenCalled()
    unsubscribe()
    client.clear()
  })

  it.each(["channel", "dm"] as const)("bounds stale empty %s reads and allows a later recovery", async (kind) => {
    const { client: client } = await createCommunityQueryOwner("a")
    const scopeId = "bounded-empty"
    const key = kind === "channel" ? communityKeys.channelMessages(scopeId) : communityKeys.dmMessages(scopeId)
    const { queryFn, unsubscribe } = seedEmptyActiveQuery(client, key)
    apiFetchMock.mockResolvedValue(messageReadPageFixture({ messages: messageSeedFixture(scopeId, []), latestSeq: 0, hasMore: false }))
    await scheduleFocusedMessageGapRepair(client, { kind, scopeId }, 2)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(client.getQueryData<{ pages: Array<{ messages: unknown[] }> }>(key)?.pages[0].messages).toEqual([])
    const repair = client.getQueryCache().find({ queryKey: [...key, "reconcile"], exact: true })!
    expect(isFailedMessageRepair(client, repair)).toBe(true)
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture(scopeId, [{ id: "m_later", seq: 2 }]), latestSeq: 2, hasMore: false }))
    await reconcileFocusedMessageQueries(client, kind, scopeId)
    expect(apiFetchMock).toHaveBeenCalledTimes(3)
    expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)?.pages[0].messages.map((message) => message.id)).toEqual(["m_later"])
    expect(queryFn).not.toHaveBeenCalled()
    unsubscribe()
    client.clear()
  })

  it.each(["permission", "replacement"] as const)("drops an empty-window retry result after %s changes", async (change) => {
    const { client: client } = await createCommunityQueryOwner("a")
    const scopeId = "empty-retry-owner"
    const key = communityKeys.channelMessages(scopeId)
    const subscriptions = [seedEmptyActiveQuery(client, key).unsubscribe]
    let release!: (page: unknown) => void
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({ messages: messageSeedFixture(scopeId, []), latestSeq: 0, hasMore: false }))
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const gap = scheduleFocusedMessageGapRepair(client, { kind: "channel", scopeId }, 2)
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    const publicationsBeforeRetirement = publishCommunityMessagesMock.mock.calls.length
    if (change === "permission") getCommunityRuntime(client).ws.actions.revokeChannelAccess("server", scopeId)
    else {
      client.removeQueries({ queryKey: key, exact: true })
      subscriptions.push(seedActiveQuery(client, key).unsubscribe)
    }
    const current = client.getQueryData(key)
    release(messageReadPageFixture({ messages: messageSeedFixture(scopeId, [{ id: "m_obsolete", seq: 2 }]), latestSeq: 2, hasMore: false }))
    await gap
    expect(client.getQueryData(key)).toBe(current)
    expect(publishCommunityMessagesMock).toHaveBeenCalledTimes(publicationsBeforeRetirement)
    expect(getCommunityDbRegistry(client)?.collections.messages.has("m_obsolete")).toBe(false)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    for (const unsubscribe of subscriptions) unsubscribe()
    client.clear()
  })

  it("preserves a same-query cold reset until its canonical read completes instead of rebuilding pages from old HTTP", async () => {
    const { client: client } = await createCommunityQueryOwner("a")
    const key = communityKeys.channelMessages("reset-pending")
    const oldPage = { messages: messageSeedFixture("reset-pending", [{ id: "m_old", seq: 2 }]), latestSeq: 2, hasMore: false }
    client.setQueryData(key, { pages: [oldPage], pageParams: [{ mode: "newest" }] })
    let releaseCanonical!: (page: typeof oldPage) => void
    const queryFn = vi.fn(() => new Promise<typeof oldPage>((resolve) => { releaseCanonical = resolve }))
    const observer = new InfiniteQueryObserver(client, {
      queryKey: key,
      queryFn,
      initialPageParam: { mode: "newest" } as const,
      getNextPageParam: () => undefined,
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    const query = client.getQueryCache().find({ queryKey: key, exact: true })
    let releaseOld!: (page: typeof oldPage) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { releaseOld = resolve }))
    const repair = reconcileFocusedMessageQueries(client, "channel", "reset-pending")
    await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    const reset = client.resetQueries({ queryKey: key, exact: true })
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledOnce())
    expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(query)
    expect(client.getQueryData(key)).toBeUndefined()
    releaseOld(oldPage)
    await repair
    expect(client.getQueryData(key)).toBeUndefined()
    releaseCanonical(messageReadPageFixture({ messages: messageSeedFixture("reset-pending", [{ id: "m_current", seq: 3 }]), latestSeq: 3, hasMore: false }))
    await reset
    expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)?.pages[0].messages.map((message) => message.id)).toEqual(["m_current"])
    expect(queryFn).toHaveBeenCalledOnce()
    expect(apiFetchMock).toHaveBeenCalledOnce()
    unsubscribe()
    client.clear()
  })

  it.each([
    ["channel", communityKeys.channelMessages("ch_cold"), "ch_cold"],
    ["dm", communityKeys.dmMessages("dm_cold"), "dm_cold"],
  ] as const)(
    "recovers a cold failed active %s query through its canonical queryFn",
    async (kind, queryKey, scopeId) => {
      const { client: queryClient } = await createCommunityQueryOwner("a")
      const queryFn = vi.fn()
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(messageReadPageFixture({
          messages: messageSeedFixture(scopeId, [{
            id: "m_after_reconnect",
            type: "chat",
            seq: 1,
            createdAt: "2026-08-15T00:00:01.000Z",
          }]),
          hasMore: false,
          latestSeq: 1,
        }))
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey,
        queryFn,
        initialPageParam: { mode: "newest" } as const,
        getNextPageParam: () => undefined,
        retry: false,
      })
      const unsubscribe = observer.subscribe(() => undefined)
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().isError).toBe(true)
      })

      await reconcileFocusedMessageQueries(queryClient, kind, scopeId)

      expect(queryFn).toHaveBeenCalledTimes(2)
      expect(apiFetchMock).not.toHaveBeenCalled()
      const data = queryClient.getQueryData<{
        pages: Array<{ messages: Array<{ id: string }> }>
      }>(queryKey)
      expect(data?.pages[0].messages.map((message) => message.id)).toEqual([
        "m_after_reconnect",
      ])
      unsubscribe()
    },
  )

  it("refreshes an anchor window, then catches up only from its newest cached row", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_anchor")
    queryClient.setQueryData(queryKey, {
      pages: [{
        messages: [{
          id: "m_10",
          type: "chat",
          seq: 10,
          createdAt: "2026-08-15T00:00:10.000Z",
        }],
        hasMoreOlder: true,
        olderCursor: "older-10",
        hasMoreNewer: true,
        newerCursor: "newer-10",
        newestCursor: "2026-08-15T00:00:10.000Z|m_10",
        latestSeq: 10,
      }],
      pageParams: [{ mode: "anchor", anchor: "m_10" }],
    })
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: vi.fn(async () => ({ stale: true })),
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    apiFetchMock
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_anchor", [{
          id: "m_10",
          type: "chat",
          seq: 10,
          createdAt: "2026-08-15T00:00:10.000Z",
        }]),
        hasMoreOlder: true,
        olderCursor: "older-10",
        hasMoreNewer: true,
        newerCursor: "newer-10",
        latestSeq: 11,
      }))
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_anchor", [{
          id: "m_11",
          type: "chat",
          seq: 11,
          createdAt: "2026-08-15T00:00:11.000Z",
        }]),
        hasMoreNewer: false,
        latestSeq: 11,
      }))

    await reconcileFocusedMessageQueries(queryClient, "channel", "ch_anchor")

    expect(apiFetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/community/channels/ch_anchor/messages?anchor=m_10&includeRefs=1",
      "/api/community/channels/ch_anchor/messages?since=2026-08-15T00%3A00%3A10.000Z%7Cm_10&includeRefs=1",
    ])
    expect(queryClient.getQueryData<{
      pages: Array<{ messages: Array<{ id: string }> }>
      pageParams: unknown[]
    }>(queryKey)).toMatchObject({
      pages: [{ messages: [{ id: "m_10" }, { id: "m_11" }] }],
      pageParams: [{ mode: "anchor", anchor: "m_10" }],
    })
    unsubscribe()
  })

  it("prefetches one forward delta page and preserves every cached history page", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_1")
    const { queryFn, unsubscribe } = seedActiveQuery(queryClient, queryKey)
    apiFetchMock
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_1", [{
          id: "m_2",
          type: "chat",
          seq: 2,
          createdAt: "2026-08-15T00:00:02.000Z",
        }]),
        hasMore: true,
        cursor: "older-2",
        latestSeq: 4,
      }))
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_1", [{
          id: "m_3",
          type: "chat",
          seq: 3,
          createdAt: "2026-08-15T00:00:03.000Z",
        }]),
        hasMoreNewer: true,
        newerCursor: "2026-08-15T00:00:03.000Z|m_3",
        latestSeq: 4,
      }))
      .mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_1", [{
          id: "m_4",
          type: "chat",
          seq: 4,
          createdAt: "2026-08-15T00:00:04.000Z",
        }]),
        hasMoreNewer: false,
        latestSeq: 4,
      }))

    await reconcileFocusedMessageQueries(queryClient, "channel", "ch_1")

    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(apiFetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/community/channels/ch_1/messages?includeRefs=1",
      "/api/community/channels/ch_1/messages?since=2026-08-15T00%3A00%3A02.000Z%7Cm_2&includeRefs=1",
    ])
    expect(queryFn).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<{
      pages: Array<{
        messages: Array<{ id: string }>
        latestSeq?: number
        hasMore?: boolean
        cursor?: string
        hasMoreNewer?: boolean
      }>
      pageParams: unknown[]
    }>(queryKey)).toMatchObject({
      pages: [
        {
          messages: [{ id: "m_2" }, { id: "m_3" }],
          latestSeq: 4,
          hasMore: true,
          cursor: "older-2",
          hasMoreNewer: true,
        },
        { messages: [{ id: "m_1" }] },
      ],
      pageParams: [
        { mode: "newest" },
        { mode: "older", cursor: "older-2" },
      ],
    })
    unsubscribe()
  })

  it("caps forward catch-up at one page and leaves the newer cursor resumable", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_bounded")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({
      messages: messageSeedFixture("ch_bounded", [{
        id: "m_2",
        type: "chat",
        seq: 2,
        createdAt: "2026-08-15T00:00:02.000Z",
      }]),
      hasMore: true,
      cursor: "older-2",
      latestSeq: 100,
    }))
    for (let seq = 3; seq <= 10; seq += 1) {
      apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_bounded", [{
          id: `m_${seq}`,
          type: "chat",
          seq,
          createdAt: `2026-08-15T00:00:${String(seq).padStart(2, "0")}.000Z`,
        }]),
        hasMoreNewer: true,
        newerCursor: `2026-08-15T00:00:${String(seq).padStart(2, "0")}.000Z|m_${seq}`,
        latestSeq: 100,
      }))
    }

    await reconcileFocusedMessageQueries(queryClient, "channel", "ch_bounded")

    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(apiFetchMock.mock.calls.at(-1)?.[0]).toBe(
      "/api/community/channels/ch_bounded/messages?since=2026-08-15T00%3A00%3A02.000Z%7Cm_2&includeRefs=1",
    )
    expect(queryClient.getQueryData<{
      pages: Array<{
        messages: Array<{ id: string }>
        hasMoreNewer?: boolean
        newerCursor?: string
      }>
    }>(queryKey)?.pages[0]).toMatchObject({
      messages: Array.from({ length: 2 }, (_, index) => ({ id: `m_${index + 2}` })),
      hasMoreNewer: true,
      newerCursor: "2026-08-15T00:00:03.000Z|m_3",
    })
    unsubscribe()
  })

  it("refreshes one visible window for missed edits without walking history", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_1")
    const { queryFn, unsubscribe } = seedActiveQuery(queryClient, queryKey)
    apiFetchMock.mockResolvedValue(messageReadPageFixture({
      messages: messageSeedFixture("ch_1", [{
        id: "m_2",
        type: "chat",
        seq: 2,
        content: "edited while disconnected",
        createdAt: "2026-08-15T00:00:02.000Z",
      }]),
      hasMore: true,
      cursor: "older-2",
      latestSeq: 2,
    }))

    await reconcileFocusedMessageQueries(queryClient, "channel", "ch_1")

    expect(apiFetchMock).toHaveBeenCalledOnce()
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/ch_1/messages?includeRefs=1", expect.objectContaining({ assertActive: expect.any(Function) }),
    )
    expect(queryFn).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<{
      pages: Array<{ messages: Array<{ id: string; content?: string }> }>
    }>(queryKey)?.pages[0].messages[0]).toMatchObject({
      id: "m_2",
    })
    expect(getCommunityDbRegistry(queryClient)?.collections.messages.get("m_2")?.content).toBe("edited while disconnected")
    unsubscribe()
  })

  it("merges into the latest cache so a live WS row arriving mid-reconcile is preserved", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessages("ch_1")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    apiFetchMock.mockImplementationOnce(async () => {
      queryClient.setQueryData(queryKey, (current: {
        pages: Array<{ messages: Array<Record<string, unknown>> }>
        pageParams: unknown[]
      } | undefined) => current
        ? {
            ...current,
            pages: [{
              ...current.pages[0],
              messages: [...current.pages[0].messages, {
                id: "m_live",
                type: "chat",
                seq: 3,
                createdAt: "2026-08-15T00:00:03.000Z",
              }],
            }, ...current.pages.slice(1)],
          }
        : current)
      return messageReadPageFixture({
        messages: messageSeedFixture("ch_1", [{
          id: "m_2",
          type: "chat",
          seq: 2,
          content: "refreshed",
          createdAt: "2026-08-15T00:00:02.000Z",
        }]),
        hasMore: true,
        cursor: "older-2",
        latestSeq: 2,
      })
    })

    await reconcileFocusedMessageQueries(queryClient, "channel", "ch_1")

    expect(queryClient.getQueryData<{
      pages: Array<{ messages: Array<{ id: string; content?: string }> }>
    }>(queryKey)?.pages[0].messages).toMatchObject([
      { id: "m_2" },
      { id: "m_live" },
    ])
    expect(getCommunityDbRegistry(queryClient)?.collections.messages.get("m_2")?.content).toBe("refreshed")
    unsubscribe()
  })

  it("keeps a DM's loaded history pages while refreshing its current window", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.dmMessages("dm_1")
    const { queryFn, unsubscribe } = seedActiveQuery(queryClient, queryKey)
    apiFetchMock.mockResolvedValue(messageReadPageFixture({
      messages: messageSeedFixture("dm_1", [{
        id: "m_2",
        type: "chat",
        seq: 2,
        createdAt: "2026-08-15T00:00:02.000Z",
      }]),
      hasMore: true,
      cursor: "older-2",
      latestSeq: 2,
    }))

    await reconcileFocusedMessageQueries(queryClient, "dm", "dm_1")

    expect(apiFetchMock).toHaveBeenCalledOnce()
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/dm_1/messages?includeRefs=1", expect.objectContaining({ assertActive: expect.any(Function) }),
    )
    expect(queryFn).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<{
      pages: Array<{ messages: Array<{ id: string }> }>
      pageParams: unknown[]
    }>(queryKey)).toMatchObject({
      pages: [
        { messages: [{ id: "m_2" }] },
        { messages: [{ id: "m_1" }] },
      ],
      pageParams: [
        { mode: "newest" },
        { mode: "older", cursor: "older-2" },
      ],
    })
    unsubscribe()
  })

  it("keeps a tag-filtered active query scoped to the same tag", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessagesWindow("forum_1", { mode: "newest" }, "bug")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    apiFetchMock.mockResolvedValue(messageReadPageFixture({ messages: messageSeedFixture("forum_1", []), hasMoreNewer: false, latestSeq: 2 }))

    await reconcileFocusedMessageQueries(queryClient, "channel", "forum_1")

    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/forum_1/messages?tag=bug&includeRefs=1", expect.objectContaining({ assertActive: expect.any(Function) }),
    )
    unsubscribe()
  })

  it("leaves rendered cache untouched when catch-up fails", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.dmMessages("dm_1")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    const before = queryClient.getQueryData(queryKey)
    apiFetchMock.mockRejectedValue(new Error("network unavailable"))

    await expect(
      reconcileFocusedMessageQueries(queryClient, "dm", "dm_1"),
    ).rejects.toThrow("network unavailable")

    expect(queryClient.getQueryData(queryKey)).toBe(before)
    unsubscribe()
  })

  it("defers initial WS newest reconcile on a restored tail window while its active conversation entry is still fetching", async () => {
    const { client: queryClient } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.dmMessages("dm_restored")
    const { unsubscribe } = seedActiveQuery(queryClient, queryKey)
    queryClient.setQueryData(queryKey, {
      pages: [messageWindowPage({
        messages: messageSeedFixture("dm_restored", [{ id: "m_1", seq: 1 }]),
        hasMoreOlder: false,
        hasMoreNewer: true,
        newerCursor: "2026-08-15T00:00:01.000Z|m_1",
        latestSeq: 1,
      })],
      pageParams: [{ mode: "newest" }],
    })
    let releaseEntry!: () => void
    const entryKey = communityKeys.conversationEntry("dm_restored", { serverId: null })
    const entryObserver = new QueryObserver(queryClient, {
      queryKey: entryKey,
      queryFn: () => new Promise<null>((resolve) => { releaseEntry = () => resolve(null) }),
      retry: false,
    })
    const stopEntry = entryObserver.subscribe(() => undefined)
    try {
      await vi.waitFor(() => {
        expect(queryClient.getQueryCache().find({ queryKey: entryKey, exact: true })?.state.fetchStatus).toBe("fetching")
      })
      await reconcileFocusedMessageQueries(queryClient, "dm", "dm_restored", undefined, "newest")
      expect(apiFetchMock).not.toHaveBeenCalled()
    } finally {
      releaseEntry?.()
      stopEntry()
      unsubscribe()
    }
  })

  it("normalizes an evicted newest-window leading older param on tail catch-up so subsequent live messages append contiguously", async () => {
    const { client, registry } = await createCommunityQueryOwner("a")
    ingestServerDetail(registry, serverDirectoryFixture({
      id: "srv_tail",
      name: "Tail",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "a",
      categories: [{ id: "cat_1", name: "Chats", channels: [{ id: "ch_evicted", name: "evicted", active: false, unread: false }] }],
    }))
    await registry.collections.channelMemberships.utils.writeUpsert({
      id: "ch_evicted:a:access",
      channelId: "ch_evicted",
      userId: "a",
      relation: "access",
      source: "added",
    })
    const queryKey = communityKeys.channelMessagesWindow("ch_evicted", { mode: "newest" }, null)
    const evictedData = {
      pages: [
        messageWindowPage({
          messages: messageSeedFixture("ch_evicted", [{ id: "m_5", seq: 5, createdAt: "2026-08-15T00:00:05.000Z" }]),
          hasMoreOlder: true,
          olderCursor: "2026-08-15T00:00:05.000Z|m_5",
          latestSeq: 7,
        }),
        messageWindowPage({
          messages: messageSeedFixture("ch_evicted", [{ id: "m_4", seq: 4, createdAt: "2026-08-15T00:00:04.000Z" }]),
          hasMoreOlder: false,
          latestSeq: 7,
        }),
      ],
      pageParams: [
        { mode: "older" as const, cursor: "2026-08-15T00:00:06.000Z|m_6" },
        { mode: "older" as const, cursor: "2026-08-15T00:00:05.000Z|m_5" },
      ],
    }
    client.setQueryData(queryKey, evictedData)
    const observer = new QueryObserver(client, { queryKey, queryFn: async () => evictedData, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      apiFetchMock
        .mockResolvedValueOnce(messageReadPageFixture({
          messages: messageSeedFixture("ch_evicted", [{ id: "m_5", seq: 5, createdAt: "2026-08-15T00:00:05.000Z" }]),
          hasMore: true,
          cursor: "2026-08-15T00:00:05.000Z|m_5",
          latestSeq: 7,
        }))
        .mockResolvedValueOnce(messageReadPageFixture({
          messages: messageSeedFixture("ch_evicted", [
            { id: "m_6", seq: 6, createdAt: "2026-08-15T00:00:06.000Z" },
            { id: "m_7", seq: 7, createdAt: "2026-08-15T00:00:07.000Z" },
          ]),
          hasMoreNewer: false,
          latestSeq: 7,
        }))

      await reconcileWindow(client, { kind: "channel", scopeId: "ch_evicted", serverId: "srv_tail" }, queryKey, 7)

      const updated = client.getQueryData<typeof evictedData>(queryKey)!
      expect(updated.pages[0].hasMoreNewer).toBe(false)
      expect(updated.pageParams[0]).toEqual({ mode: "newest" })
      expect(updated.pages[0].messages.map((m) => m.id)).toEqual(["m_5", "m_6", "m_7"])
      const windowOptions = messageWindowOptions(client, "ch_evicted", { mode: "newest" })
      expect(windowOptions.getPreviousPageParam?.(updated.pages[0], updated.pages, updated.pageParams[0], updated.pageParams)).toBeUndefined()

      const nextMessage = messageSeedFixture("ch_evicted", [{ id: "m_8", seq: 8, createdAt: "2026-08-15T00:00:08.000Z" }])[0]!
      ingestMessages(registry, "ch_evicted", [nextMessage])
      expect(appendContiguousTailMessageToWindow(client, "ch_evicted", nextMessage)).toBe(true)
      expect(client.getQueryData<typeof evictedData>(queryKey)?.pages[0].messages.map((m) => m.id)).toEqual(["m_5", "m_6", "m_7", "m_8"])
    } finally {
      unsubscribe()
    }
  })

  it("keeps the evicted leading older param and hasMoreNewer when reconcileWindow only catches up partially", async () => {
    const { client } = await createCommunityQueryOwner("a")
    const queryKey = communityKeys.channelMessagesWindow("ch_partial", { mode: "newest" }, null)
    const evictedData = {
      pages: [
        messageWindowPage({
          messages: messageSeedFixture("ch_partial", [{ id: "m_5", seq: 5, createdAt: "2026-08-15T00:00:05.000Z" }]),
          hasMoreOlder: true,
          olderCursor: "2026-08-15T00:00:05.000Z|m_5",
          latestSeq: 20,
        }),
      ],
      pageParams: [{ mode: "older" as const, cursor: "2026-08-15T00:00:06.000Z|m_6" }],
    }
    client.setQueryData(queryKey, evictedData)
    const observer = new QueryObserver(client, { queryKey, queryFn: async () => evictedData, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      apiFetchMock
        .mockResolvedValueOnce(messageReadPageFixture({
          messages: messageSeedFixture("ch_partial", [{ id: "m_5", seq: 5, createdAt: "2026-08-15T00:00:05.000Z" }]),
          hasMore: true,
          cursor: "2026-08-15T00:00:05.000Z|m_5",
          latestSeq: 20,
        }))
        .mockResolvedValueOnce(messageReadPageFixture({
          messages: messageSeedFixture("ch_partial", [{ id: "m_6", seq: 6, createdAt: "2026-08-15T00:00:06.000Z" }]),
          hasMoreNewer: true,
          newerCursor: "2026-08-15T00:00:06.000Z|m_6",
          latestSeq: 20,
        }))

      await reconcileWindow(client, { kind: "channel", scopeId: "ch_partial" }, queryKey, 20)

      const updated = client.getQueryData<typeof evictedData>(queryKey)!
      expect(updated.pages[0].hasMoreNewer).toBe(true)
      expect(updated.pageParams[0]).toEqual({ mode: "older", cursor: "2026-08-15T00:00:06.000Z|m_6" })
    } finally {
      unsubscribe()
    }
  })

  it("normalizes a leading newer param back to newest on reconcileWindow tail catch-up so live WS messages append", async () => {
    const { client, registry } = await createCommunityQueryOwner("a")
    ingestServerDetail(registry, serverDirectoryFixture({
      id: "srv_newer_tail",
      name: "Newer Tail",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "a",
      categories: [{ id: "cat_1", name: "Chats", channels: [{ id: "ch_newer_tail", name: "newer-tail", active: false, unread: false }] }],
    }))
    await registry.collections.channelMemberships.utils.writeUpsert({
      id: "ch_newer_tail:a:access",
      channelId: "ch_newer_tail",
      userId: "a",
      relation: "access",
      source: "added",
    })
    const queryKey = communityKeys.channelMessagesWindow("ch_newer_tail", { mode: "newest" }, null)
    const newerTailData = {
      pages: [
        messageWindowPage({
          messages: messageSeedFixture("ch_newer_tail", [{ id: "m_5", seq: 5, createdAt: "2026-08-15T00:00:05.000Z" }]),
          hasMoreOlder: true,
          olderCursor: "2026-08-15T00:00:05.000Z|m_5",
          hasMoreNewer: false,
          latestSeq: 5,
        }),
      ],
      pageParams: [{ mode: "newer" as const, cursor: "2026-08-15T00:00:04.000Z|m_4" }],
    }
    client.setQueryData(queryKey, newerTailData)
    const observer = new QueryObserver(client, { queryKey, queryFn: async () => newerTailData, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      apiFetchMock.mockResolvedValueOnce(messageReadPageFixture({
        messages: messageSeedFixture("ch_newer_tail", [
          { id: "m_5", seq: 5, createdAt: "2026-08-15T00:00:05.000Z" },
          { id: "m_6", seq: 6, createdAt: "2026-08-15T00:00:06.000Z" },
        ]),
        hasMoreNewer: false,
        latestSeq: 6,
      }))

      await reconcileWindow(client, { kind: "channel", scopeId: "ch_newer_tail", serverId: "srv_newer_tail" }, queryKey, 6)

      const updated = client.getQueryData<typeof newerTailData>(queryKey)!
      expect(updated.pages[0].hasMoreNewer).toBe(false)
      expect(updated.pageParams[0]).toEqual({ mode: "newest" })

      const nextMessage = messageSeedFixture("ch_newer_tail", [{ id: "m_7", seq: 7, createdAt: "2026-08-15T00:00:07.000Z" }])[0]!
      ingestMessages(registry, "ch_newer_tail", [nextMessage])
      expect(appendContiguousTailMessageToWindow(client, "ch_newer_tail", nextMessage)).toBe(true)
      expect(client.getQueryData<typeof newerTailData>(queryKey)?.pages[0].messages.map((m) => m.id)).toEqual(["m_5", "m_6", "m_7"])
    } finally {
      unsubscribe()
    }
  })

  it("appends a contiguous tail message when the page watermark latestSeq is already ahead of the last cached message", async () => {
    const { client, registry } = await createCommunityQueryOwner("a")
    ingestServerDetail(registry, serverDirectoryFixture({
      id: "srv_watermark",
      name: "Watermark",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "a",
      categories: [{ id: "cat_1", name: "Chats", channels: [{ id: "ch_watermark", name: "watermark", active: false, unread: false }] }],
    }))
    await registry.collections.channelMemberships.utils.writeUpsert({
      id: "ch_watermark:a:access",
      channelId: "ch_watermark",
      userId: "a",
      relation: "access",
      source: "added",
    })
    const queryKey = communityKeys.channelMessagesWindow("ch_watermark", { mode: "newest" }, null)
    const seeded = {
      pages: [
        messageWindowPage({
          messages: messageSeedFixture("ch_watermark", [
            { id: "m_599", seq: 599, createdAt: "2026-08-15T00:09:59.000Z" },
            { id: "m_600", seq: 600, createdAt: "2026-08-15T00:10:00.000Z" },
          ]),
          hasMoreOlder: true,
          olderCursor: "2026-08-15T00:09:59.000Z|m_599",
          hasMoreNewer: false,
          // Watermark read after a concurrent POST committed seq 601 while listMessages read up to seq 600.
          latestSeq: 601,
        }),
      ],
      pageParams: [{ mode: "newest" as const }],
    }
    client.setQueryData(queryKey, seeded)

    // Gapped seq 602 must still be rejected.
    const gapped = messageSeedFixture("ch_watermark", [{ id: "m_602", seq: 602, createdAt: "2026-08-15T00:10:02.000Z" }])[0]!
    const authorProfile = profileResourceFixture({ id: gapped.authorId, name: gapped.authorName ?? "User" })
    await publishCommunityMessages(client, {
      channelId: "ch_watermark",
      messages: [gapped],
      profiles: [authorProfile],
      proof: { token: captureCommunityLiveSnapshotToken(client, "ch_watermark") },
    })
    expect(appendContiguousTailMessageToWindow(client, "ch_watermark", gapped)).toBe(false)

    // Contiguous seq 601 must append even though page.latestSeq was already 601.
    const sent = messageSeedFixture("ch_watermark", [{ id: "m_601", seq: 601, createdAt: "2026-08-15T00:10:01.000Z" }])[0]!
    await publishCommunityMessages(client, {
      channelId: "ch_watermark",
      messages: [sent],
      profiles: [authorProfile],
      proof: { token: captureCommunityLiveSnapshotToken(client, "ch_watermark") },
    })
    expect(appendContiguousTailMessageToWindow(client, "ch_watermark", sent)).toBe(true)
    expect(client.getQueryData<typeof seeded>(queryKey)?.pages[0].messages.map((m) => m.seq)).toEqual([599, 600, 601])
  })

  it("merges contiguous published canonical tail messages into a fresh newest page without splicing across gaps", async () => {
    const { client } = await createCommunityQueryOwner("a")
    const freshPage = messageWindowPage({
      messages: messageSeedFixture("ch_merge", [
        { id: "m_599", seq: 599, createdAt: "2026-08-15T00:09:59.000Z" },
        { id: "m_600", seq: 600, createdAt: "2026-08-15T00:10:00.000Z" },
      ]),
      hasMoreOlder: true,
      olderCursor: "2026-08-15T00:09:59.000Z|m_599",
      hasMoreNewer: false,
      latestSeq: 600,
    })

    // Seed contiguous seq 601 and gapped seq 603; only seq 601 should be spliced.
    const [m601, m603] = messageSeedFixture("ch_merge", [
      { id: "m_601", seq: 601, createdAt: "2026-08-15T00:10:01.000Z" },
      { id: "m_603", seq: 603, createdAt: "2026-08-15T00:10:03.000Z" },
    ])
    const authorProfile = profileResourceFixture({ id: m601!.authorId, name: m601!.authorName ?? "User" })
    await publishCommunityMessages(client, {
      channelId: "ch_merge",
      messages: [m601!, m603!],
      profiles: [authorProfile],
      proof: { token: captureCommunityLiveSnapshotToken(client, "ch_merge") },
    })

    const merged = mergeContiguousTailMessagesIntoPage(client, "ch_merge", freshPage)
    expect(merged.messages.map((m) => m.seq)).toEqual([599, 600, 601])
    expect(merged.latestSeq).toBe(601)
    expect(merged.newestCursor).toBe("2026-08-15T00:10:01.000Z|m_601")
  })

  it("re-tracks a repair query that transitions idle -> refetch so cancelMessageRepairs still cancels it (P1-1)", async () => {
    const { client } = await createCommunityQueryOwner("a")
    const scopeId = "ch-idle-refetch"
    const key = communityKeys.channelMessages(scopeId)
    const { unsubscribe } = seedActiveQuery(client, key)
    try {
      // 1. First repair fails terminally and transitions to idle
      apiFetchMock.mockRejectedValueOnce(new ApiError("boom", 500))
      const options = { ...messageReconcileOptions(client, { kind: "channel", scopeId }, key), retry: false }
      await client.query(options).catch(() => undefined)

      const repairKey = [...key, "reconcile"] as const
      const repairQuery = client.getQueryCache().find({ queryKey: repairKey, exact: true })
      expect(repairQuery).toBeDefined()
      expect(repairQuery?.state.fetchStatus).toBe("idle")

      // Calling cancelMessageRepairs while idle prunes any stale hash from activeRepairHashes
      await cancelMessageRepairs(client)

      // 2. Later refetch directly on the existing repair query (simulating reconnect/focus/manual retry)
      let abortSignal: AbortSignal | undefined
      apiFetchMock.mockImplementationOnce(
        (_path: string, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            abortSignal = init?.signal
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })
          }),
      )
      const refetchPromise = repairQuery!.fetch().catch((err) => err)
      await vi.waitFor(() => expect(abortSignal).toBeDefined())
      expect(repairQuery!.state.fetchStatus).toBe("fetching")
      expect(abortSignal?.aborted).toBe(false)

      // 3. cancelMessageRepairs MUST still find and cancel this refetched repair query
      await cancelMessageRepairs(client)
      await refetchPromise
      expect(abortSignal?.aborted).toBe(true)
    } finally {
      unsubscribe()
      client.clear()
    }
  })
})
