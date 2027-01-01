import { messageReadPageFixture } from "@/test/community-resource-fixtures"
import { messageResourceFixture, currentCommunityEventFixture, forumSidebarEnvelopeFixture } from "@/test/community-resource-fixtures"
import { getCapturedRuntime } from "../../test/community-ws/test-harness"
import { act } from "@/test/react-dom-harness"
import { conversationEntryFixture, conversationEntryTarget } from "@/test/conversation-entry-fixtures"
import { CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS, conversationEntryOptions, publishConversationEntry } from "@/lib/community/navigation/conversation-entry"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { ConversationReadTimeoutError } from "@/lib/community/navigation/conversation-read"
import { useMessages } from "./use-messages"
import { canonicalRegistry } from "../../test/community-ws/test-harness"
import { FOREGROUND_RECONCILE_DEDUP_WINDOW_MS, reconcileCommunityWsReconnect } from "@/lib/community/ws/reconnect"
import { communityWsReconnectPolicies } from "@/lib/community/ws/registry"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_BOT_RUNTIME_RESYNC_EVENT, COMMUNITY_CONTRACT_VERSION } from "@alook/shared"
import { QueryObserver } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { messageWindowPage } from "@/lib/community/models/message"
import { useCommunityStore } from "@/stores/community"
import { useCommunityWsStore } from "@/stores/community/ws"
import {
  capturedOnMessage,
  capturedOnReconnect,
  capturedQueryClient,
  capturedUseUserWsOptions,
  cleanupCommunityWsHarness,
  flushEffects,
  getCommunityApiFetchMock,
  getStableSend,
  messageCreate,
  mountHook,
  mountCanonicalHook,
  resetCommunityWsHarness,
  resetHookMemoization,
  unmountHook,
  seedCanonicalMessages,
} from "../../test/community-ws/test-harness"

const subscriptions: Array<() => void> = []
const message = (channelId: string, id: string, seq = 1) => messageResourceFixture({
  channelId,
  id, seq, type: "chat" as const, content: id, authorId: "author",
  createdAt: new Date(Date.UTC(2026, 7, 15, 0, 0, seq)).toISOString(),
})
const page = (channelId: string, id: string) => (messageReadPageFixture({ messages: [message(channelId, id)], latestSeq: 1, hasMore: false }))

function seed(id: string, kind: "channel" | "dm" = "channel") {
  const key = kind === "channel" ? communityKeys.channelMessages(id) : communityKeys.dmMessages(id)
  seedCanonicalMessages(id, [message(id, `old-${id}`)])
  capturedQueryClient.setQueryData(key, { pages: [messageWindowPage(page(id, `old-${id}`))], pageParams: [{ mode: "newest" }] })
  const observer = new QueryObserver(capturedQueryClient, {
    queryKey: key,
    queryFn: async () => ({ pages: [messageWindowPage(page(id, `query-${id}`))], pageParams: [{ mode: "newest" }] }),
    staleTime: Infinity,
  })
  subscriptions.push(observer.subscribe(() => undefined))
  return key
}

async function mountWarmEntryRecovery(recover: (fresh: ReturnType<typeof conversationEntryFixture>) => Promise<ReturnType<typeof conversationEntryFixture>>) {
  const packet = conversationEntryFixture()
  packet.viewerId = "u_me"
  packet.channel.creatorId = "u_me"
  const target = conversationEntryTarget
  await act(async () => {
    const resource = await publishConversationEntry(capturedQueryClient, target, packet, {
      token: captureCommunityLiveSnapshotToken(capturedQueryClient, target.channelId),
    })
    capturedQueryClient.setQueryData(conversationEntryOptions(capturedQueryClient, target).queryKey, resource, { updatedAt: Date.now() - (CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS + 1_000) })
    getCapturedRuntime().ui.actions.subscribe({ channelId: target.channelId })
  })
  const fresh = { ...packet, messages: [...packet.messages, { ...packet.messages[0], id: "m2", seq: 2, content: "Foreground body" }],
    page: { ...packet.page, latestSeq: 2 },
    newBoundary: { afterSeq: 1, target: { id: "m2", seq: 2, channelId: target.channelId, authorId: "peer" } },
  }
  const entries: Array<{ path: string; signal: AbortSignal | undefined }> = []
  getCommunityApiFetchMock().mockImplementation(async (path, options) => {
    if (String(path).includes("entry=1")) {
      entries.push({ path: String(path), signal: (options as { signal?: AbortSignal } | undefined)?.signal })
      if (entries.length === 1) throw new ConversationReadTimeoutError()
      return recover(fresh)
    }
    if (path === "/api/community/channels/c1/messages?includeRefs=1") {
      return messageReadPageFixture({ ...fresh.page, messages: fresh.messages, profiles: fresh.profiles })
    }
    throw new Error(`unexpected entry recovery request: ${String(path)}`)
  })
  const feed = await mountCanonicalHook(() => useMessages(target.channelId, { serverId: target.serverId }))
  await vi.waitFor(() => expect(feed.result.current.targetLoadError).toBeInstanceOf(ConversationReadTimeoutError))
  await mountHook({ viewerUserId: "u_me" })
  flushEffects()
  const entryQuery = capturedQueryClient.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries(target.channelId), type: "active" })[0]!
  return { feed, fresh, entries, entryQuery }
}

beforeEach(resetCommunityWsHarness)
afterEach(async () => {
  for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
  await cleanupCommunityWsHarness()
})

describe("community foreground message reconciliation", () => {
  it("recovers entry metadata and public New admission after a warm timeout and foreground window publication", async () => {
    const packet = conversationEntryFixture()
    packet.viewerId = "u_me"
    packet.channel.creatorId = "u_me"
    const client = capturedQueryClient
    const target = conversationEntryTarget
    const resource = await publishConversationEntry(client, target, packet, {
      token: captureCommunityLiveSnapshotToken(client, target.channelId),
    })
    client.setQueryData(conversationEntryOptions(client, target).queryKey, resource, { updatedAt: Date.now() - (CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS + 1_000) })
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: target.channelId }) })
    let rejectEntry!: (error: Error) => void
    const entryTransport = new Promise<never>((_, reject) => { rejectEntry = reject })
    const fresh = { ...packet, messages: [...packet.messages, { ...packet.messages[0], id: "m2", seq: 2, content: "Foreground body" }],
      page: { ...packet.page, latestSeq: 2 },
      newBoundary: { afterSeq: 1, target: { id: "m2", seq: 2, channelId: target.channelId, authorId: "peer" } },
    }
    const requests: Array<Record<string, unknown>> = []
    let entryRequests = 0
    getCommunityApiFetchMock().mockImplementation(async (path, options) => {
      const request = { order: requests.length + 1, path: String(path),
        observation: (options as { observation?: unknown } | undefined)?.observation,
        account: (options as { authenticationAccount?: string } | undefined)?.authenticationAccount,
        result: "pending" }
      requests.push(request)
      if (String(path).includes("entry=1")) {
        entryRequests += 1
        if (entryRequests === 1) {
          try { return await entryTransport } finally { request.result = "ConversationReadTimeoutError" }
        }
        request.result = "authoritative-entry"
        return fresh
      }
      if (path === "/api/community/channels/c1/messages?includeRefs=1") {
        request.result = "message-window"
        return messageReadPageFixture({ ...fresh.page, messages: fresh.messages, profiles: fresh.profiles })
      }
      throw new Error(`unexpected combined recovery request: ${String(path)}`)
    })
    const feed = await mountCanonicalHook(() => useMessages(target.channelId, { serverId: target.serverId }))
    const samples: Array<Record<string, unknown>> = []
    const sample = (phase: string) => {
      const current = feed.result.current
      const value = { phase, account: getCapturedRuntime().ws.get().profileViewerId,
        ids: current.messages.map(row => row.id), windowIds: current.messageWindow?.pages.flatMap(page => page.messages.map(row => row.id)),
        originalWindow: current.messageWindow === originalWindow,
        displayReady: current.initialDisplayReady, positionKnown: current.initialPositionKnown,
        positionDataState: current.positionDataState, targetPositionDataState: current.targetPositionDataState,
        targetError: current.targetLoadError?.name ?? null, initialError: current.initialLoadError?.name ?? null,
        entryCanRead: current.entryCanRead, readSnapshotFetching: current.readSnapshotFetching,
        readSnapshot: current.readSnapshot, boundary: current.newBoundary ?? "unqualified",
      }
      samples.push(value)
      return value
    }
    const originalWindow = feed.result.current.messageWindow
    try {
      await vi.waitFor(() => expect(entryRequests).toBe(1))
      const refreshing = sample("warm-entry-refresh-held")
      expect(refreshing.ids).toEqual(["m1"])
      expect(refreshing.displayReady).toBe(true)
      await mountHook({ viewerUserId: "u_me" })
      flushEffects()
      await act(async () => { rejectEntry(new ConversationReadTimeoutError()) })
      await vi.waitFor(() => expect(feed.result.current.targetLoadError).toBeInstanceOf(ConversationReadTimeoutError))
      const failed = sample("entry-timeout-body-retained")
      expect(failed.ids).toEqual(["m1"])
      expect(failed.originalWindow).toBe(true)
      expect(failed.displayReady).toBe(true)
      expect(failed.boundary).toBe("unqualified")
      await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
      await vi.waitFor(() => expect(feed.result.current.messages.map(row => row.id)).toEqual(["m1", "m2"]))
      const foreground = sample("foreground-window-published")
      expect(foreground.windowIds).toEqual(["m1", "m2"])
      expect(foreground.entryCanRead).toBe(true)
      expect(feed.result.current.targetLoadError).toBeNull()
      expect(feed.result.current.newBoundary).toEqual(fresh.newBoundary)
    } finally {
      console.info("entry-foreground317-observations " + JSON.stringify({ requests, samples }))
    }
  })

  it("keeps cached display and the real entry error when foreground authority recovery also times out", async () => {
    const { feed, entries } = await mountWarmEntryRecovery(async () => { throw new ConversationReadTimeoutError() })
    const snapshot = feed.result.current.readSnapshot
    await act(async () => { await expect(capturedUseUserWsOptions!.onForeground!()).rejects.toThrow("focused messages failed") })
    await vi.waitFor(() => expect(feed.result.current.messages.map(row => row.id)).toEqual(["m1", "m2"]))
    expect(feed.result.current.initialDisplayReady).toBe(true)
    expect(feed.result.current.readSnapshot).toEqual(snapshot)
    expect(feed.result.current.positionDataState).toBe("ready")
    expect(feed.result.current.targetLoadError).toBeInstanceOf(ConversationReadTimeoutError)
    expect(feed.result.current.newBoundary).toBeUndefined()
    expect(entries).toHaveLength(2)
    expect(entries[1]!.path).toBe(entries[0]!.path)
  })

  it("shares held entry recovery across foreground, initial authentication and reconnect", async () => {
    let release!: (value: ReturnType<typeof conversationEntryFixture>) => void
    const held = new Promise<ReturnType<typeof conversationEntryFixture>>(resolve => { release = resolve })
    const { feed, fresh, entries, entryQuery } = await mountWarmEntryRecovery(() => held)
    const snapshot = feed.result.current.readSnapshot
    let foreground!: void | Promise<void>, initialAuthentication!: void | Promise<void>, duplicate!: void | Promise<void>, reconnect!: Promise<unknown>
    act(() => { foreground = capturedUseUserWsOptions!.onForeground!() })
    await vi.waitFor(() => expect(entries).toHaveLength(2))
    act(() => {
      duplicate = capturedUseUserWsOptions!.onForeground!()
      initialAuthentication = capturedUseUserWsOptions!.onInitialAuthenticated!()
      reconnect = reconcileCommunityWsReconnect(capturedQueryClient, 0, {
        excludePolicies: communityWsReconnectPolicies.filter(policy => policy !== "focused-messages"),
      })
    })
    expect(entries).toHaveLength(2)
    expect(entries[1]!.path).toBe(entries[0]!.path)
    expect(entries[1]!.signal?.aborted).toBe(false)
    expect(capturedQueryClient.getQueryCache().get(entryQuery.queryHash)).toBe(entryQuery)
    expect(feed.result.current.messages.some(row => row.id === "m1")).toBe(true)
    expect(feed.result.current.readSnapshot).toEqual(snapshot)
    await act(async () => { release(fresh); await Promise.all([foreground, initialAuthentication, duplicate, reconnect]) })
    await vi.waitFor(() => expect(feed.result.current.targetLoadError).toBeNull())
    expect(feed.result.current.newBoundary).toEqual(fresh.newBoundary)
    expect(feed.result.current.readSnapshot).toEqual(snapshot)
    expect(entries).toHaveLength(2)
    expect(capturedQueryClient.getQueryCache().get(entryQuery.queryHash)).toBe(entryQuery)
  })

  it.each(["account", "access"] as const)("rejects a held foreground entry after %s retirement", async reason => {
    let release!: (value: ReturnType<typeof conversationEntryFixture>) => void
    const held = new Promise<ReturnType<typeof conversationEntryFixture>>(resolve => { release = resolve })
    const { feed, fresh, entries, entryQuery } = await mountWarmEntryRecovery(() => held)
    let foreground!: void | Promise<void>
    act(() => { foreground = capturedUseUserWsOptions!.onForeground!() })
    const settled = Promise.allSettled([foreground])
    await vi.waitFor(() => expect(entries).toHaveLength(2))
    await act(async () => {
      if (reason === "account") getCapturedRuntime().ws.actions.activateProfileAccount("other")
      else getCapturedRuntime().ws.actions.revokeChannelAccess("s1", "c1")
    })
    const late = { ...fresh, messages: [...fresh.messages, { ...fresh.messages[0], id: "retired-entry-only", seq: 3 }],
      page: { ...fresh.page, latestSeq: 3 },
      newBoundary: { afterSeq: 1, target: { id: "retired-entry-only", channelId: "c1", seq: 3, authorId: "peer" } },
    }
    await act(async () => { release(late); await settled })
    expect(canonicalRegistry!.collections.messages.has("retired-entry-only")).toBe(false)
    expect(feed.result.current.messages.some(row => row.id === "retired-entry-only")).toBe(false)
    expect(feed.result.current.newBoundary?.target?.id).not.toBe("retired-entry-only")
    const entryCalls = entries.length
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(entries).toHaveLength(entryCalls)
    expect(capturedQueryClient.getQueryCache().get(entryQuery.queryHash)?.state.data).not.toMatchObject({ newBoundaryAtEntry: late.newBoundary })
  })

  it("leaves a recovered fresh entry alone on the next foreground", async () => {
    const { feed, entries } = await mountWarmEntryRecovery(async fresh => fresh)
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    await vi.waitFor(() => expect(feed.result.current.targetLoadError).toBeNull())
    expect(entries).toHaveLength(2)
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(entries).toHaveLength(2)
    expect(feed.result.current.messages.map(row => row.id)).toEqual(["m1", "m2"])
  })

  it("does not revive the failed entry after its last consumer leaves", async () => {
    const { feed, entries } = await mountWarmEntryRecovery(async fresh => fresh)
    act(() => feed.unmount())
    getCommunityApiFetchMock().mockClear()
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(entries).toHaveLength(1)
    const entryCalls = getCommunityApiFetchMock().mock.calls.filter(([path]) => String(path).includes("/channels/c1/messages"))
    expect(entryCalls).toHaveLength(0)
  })

  it.each(["split", "dm"] as const)("reconciles focused %s messages and active attention while transport access is disconnected", async (layout) => {
    const secondary = Symbol("parent")
    if (layout === "split") {
      await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "primary" }) })
      await act(async () => { getCapturedRuntime().ui.actions.claimSecondaryChannel(secondary, "parent") })
      seed("primary")
      seed("parent")
    } else {
      await act(async () => { getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm" }) })
      seed("dm", "dm")
    }
    seed("unrelated")
    await mountHook()
    flushEffects()
    await act(async () => { getCapturedRuntime().ws.actions.markAccessDisconnected() })
    getCommunityApiFetchMock().mockImplementation(async (path) => {
      if (path === "/api/community/users/me/attention") {
        return { resources: { viewerId: "u_me", servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] }, scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
      }
      return page(String(path).split("/")[4]!, String(path))
    })
    const invalidate = vi.spyOn(capturedQueryClient, "invalidateQueries")
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    const messagePaths = getCommunityApiFetchMock().mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.includes("/messages"))
    expect(messagePaths).toEqual(layout === "split" ? [
      "/api/community/channels/primary/messages?includeRefs=1",
      "/api/community/channels/parent/messages?includeRefs=1",
    ] : ["/api/community/channels/dm/messages?includeRefs=1"])
    expect(getCommunityApiFetchMock().mock.calls.some(([path]) => path === "/api/community/users/me/attention")).toBe(true)
    expect(invalidate.mock.calls.some(([filters]) => {
      const key = filters?.queryKey as unknown[] | undefined
      return Array.isArray(key) && key.includes("messages")
    })).toBe(false)
    if (layout === "split") {
      await act(async () => { getCapturedRuntime().ui.actions.releaseSecondaryChannel(secondary) })
      getCommunityApiFetchMock().mockClear()
      await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
      expect(getCommunityApiFetchMock().mock.calls
        .map(([path]) => String(path))
        .filter((path) => path.includes("/messages"))).toEqual([
        "/api/community/channels/primary/messages?includeRefs=1",
      ])
    }
  })

  it("shares a held foreground window with reconnect and a later gap frame without duplicate cancellation", async () => {
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentServerId("server") })
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "focused" }) })
    const key = seed("focused")
    await mountHook()
    flushEffects()
    let release: ((value: unknown) => void) | undefined
    getCommunityApiFetchMock().mockImplementation(async (path) => {
      if (path === "/api/community/channels/focused/messages?includeRefs=1") {
        if (release) {
          const urls = getCommunityApiFetchMock().mock.calls.map(([url]) => url)
          throw new Error(`unexpected duplicate snapshot: ${JSON.stringify(urls)}`)
        }
        return new Promise((resolve) => {
          release = resolve
        })
      }
      if (String(path).includes("/messages?since=")) return messageReadPageFixture({
        messages: [message("focused", "missed", 2), message("focused", "live", 3)], latestSeq: 3, hasMoreNewer: false,
      })
      if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (String(path).startsWith("/api/community/users/me/attention")) return { resources: { viewerId: "u_me", servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] }, scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
      throw new Error(`unexpected fetch: ${String(path)}`)
    })
    const cancel = vi.spyOn(capturedQueryClient, "cancelQueries")
    let foreground!: void | Promise<void>; act(() => { foreground = capturedUseUserWsOptions!.onForeground!() })
    await vi.waitFor(() => expect(release).toBeTypeOf("function"))
    let duplicate!: void | Promise<void>
    act(() => { duplicate = capturedUseUserWsOptions!.onForeground!() })
    expect(capturedQueryClient.getQueryState([...key, "reconcile"])?.fetchStatus).toBe("fetching")
    const event = messageCreate("focused", "live")
    event.message.seq = 3
    await act(async () => { capturedOnMessage!(currentCommunityEventFixture(event)) })
    await Promise.resolve()
    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/channels/focused/messages?includeRefs=1")).toHaveLength(1)
    expect(
      cancel.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(key)),
    ).toHaveLength(1)
    await act(async () => {
      release!(page("focused", "snapshot-before-gap"))
    })
    await act(async () => {
      await Promise.all([foreground, duplicate])
    })
    expect(
      getCommunityApiFetchMock().mock.calls.filter(([path]) => String(path).includes("/channels/focused/messages")),
    ).toHaveLength(2)
    expect(
      cancel.mock.calls.filter(([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(key)),
    ).toHaveLength(1)
  })

  it("cancels a stale in-flight focused-message repair at handleReconnect without touching unrelated channels and lands post-reconnect msg 101", async () => {
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentServerId("server") })
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "focused" }) })
    const msg99 = message("focused", "m-99", 99)
    const focusedKey = communityKeys.channelMessages("focused")
    seedCanonicalMessages("focused", [msg99])
    capturedQueryClient.setQueryData(focusedKey, {
      pages: [messageWindowPage(messageReadPageFixture({ messages: [msg99], latestSeq: 99, hasMore: false, hasMoreNewer: false }))],
      pageParams: [{ mode: "newest" }],
    })
    const focusedObserver = new QueryObserver(capturedQueryClient, {
      queryKey: focusedKey,
      queryFn: async () => ({
        pages: [messageWindowPage(messageReadPageFixture({ messages: [msg99], latestSeq: 99, hasMore: false, hasMoreNewer: false }))],
        pageParams: [{ mode: "newest" }],
      }),
      staleTime: Infinity,
    })
    subscriptions.push(focusedObserver.subscribe(() => undefined))
    const unrelatedKey = seed("unrelated")
    await mountHook()
    flushEffects()

    const releases: Array<{ signal?: AbortSignal; resolve: (value: unknown) => void }> = []
    let unrelatedRelease!: (value: unknown) => void
    let unrelatedSignal: AbortSignal | undefined
    getCommunityApiFetchMock().mockImplementation(async (path, opts) => {
      const signal = (opts as { signal?: AbortSignal } | undefined)?.signal
      if (path === "/api/community/channels/focused/messages?includeRefs=1") {
        return new Promise((resolve) => { releases.push({ signal, resolve }) })
      }
      if (path === "/api/community/channels/unrelated/messages?includeRefs=1") {
        unrelatedSignal = signal
        return new Promise((resolve) => { unrelatedRelease = resolve })
      }
      if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (String(path).startsWith("/api/community/users/me/attention")) {
        return { resources: { viewerId: "u_me", servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] }, scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
      }
      throw new Error(`unexpected fetch: ${String(path)}`)
    })

    // Start an unrelated channel repair and a pre-reconnect focused foreground repair.
    const { reconcileWindow } = await import("@/lib/community/messages/message-reconcile")
    const unrelatedRepair = reconcileWindow(capturedQueryClient, { kind: "channel", scopeId: "unrelated" }, unrelatedKey, 0)
    await vi.waitFor(() => expect(unrelatedRelease).toBeTypeOf("function"))

    let foreground!: void | Promise<void>
    act(() => { foreground = capturedUseUserWsOptions!.onForeground!() })
    await vi.waitFor(() => expect(releases).toHaveLength(1))

    // Reconnect boundary (covers both fresh auth.ok and retained-socket pong) cancels the stale focused repair
    // and starts a fresh post-reconnect read without canceling the unrelated channel repair.
    let reconnect!: void | Promise<void>
    act(() => { reconnect = capturedOnReconnect!({ reconnectDurationMs: 800 }) })
    await vi.waitFor(() => expect(releases).toHaveLength(2))

    expect(releases[0]!.signal?.aborted).toBe(true)
    expect(unrelatedSignal?.aborted).toBe(false)

    // Even if the stale pre-reconnect response resolves late with seq 100, the fresh post-reconnect read lands seq 101.
    const msg100 = message("focused", "m-100", 100)
    const msg101 = message("focused", "m-101", 101)
    await act(async () => {
      releases[0]!.resolve(messageReadPageFixture({ messages: [msg99, msg100], latestSeq: 100, hasMore: false, hasMoreNewer: false }))
      releases[1]!.resolve(messageReadPageFixture({ messages: [msg99, msg100, msg101], latestSeq: 101, hasMore: false, hasMoreNewer: false }))
      unrelatedRelease(page("unrelated", "unrelated-fresh"))
      await Promise.all([foreground, reconnect, unrelatedRepair])
    })

    const ids = capturedQueryClient.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(focusedKey)
      ?.pages.flatMap((entry) => entry.messages.map((row) => row.id))
    expect(ids).toContain("m-101")
  })

  it("chains a fresh post-reconnect focused read after an in-flight uncached initial window fetch completes", async () => {
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentServerId("server") })
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "uncached" }) })
    const key = communityKeys.channelMessages("uncached")
    let releaseInitial!: (value: unknown) => void
    const observer = new QueryObserver(capturedQueryClient, {
      queryKey: key,
      queryFn: () => new Promise((resolve) => { releaseInitial = resolve }),
      staleTime: Infinity,
    })
    subscriptions.push(observer.subscribe(() => undefined))
    await vi.waitFor(() => expect(releaseInitial).toBeTypeOf("function"))

    await mountHook()
    flushEffects()

    const msg100 = message("uncached", "m-100", 100)
    const msg101 = message("uncached", "m-101", 101)
    getCommunityApiFetchMock().mockImplementation(async (path) => {
      if (path === "/api/community/channels/uncached/messages?includeRefs=1") {
        return messageReadPageFixture({ messages: [msg100, msg101], latestSeq: 101, hasMore: false })
      }
      if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (String(path).startsWith("/api/community/users/me/attention")) {
        return { resources: { viewerId: "u_me", servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] }, scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
      }
      throw new Error(`unexpected fetch: ${String(path)}`)
    })

    let reconnect!: void | Promise<void>
    act(() => { reconnect = capturedOnReconnect!({ reconnectDurationMs: 500 }) })

    // Pre-reconnect uncached initial fetch resolves with only seq 100; reconnect must follow up with a fresh fetch landing seq 101.
    await act(async () => {
      seedCanonicalMessages("uncached", [msg100])
      releaseInitial({
        pages: [messageWindowPage(messageReadPageFixture({ messages: [msg100], latestSeq: 100, hasMore: false }))],
        pageParams: [{ mode: "newest" }],
      })
      await reconnect
    })

    const ids = capturedQueryClient.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)
      ?.pages.flatMap((entry) => entry.messages.map((row) => row.id))
    expect(ids).toContain("m-101")
    expect(
      getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/channels/uncached/messages?includeRefs=1"),
    ).toHaveLength(1)
  })

  it("refreshes active untagged, tagged, thread-parent, and multi-page forumFeeds on foreground with zero requests when inactive", async () => {
    await act(async () => {
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_forum")
      getCapturedRuntime().ui.actions.subscribe({ channelId: "forum_1" })
    })
    await mountHook({ viewerUserId: "u_me" })
    flushEffects()

    getCommunityApiFetchMock().mockImplementation(async (path) => {
      if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (String(path).startsWith("/api/community/users/me/attention")) {
        return { resources: { viewerId: "u_me", servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] }, scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
      }
      throw new Error(`unexpected fetch: ${String(path)}`)
    })

    // 1. Inactive cached forum feed -> zero requests on foreground.
    const inactiveKey = communityKeys.forumFeed("forum_inactive", null)
    const inactiveFn = vi.fn(async () => ({ pages: [{ threads: [] }], pageParams: [null] }))
    capturedQueryClient.setQueryData(inactiveKey, { pages: [{ threads: [] }], pageParams: [null] })
    const inactiveObserver = new QueryObserver(capturedQueryClient, {
      queryKey: inactiveKey,
      queryFn: inactiveFn,
      staleTime: Infinity,
      enabled: false,
    })
    subscriptions.push(inactiveObserver.subscribe(() => undefined))
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(inactiveFn).not.toHaveBeenCalled()

    // 2. Active untagged (multi-page InfiniteData) and tagged forum feeds refresh on foreground.
    const { InfiniteQueryObserver } = await import("@tanstack/react-query")
    const fetchedAllPages: Array<string | null> = []
    let tagPageFetches = 0
    const allFeedObserver = new InfiniteQueryObserver(capturedQueryClient, {
      queryKey: communityKeys.forumFeed("forum_1", null),
      initialPageParam: null as string | null,
      getNextPageParam: (lastPage: { threads: string[]; nextCursor: string | null }) => lastPage.nextCursor ?? undefined,
      queryFn: async ({ pageParam }) => {
        fetchedAllPages.push(pageParam)
        if (pageParam === null) return { threads: ["p1"], nextCursor: "c2" }
        return { threads: ["p2"], nextCursor: null }
      },
      staleTime: Infinity,
    })
    const taggedFeedObserver = new InfiniteQueryObserver(capturedQueryClient, {
      queryKey: communityKeys.forumFeed("forum_1", "bug"),
      initialPageParam: null as string | null,
      getNextPageParam: () => undefined,
      queryFn: async () => {
        tagPageFetches += 1
        return { threads: ["bug-1"], nextCursor: null }
      },
      staleTime: Infinity,
    })
    subscriptions.push(allFeedObserver.subscribe(() => undefined))
    subscriptions.push(taggedFeedObserver.subscribe(() => undefined))
    await vi.waitFor(() => {
      expect(allFeedObserver.getCurrentResult().isSuccess).toBe(true)
      expect(taggedFeedObserver.getCurrentResult().isSuccess).toBe(true)
    })
    expect(fetchedAllPages).toEqual([null])
    expect(tagPageFetches).toBe(1)
    // Load page 2 (multi-page scroll).
    await act(async () => { await allFeedObserver.fetchNextPage() })
    expect(fetchedAllPages).toEqual([null, "c2"])

    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(fetchedAllPages).toEqual([null, "c2", null, "c2"])
    expect(tagPageFetches).toBe(2)

    // 3. Thread-detail coexistence: focused on a child thread whose parentChannelId is forum_1 still refreshes active forum_1 feed.
    await act(async () => {
      getCapturedRuntime().ws.get().channelAccessScopes.set("thread_1", {
        serverId: "srv_forum",
        parentChannelId: "forum_1",
        generation: 0,
        revoked: false,
      })
      getCapturedRuntime().ui.actions.subscribe({ channelId: "thread_1" })
    })
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(fetchedAllPages).toEqual([null, "c2", null, "c2", null, "c2"])
    expect(tagPageFetches).toBe(3)
  })

  it("reconciles a new target independently and never applies the previous target response to it", async () => {
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "a" }) })
    seed("a")
    const currentKey = seed("b")
    await mountHook()
    flushEffects()
    let releaseOld!: (value: unknown) => void
    getCommunityApiFetchMock().mockImplementation(async (path) => {
      if (path === "/api/community/channels/a/messages?includeRefs=1") {
        return new Promise((resolve) => {
          releaseOld = resolve
        })
      }
      if (path === "/api/community/channels/b/messages?includeRefs=1") return page("b", "current-b")
      throw new Error(`unexpected fetch: ${String(path)}`)
    })
    let old!: void | Promise<void>; act(() => { old = capturedUseUserWsOptions!.onForeground!() })
    await vi.waitFor(() => expect(releaseOld).toBeTypeOf("function"))
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "b" }) })
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    await act(async () => { releaseOld(page("a", "late-a")) })
    await act(async () => { await old })
    expect(capturedQueryClient.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(currentKey)?.pages.flatMap((entry) => entry.messages.map((row) => row.id))).toEqual(["old-b", "current-b"])
  })

  it("does not let an old account callback start work after the same hook renders another account", async () => {
    await act(async () => { getCapturedRuntime().ws.actions.activateProfileAccount("a") })
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "account-target" }) })
    seed("account-target")
    await mountHook({ viewerUserId: "a" })
    flushEffects()
    const old = capturedUseUserWsOptions!.onForeground!
    await act(async () => { getCapturedRuntime().ws.actions.activateProfileAccount("b") })
    await old()
    expect(getCommunityApiFetchMock()).not.toHaveBeenCalled()
    resetHookMemoization()
    await mountHook({ viewerUserId: "b" })
    await old()
    expect(getCommunityApiFetchMock()).not.toHaveBeenCalled()
    getCommunityApiFetchMock().mockImplementation(async (path) => {
      if (path === "/api/community/channels/account-target/messages?includeRefs=1") {
        return page("account-target", "current-account")
      }
      if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (String(path).startsWith("/api/community/users/me/attention")) {
        return { resources: { viewerId: "b", servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] }, scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
      }
      throw new Error(`unexpected fetch: ${String(path)}`)
    })
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(
      getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/channels/account-target/messages?includeRefs=1"),
    ).toHaveLength(1)
  })

  it("does not let a disposed owner start work from an old foreground callback", async () => {
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "disposed" }) })
    seed("disposed")
    await mountHook()
    flushEffects()
    const old = capturedUseUserWsOptions!.onForeground!
    const authenticate = capturedUseUserWsOptions!.onAuthenticated!
    const reconnect = capturedOnReconnect!
    unmountHook()
    await Promise.all([old(), authenticate(), reconnect({ reconnectDurationMs: 1_000 })])
    expect(getCommunityApiFetchMock()).not.toHaveBeenCalled()
  })

  it("reconciles active core visible lists in parallel on foreground and deduplicates the following reconnect", async () => {
    vi.useFakeTimers()
    await act(async () => {
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_active")
      getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_visible" })
    })
    seed("ch_visible")

    let dmFetches = 0
    let serversFetches = 0
    let activeServerFetches = 0
    const subscribeActive = (queryKey: readonly unknown[], onFetch: () => void) => {
      const queryFn = async () => {
        onFetch()
        return { ok: true }
      }
      const observer = new QueryObserver(capturedQueryClient, {
        queryKey,
        queryFn,
        staleTime: Infinity,
      })
      subscriptions.push(observer.subscribe(() => undefined))
    }
    subscribeActive(communityKeys.dms(), () => { dmFetches += 1 })
    subscribeActive(communityKeys.servers(), () => { serversFetches += 1 })
    subscribeActive(communityKeys.server("srv_active"), () => { activeServerFetches += 1 })
    capturedQueryClient.setQueryData(communityKeys.server("srv_inactive"), { id: "srv_inactive" })

    await vi.waitFor(() => {
      expect(dmFetches).toBe(1)
      expect(serversFetches).toBe(1)
      expect(activeServerFetches).toBe(1)
    })

    await mountHook({ viewerUserId: "u_me" })
    flushEffects()

    getCommunityApiFetchMock().mockImplementation(async (path) => {
      const url = String(path)
      if (url === "/api/community/users/me/attention") {
        return { resources: { viewerId: "u_me", servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] }, scopes: [], items: [], limit: 50, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
      }
      if (url === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (url.startsWith("/api/community/servers/srv_active/channels?")) {
        return { ...forumSidebarEnvelopeFixture("srv_active", [], "u_me"), serverNow: "2026-11-30T00:00:00.000Z" }
      }
      if (url === "/api/community/channels/ch_visible/messages?includeRefs=1") {
        return page("ch_visible", "fg-msg")
      }
      if (url === "/api/community/users/u_me/profile") {
        return { id: "u_me", name: "Me", discriminator: "0001", image: null, avatar: null, avatarVersion: 1, aboutMe: "", bannerColor: null, mutualServers: 0, statusEmoji: null, statusText: null, kind: "human" }
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    getCommunityApiFetchMock().mockClear()

    // Simulate long-suspend foreground recovery: onForeground starts, then
    // retireSocket fires onDisconnect in the same synchronous turn before
    // the replacement WS authenticates and triggers onReconnect.
    let foregroundWork!: void | Promise<void>
    act(() => {
      foregroundWork = capturedUseUserWsOptions!.onForeground!()
      capturedUseUserWsOptions!.onDisconnect!()
    })
    await act(async () => { await foregroundWork })

    expect(dmFetches).toBe(2)
    expect(serversFetches).toBe(2)
    expect(activeServerFetches).toBe(2)
    expect(
      getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/channels/ch_visible/messages?includeRefs=1"),
    ).toHaveLength(1)

    await act(async () => { await capturedOnReconnect!({ reconnectDurationMs: 0 }) })

    // Reconnect within the dedup window still deduplicates server-rail and active-server,
    // never skips authoritative post-reconnect reads for
    // focused-messages and active inbox-dms, and marks inactive cached servers stale locally.
    expect(dmFetches).toBe(3)
    expect(serversFetches).toBe(2)
    expect(activeServerFetches).toBe(2)
    expect(
      getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/channels/ch_visible/messages?includeRefs=1"),
    ).toHaveLength(2)
    expect(capturedQueryClient.getQueryState(communityKeys.server("srv_inactive"))?.isInvalidated).toBe(true)

    // A new disconnect AFTER the foreground run completed invalidates remaining list dedup so the next reconnect refetches fresh.
    act(() => { capturedUseUserWsOptions!.onDisconnect!() })
    await act(async () => { await capturedOnReconnect!({ reconnectDurationMs: 0 }) })
    expect(dmFetches).toBe(4)
    expect(serversFetches).toBeGreaterThanOrEqual(3)
    expect(activeServerFetches).toBe(3)
    expect(
      getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/channels/ch_visible/messages?includeRefs=1"),
    ).toHaveLength(3)

    // Dedup also expires naturally once the window elapses.
    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(dmFetches).toBe(5)
    vi.advanceTimersByTime(FOREGROUND_RECONCILE_DEDUP_WINDOW_MS + 1)
    await act(async () => { await capturedOnReconnect!({ reconnectDurationMs: 0 }) })
    expect(dmFetches).toBe(6)
    vi.useRealTimers()
  })

  it("cancels wedged in-flight queries and refetches active views on network change without canceling mutations or clearing cached data", async () => {
    await act(async () => { getCapturedRuntime().ui.actions.subscribe({ channelId: "net-ch" }) })
    const msgKey = seed("net-ch")

    // Mount an active non-core query (e.g. machines) that stalls on the old network.
    const signals: Array<AbortSignal | undefined> = []
    let machineAttempts = 0
    const machinesObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.machines(),
      queryFn: ({ signal }) => {
        machineAttempts += 1
        signals.push(signal)
        if (machineAttempts === 1) {
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
          })
        }
        return Promise.resolve([{ id: "m1" }])
      },
      retry: false,
      staleTime: Infinity,
    })
    subscriptions.push(machinesObserver.subscribe(() => undefined))
    await vi.waitFor(() => expect(machineAttempts).toBe(1))

    // Start an in-flight mutation (e.g. sending a message) that MUST NOT be canceled.
    let resolveMutation!: (value: string) => void
    const mutation = capturedQueryClient.getMutationCache().build(capturedQueryClient, {
      mutationFn: () => new Promise<string>((resolve) => { resolveMutation = resolve }),
    })
    const mutationPromise = mutation.execute(undefined)
    await vi.waitFor(() => expect(resolveMutation).toBeTypeOf("function"))

    await mountHook({ viewerUserId: "u_me" })
    flushEffects()

    getCommunityApiFetchMock().mockImplementation(async (path) => {
      const url = String(path)
      if (url === "/api/community/channels/net-ch/messages?includeRefs=1") {
        return page("net-ch", "fresh-after-net")
      }
      if (url === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (url.startsWith("/api/community/users/me/attention")) {
        return {
          resources: {
            viewerId: "u_me",
            servers: [],
            serverMemberships: [],
            channels: [],
            memberships: [],
            profiles: [],
            messages: [],
          },
          scopes: [],
          items: [],
          limit: 50,
          truncated: false,
          included: {
            servers: [],
            channels: [],
            dms: [],
            profiles: [],
            messages: [],
          },
        }
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    await act(async () => { await capturedUseUserWsOptions!.onNetworkChange!() })

    // Wedged query was aborted and restarted cleanly on the new network.
    expect(signals[0]?.aborted).toBe(true)
    expect(machineAttempts).toBe(2)
    await vi.waitFor(() => expect(machinesObserver.getCurrentResult().data).toEqual([{ id: "m1" }]))

    // Cached channel data was preserved and reconciled with fresh messages.
    const msgIds = capturedQueryClient.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(msgKey)
      ?.pages.flatMap((entry) => entry.messages.map((row) => row.id))
    expect(msgIds).toContain("fresh-after-net")

    // In-flight mutation remained pending and completes cleanly (never canceled).
    expect(mutation.state.status).toBe("pending")
    resolveMutation("sent-ok")
    await expect(mutationPromise).resolves.toBe("sent-ok")

    // Disposed owner ignores late network-change callbacks.
    const staleNetworkChange = capturedUseUserWsOptions!.onNetworkChange!
    unmountHook()
    getCommunityApiFetchMock().mockClear()
    await staleNetworkChange()
    expect(getCommunityApiFetchMock()).not.toHaveBeenCalled()
  })

  it("sends COMMUNITY_BOT_RUNTIME_RESYNC_EVENT on network change when authenticated and invalidates active machines on foreground", async () => {
    let machineFetches = 0
    const machinesObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.machines(),
      queryFn: async () => {
        machineFetches += 1
        return { machines: [{ id: "m1", status: "online" }] }
      },
      staleTime: Infinity,
    })
    subscriptions.push(machinesObserver.subscribe(() => undefined))
    await vi.waitFor(() => expect(machineFetches).toBe(1))

    await mountHook({ viewerUserId: "u_me" })
    flushEffects()

    getCommunityApiFetchMock().mockImplementation(async (path) => {
      const url = String(path)
      if (url === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (url.startsWith("/api/community/users/me/attention")) {
        return {
          resources: {
            viewerId: "u_me",
            servers: [],
            serverMemberships: [],
            channels: [],
            memberships: [],
            profiles: [],
            messages: [],
          },
          scopes: [],
          items: [],
          limit: 50,
          truncated: false,
          included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
        }
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const send = getStableSend()
    send.mockClear()

    // Before authentication: network change does NOT send bot runtime resync, but still refreshes active machines.
    await act(async () => { await capturedUseUserWsOptions!.onNetworkChange!() })
    expect(send).not.toHaveBeenCalledWith({
      type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
    })
    expect(machineFetches).toBe(2)

    // After authentication: network change sends bot runtime resync AND foreground refreshes active machines.
    await act(async () => { await capturedUseUserWsOptions!.onAuthenticated!() })
    send.mockClear()
    await act(async () => { await capturedUseUserWsOptions!.onNetworkChange!() })
    expect(send).toHaveBeenCalledWith({
      type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
    })
    expect(machineFetches).toBe(3)

    await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
    expect(machineFetches).toBe(4)

    // P2-6: window "online" live validation without prior "offline" triggers bot.runtime_resync.
    send.mockClear()
    await act(async () => { await capturedUseUserWsOptions!.onValidated!() })
    expect(send).toHaveBeenCalledWith({
      type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
    })

    // After disconnect (unauthenticated), onValidated must not send bot.runtime_resync.
    await act(async () => { await capturedUseUserWsOptions!.onDisconnect!() })
    send.mockClear()
    await act(async () => { await capturedUseUserWsOptions!.onValidated!() })
    expect(send).not.toHaveBeenCalledWith({
      type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
      schemaVersion: COMMUNITY_CONTRACT_VERSION,
    })
  })

  it(
    "R2-P2-10 & P1-2: foreground/validated refresh botTasks, botTaskDetail, and botMarks with 3s dedup and no cancel",
    async () => {
      let tasksFetches = 0
      let detailFetches = 0
      let marksFetches = 0
      let releaseSlowTasks: (() => void) | null = null
      let slowTasksSignal: AbortSignal | undefined

      const tasksObs = new QueryObserver(capturedQueryClient, {
        queryKey: communityKeys.botTasks(),
        queryFn: async ({ signal }) => {
          tasksFetches += 1
          if (tasksFetches === 3) {
            slowTasksSignal = signal
            await new Promise<void>((resolve) => { releaseSlowTasks = resolve })
          }
          return { tasks: [] }
        },
        staleTime: Infinity,
      })
      const detailObs = new QueryObserver(capturedQueryClient, {
        queryKey: communityKeys.botTaskDetail("msg_task_fg"),
        queryFn: async () => {
          detailFetches += 1
          return {
            pages: [{ task: { messageId: "msg_task_fg" }, replies: [], events: [] }],
            pageParams: [null],
          }
        },
        staleTime: Infinity,
      })
      const marksObs = new QueryObserver(capturedQueryClient, {
        queryKey: communityKeys.botMarks("bot_fg"),
        queryFn: async () => {
          marksFetches += 1
          return { marked: [] }
        },
        staleTime: Infinity,
      })
      subscriptions.push(
        tasksObs.subscribe(() => undefined),
        detailObs.subscribe(() => undefined),
        marksObs.subscribe(() => undefined),
      )
      await vi.waitFor(() => {
        expect(tasksObs.getCurrentResult().isSuccess).toBe(true)
        expect(detailObs.getCurrentResult().isSuccess).toBe(true)
        expect(marksObs.getCurrentResult().isSuccess).toBe(true)
      })

      await mountHook({ viewerUserId: "u_me" })
      flushEffects()
      getCommunityApiFetchMock().mockImplementation(async (path) => {
        const url = String(path)
        if (url === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
        if (url.startsWith("/api/community/users/me/attention")) {
          return {
            resources: {
              viewerId: "u_me",
              servers: [],
              serverMemberships: [],
              channels: [],
              memberships: [],
              profiles: [],
              messages: [],
            },
            scopes: [],
            items: [],
            limit: 50,
            truncated: false,
            included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
          }
        }
        throw new Error(`unexpected fetch: ${url}`)
      })
      await act(async () => { await capturedUseUserWsOptions!.onAuthenticated!() })

      let now = Date.now()
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now)
      try {
        // 1. Short foreground resume (<45s) refreshes active botTasks, botTaskDetail, and botMarks.
        await act(async () => { await capturedUseUserWsOptions!.onForeground!() })
        await vi.waitFor(() => {
          expect(tasksFetches).toBe(2)
          expect(detailFetches).toBe(2)
          expect(marksFetches).toBe(2)
        })

        // 2. P1-2: Rapid onValidated within the 3s dedup window does NOT double-fetch botTasks or botMarks.
        await act(async () => { await capturedUseUserWsOptions!.onValidated!() })
        expect(tasksFetches).toBe(2)
        expect(marksFetches).toBe(2)

        // 3. After >3s cooldown, onValidated starts a fresh refresh; a concurrent second call joins in-flight
        // and NEVER aborts the in-flight query ({ cancelRefetch: false }).
        now += FOREGROUND_RECONCILE_DEDUP_WINDOW_MS + 1
        act(() => { capturedUseUserWsOptions!.onValidated!() })
        await vi.waitFor(() => {
          expect(tasksFetches).toBe(3)
          expect(marksFetches).toBe(3)
          expect(releaseSlowTasks).not.toBeNull()
        })
        act(() => { capturedUseUserWsOptions!.onValidated!() })
        expect(slowTasksSignal?.aborted).toBe(false)
        expect(tasksFetches).toBe(3)
        await act(async () => {
          releaseSlowTasks!()
          await Promise.resolve()
        })
        expect(slowTasksSignal?.aborted).toBe(false)
        await vi.waitFor(() => expect(detailFetches).toBeGreaterThanOrEqual(3))
      } finally {
        nowSpy.mockRestore()
      }
    },
  )

  it(
    "coalesces concurrent handleNetworkChange calls without self-aborting and resets on account switch",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      flushEffects()

      let releaseReadState: (() => void) | null = null
      const readStateSignals: Array<AbortSignal | undefined> = []
      getCommunityApiFetchMock().mockImplementation(async (path, options) => {
        const url = String(path)
        if (url === "/api/community/users/me/read-state") {
          readStateSignals.push((options as { signal?: AbortSignal } | undefined)?.signal)
          if (readStateSignals.length === 1) {
            await new Promise<void>((resolve) => { releaseReadState = resolve })
          }
          return { revision: 0, readStates: [] }
        }
        if (url.startsWith("/api/community/users/me/attention")) {
          return {
            resources: {
              viewerId: "u_me",
              servers: [],
              serverMemberships: [],
              channels: [],
              memberships: [],
              profiles: [],
              messages: [],
            },
            scopes: [],
            items: [],
            limit: 50,
            truncated: false,
            included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
          }
        }
        throw new Error(`unexpected fetch: ${url}`)
      })

      let firstPromise!: Promise<void>
      let secondPromise!: Promise<void>
      act(() => {
        firstPromise = Promise.resolve(capturedUseUserWsOptions!.onNetworkChange!())
      })
      await vi.waitFor(() => expect(releaseReadState).not.toBeNull())

      // Second concurrent call shares the in-flight run and never aborts the first run's fetches.
      act(() => {
        secondPromise = Promise.resolve(capturedUseUserWsOptions!.onNetworkChange!())
      })
      expect(readStateSignals).toHaveLength(1)
      expect(readStateSignals[0]?.aborted).toBe(false)

      await act(async () => {
        releaseReadState!()
        await Promise.all([firstPromise, secondPromise])
      })
      expect(readStateSignals).toHaveLength(1)

      // Account switch while a network-change run is in flight resets the guard cleanly.
      let releaseHanging!: () => void
      getCommunityApiFetchMock().mockImplementation(async (path) => {
        const url = String(path)
        if (url === "/api/community/users/me/read-state") {
          if (readStateSignals.length === 1) {
            readStateSignals.push(undefined)
            await new Promise<void>((resolve) => { releaseHanging = resolve })
          } else {
            readStateSignals.push(undefined)
          }
          return { revision: 0, readStates: [] }
        }
        if (url.startsWith("/api/community/users/me/attention")) {
          return {
            resources: {
              viewerId: "u_other",
              servers: [],
              serverMemberships: [],
              channels: [],
              memberships: [],
              profiles: [],
              messages: [],
            },
            scopes: [],
            items: [],
            limit: 50,
            truncated: false,
            included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
          }
        }
        throw new Error(`unexpected fetch: ${url}`)
      })
      const cancelSpy = vi.spyOn(capturedQueryClient, "cancelQueries")
      try {
        act(() => { void capturedUseUserWsOptions!.onNetworkChange!() })
        await vi.waitFor(() => expect(readStateSignals).toHaveLength(2))
        expect(cancelSpy).toHaveBeenCalledTimes(1)

        await act(async () => { getCapturedRuntime().ws.actions.activateProfileAccount("u_other") })
        resetHookMemoization()
        await mountHook({ viewerUserId: "u_other" })
        flushEffects()
        await act(async () => { await capturedUseUserWsOptions!.onNetworkChange!() })
        expect(cancelSpy).toHaveBeenCalledTimes(2)
        releaseHanging()

        // Unmount clears in-flight state and ignores subsequent late callbacks.
        const staleCallback = capturedUseUserWsOptions!.onNetworkChange!
        unmountHook()
        await act(async () => { await staleCallback() })
        expect(cancelSpy).toHaveBeenCalledTimes(2)
      } finally {
        cancelSpy.mockRestore()
      }
    },
  )

  it(
    "skips duplicate foreground reconciliation when handleNetworkChange runs with willReconnect before onReconnect",
    async () => {
      seed("c1", "channel")
      let machineAttempts = 0
      const machineSignals: AbortSignal[] = []
      const machinesObserver = new QueryObserver(capturedQueryClient, {
        queryKey: communityKeys.machines(),
        queryFn: async ({ signal }) => {
          machineAttempts += 1
          machineSignals.push(signal)
          if (machineAttempts === 1) {
            await new Promise<never>(() => undefined)
          }
          return { machines: [{ id: "m1" }] }
        },
        staleTime: Infinity,
      })
      subscriptions.push(machinesObserver.subscribe(() => undefined))
      await vi.waitFor(() => expect(machineAttempts).toBe(1))

      await mountHook({ viewerUserId: "u_me" })
      flushEffects()
      await act(async () => { await capturedUseUserWsOptions!.onAuthenticated!() })

      const requestedPaths: string[] = []
      getCommunityApiFetchMock().mockImplementation(async (path) => {
        const url = String(path)
        requestedPaths.push(url)
        if (url === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
        if (url.startsWith("/api/community/users/me/attention")) {
          return {
            resources: {
              viewerId: "u_me",
              servers: [],
              serverMemberships: [],
              channels: [],
              memberships: [],
              profiles: [],
              messages: [],
            },
            scopes: [],
            items: [],
            limit: 50,
            truncated: false,
            included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
          }
        }
        if (url.includes("/api/community/channels/c1/messages")) {
          return messageReadPageFixture({
            messages: [message("c1", "after-reconnect", 2)],
            latestSeq: 2,
            hasMore: false,
          })
        }
        throw new Error(`unexpected fetch: ${url}`)
      })

      const send = getStableSend()
      send.mockClear()
      requestedPaths.length = 0

      // Dead-socket escalation cancels wedged fetches without running duplicate foreground reconcile.
      await act(async () => {
        await capturedUseUserWsOptions!.onNetworkChange!({ willReconnect: true })
      })
      expect(machineSignals[0]?.aborted).toBe(true)
      expect(machineAttempts).toBe(2)
      expect(requestedPaths).toEqual([])
      expect(send).not.toHaveBeenCalledWith({
        type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
        schemaVersion: COMMUNITY_CONTRACT_VERSION,
      })

      // Subsequent onReconnect performs the single authoritative reconciliation pass.
      await act(async () => {
        await capturedOnReconnect!({ reconnectDurationMs: 250 })
      })
      expect(requestedPaths.some((p) => p.includes("/api/community/users/me/attention"))).toBe(true)
    },
  )
})
