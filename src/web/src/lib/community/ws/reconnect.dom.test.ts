import {
  capturedOnMessage,
  capturedOnReconnect,
  capturedQueryClient,
  cleanupCommunityWsHarness,
  flushEffects,
  getCapturedRuntime,
  getCommunityApiFetchMock,
  mountHook,
  resetCommunityWsHarness,
  resetHookMemoization,
  seedCanonicalFocusedChannel,
  unmountHook,
} from "../../../test/community-ws/test-harness"
import {
  currentCommunityEventFixture,
  dmListRowFixture,
  messageResourceFixture,
  forumSidebarEnvelopeFixture,
  serverDirectoryFixture,
} from "@/test/community-resource-fixtures"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { ingestMessages, ingestServerDetail } from "@/lib/community-db/sync"
import { ApiError, CommunityApiError, CommunityResourceError } from "@/lib/errors"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommunityDbRegistry, getCommunityDbRegistry } from "@/lib/community-db/collections"
import { QueryClient, QueryObserver, type QueryFunction } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { reconcileCommunityWsReconnect } from "./reconnect"
import { communityWsReconnectPolicies } from "./registry"

beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

async function flushMicrotasks(iterations = 12) {
  for (let index = 0; index < iterations; index += 1) await Promise.resolve()
}

const newTestQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })

function observeQuery<T>(
  client: QueryClient,
  queryKey: readonly unknown[],
  queryFn: QueryFunction<T>,
  opts: { retry?: boolean, enabled?: boolean } = {},
) {
  const observer = new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity, ...opts })
  return { observer, unsubscribe: observer.subscribe(() => undefined) }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const expectInvalidated = (client: QueryClient, ...keys: Array<readonly unknown[]>) => {
  for (const key of keys) expect(client.getQueryState(key)?.isInvalidated).toBe(true)
}

const runReconnect = reconcileCommunityWsReconnect

function runOnlyPolicies(client: QueryClient, keep: string[], durationMs = 0) {
  const keepSet = new Set(keep)
  return reconcileCommunityWsReconnect(client, durationMs, {
    excludePolicies: communityWsReconnectPolicies.filter((policy) => !keepSet.has(policy)),
  })
}

const uiActions = () => getCapturedRuntime().ui.actions

async function triggerReconnect(reconnectDurationMs = 0) {
  expect(capturedOnReconnect).not.toBeNull()
  await capturedOnReconnect!({ reconnectDurationMs })
}

const keyJson = (key: readonly unknown[]) => JSON.stringify(key)

const invalidatedKeysOf = (spy: { mock: { calls: Array<unknown[]> } }) =>
  spy.mock.calls.map(([filters]) => (filters as { queryKey?: unknown[] } | undefined)?.queryKey)

const hasQueryKey = (keys: Array<unknown[] | undefined>, target: readonly unknown[]) =>
  keys.some((key) => JSON.stringify(key) === JSON.stringify(target))

const profileFixture = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, name: id, discriminator: "0001", image: null, avatarVersion: 0, aboutMe: "",
  bannerColor: null, mutualServers: 0, statusEmoji: null, statusText: null, kind: "human" as const,
  ...overrides,
})

const forumSidebarResponse = (url: string, serverNow: string) => {
  const serverId = new URL(url, "https://alook.test").pathname.split("/")[4]!
  return { ...forumSidebarEnvelopeFixture(serverId, [], "u_me"), serverNow }
}

function mockReconnectApi(
  extra?: (url: string) => unknown | Promise<unknown>,
  opts: { forumServerNow?: string } = {},
) {
  const apiFetch = getCommunityApiFetchMock()
  apiFetch.mockImplementation(async (url: unknown) => {
    const path = String(url)
    const custom = extra ? await extra(path) : undefined
    if (custom !== undefined) return custom
    if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
    if (path === "/api/community/users/me/notifications") return []
    if (opts.forumServerNow && path.includes("/channels?")) return forumSidebarResponse(path, opts.forumServerNow)
    throw new Error(`unexpected API fetch: ${path}`)
  })
  return apiFetch
}

async function withPropOverride<T extends object, K extends keyof T>(
  target: T, key: K, value: T[K], fallback: T[K], run: () => Promise<void>,
) {
  const original = Object.getOwnPropertyDescriptor(target, key)
  Object.defineProperty(target, key, { configurable: true, value })
  try {
    await run()
  } finally {
    Object.defineProperty(target, key, original ?? { configurable: true, value: fallback })
  }
}

const botProfileRow = (
  id: string,
  overrides: Partial<{
    name: string
    discriminator: string
    aboutMe: string
    statusEmoji: string | null
    statusText: string | null
    ownerUserId: string
    ownedByViewer: boolean
  }> = {},
) => ({
  id, name: id, discriminator: "0001", avatar: null, avatarVersion: 0, aboutMe: "",
  bannerColor: null, statusEmoji: "⚡", statusText: "Working", kind: "bot" as const, ownerUserId: "u_me",
  ...overrides,
})

const botCardFixture = (id: string, owned: boolean, extra: Record<string, unknown> = {}) => ({
  ...profileFixture(id, {
    aboutMe: "secret bio", statusEmoji: "⚡", statusText: "Working", mutualServers: 1, kind: "bot" as const,
  }),
  ownedByViewer: owned,
  ...extra,
})

const memberPages = (members: unknown[]) => ({ pages: [{ members }] })
const ownBotProfile = () => botProfileRow("bot_own", { name: "OwnBot", aboutMe: "own", ownedByViewer: true })
const workingBot = (userId: string, extra: Record<string, unknown> = {}) => ({
  userId, isBot: true, statusEmoji: "⚡", statusText: "Working", ...extra,
})
const scrubbedBot = (userId: string, extra: Record<string, unknown> = {}) => ({
  userId, isBot: false, statusEmoji: undefined, statusText: undefined, ...extra,
})
const channelPermsFixture = (
  botDefaultPermission: "read" | "none",
  overrides: Array<{ userId: string, kind: "bot" | "human", permission: "read" | "write" }>,
  readOnlyUserIds: string[] = [],
  noAccessUserIds: string[] = [],
) => ({ postingPolicy: "everyone", botDefaultPermission, overrides, readOnlyUserIds, noAccessUserIds })

const seedQueries = (client: QueryClient, entries: Array<[readonly unknown[], unknown]>) => {
  for (const [key, value] of entries) client.setQueryData(key, value)
}

async function publishDmConversations(client: QueryClient, conversations: ReturnType<typeof dmListRowFixture>[]) {
  const { publishCommunityLiveSnapshot, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
  await publishCommunityLiveSnapshot(client, {
    snapshot: { kind: "dms", data: { conversations } },
    proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(client), signal: undefined },
  })
}

describe("useCommunityWs — resyncs machines on WS reconnect", () => {
  it.each(["channelId", "secondaryChannelId"] as const)(
    "keeps a captured %s in its own server when navigation switches servers before repair",
    async (field) => {
      const { client, registry, runtime } = await createCommunityQueryOwner("scope-viewer")
      const subscriptions: Array<() => void> = []
      for (const serverId of ["server-A", "server-B"]) {
        const id = serverId === "server-A" ? "channel-A" : "channel-B"
        ingestServerDetail(registry, serverDirectoryFixture({
          id: serverId,
          name: serverId,
          discriminator: "0001",
          description: "",
          icon: null,
          ownerId: "scope-viewer",
          categories: [{
            id: "category-" + serverId,
            name: "Chats",
            channels: [{ id, name: id, active: false, unread: false }],
          }],
        }))
        ingestMessages(registry, id, [messageResourceFixture({ id: "message-" + id, channelId: id, content: id })])
        const queryKey = communityKeys.channelMessages(id)
        client.setQueryData(queryKey, {
          pages: [{ messages: [{ id: "message-" + id, seq: 1 }], latestSeq: 1, hasMore: false }],
          pageParams: [{ mode: "newest" }],
        })
        subscriptions.push(observeQuery(client, queryKey, async () => null).unsubscribe)
      }
      runtime.ui.actions.setCurrentServerId("server-A")
      if (field === "channelId") runtime.ui.actions.subscribe({ channelId: "channel-A" })
      else runtime.ui.actions.claimSecondaryChannel(Symbol("old-pane"), "channel-A")
      const revoke = vi.spyOn(runtime.ws.actions, "revokeChannelAccess")
      getCommunityApiFetchMock().mockRejectedValueOnce(new ApiError("forbidden", 403))
      try {
        const repairing = runOnlyPolicies(client, ["focused-messages"])
        runtime.ui.actions.setCurrentServerId("server-B")
        runtime.ui.actions.subscribe({ channelId: "channel-B" })
        await repairing
        expect(getCommunityApiFetchMock()).toHaveBeenCalledExactlyOnceWith(
          "/api/community/channels/channel-A/messages?includeRefs=1",
          expect.anything(),
        )
        expect(revoke).toHaveBeenCalledWith("server-A", "channel-A")
        expect(revoke).not.toHaveBeenCalledWith("server-B", "channel-A")
        expect(client.getQueryData(communityKeys.channelMessages("channel-A"))).toBeUndefined()
        expect(registry.collections.messages.has("message-channel-A")).toBe(false)
        expect(client.getQueryData(communityKeys.channelMessages("channel-B"))).toBeDefined()
        expect(registry.collections.messages.get("message-channel-B")?.content).toBe("channel-B")
        expect(runtime.ws.actions.isChannelAccessRevoked("channel-B", "server-B")).toBe(false)
        expect(runtime.ui.get().subscription.channelId).toBe("channel-B")
      } finally {
        revoke.mockRestore()
        for (const unsubscribe of subscriptions) unsubscribe()
      }
    },
  )

  it("re-reads the authoritative self identity after a reconnect gap", async () => {
    const apiFetch = mockReconnectApi((url) => {
      if (url === "/api/community/users/self/profile") {
        return profileFixture("self", {
          name: "Self",
          image: "/api/community/users/self/avatar?v=7",
          avatar: "/api/community/users/self/avatar?v=7",
          avatarVersion: 7,
        })
      }
    })
    await mountHook({ viewerUserId: "self" })
    flushEffects()

    await capturedOnReconnect!({ reconnectDurationMs: 1_000 })

    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/users/self/profile",
      expect.objectContaining({ assertActive: expect.any(Function) }),
    )
  })

  it("invalidates cached identity surfaces after a reconnect gap", async () => {
    capturedQueryClient.setQueryData(communityKeys.bots(), { bots: [] })

    await runReconnect(capturedQueryClient)

    expect(capturedQueryClient.getQueryState(communityKeys.bots())?.isInvalidated).toBe(true)
  })

  it("keeps the authenticated viewer and peer values while reconnect refreshes", async () => {
    getCapturedRuntime().ws.actions.setPresence("self", "online")
    getCapturedRuntime().ws.actions.setPresence("peer", "online")

    await runReconnect(capturedQueryClient, 0, { viewerUserId: "self" })

    expect(getCapturedRuntime().ws.get().presenceByUserId.get("self")).toBe("online")
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("peer")).toBe("online")
  })

  it("reports identity reconciliation failure when an active identity invalidation rejects", async () => {
    capturedQueryClient.setQueryData(communityKeys.bots(), { bots: [] })
    const originalInvalidate = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) => {
      if (filters?.predicate) return Promise.reject(new Error("identity cache unavailable"))
      return originalInvalidate(filters, options)
    })

    const summary = await runReconnect(capturedQueryClient)

    expect(summary.failureCount).toBeGreaterThan(0)
  })

  it("reactivates the attention owner after a Strict Effects cleanup/setup replay", async () => {
    vi.useFakeTimers()
    await mountHook({ viewerUserId: "u_me" })
    flushEffects()
    unmountHook()

    resetHookMemoization()
    await mountHook({ viewerUserId: "u_me" })
    flushEffects()
    await capturedOnMessage?.(currentCommunityEventFixture({ type: "community:unread.bump", channelId: "dm_effect_replay", userId: "u_me", isMention: false }))
    await vi.advanceTimersByTimeAsync(500)

    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => (
      path === "/api/community/users/me/attention"
    ))).toHaveLength(1)
  })

  it("does not re-arm the Inbox owner when reconnect repair settles after unmount", async () => {
    vi.useFakeTimers()
    await mountHook()
    flushEffects()
    const repairGate = deferred()
    const invalidate = vi.spyOn(capturedQueryClient, "invalidateQueries").mockReturnValue(repairGate.promise)

    const reconnect = capturedOnReconnect!({ reconnectDurationMs: 0 })
    await flushMicrotasks()
    expect(invalidate).toHaveBeenCalled()
    unmountHook()
    const callsAtUnmount = invalidate.mock.calls.length

    repairGate.resolve()
    await reconnect
    await vi.advanceTimersByTimeAsync(500)

    const lateKeys = invalidate.mock.calls.slice(callsAtUnmount).map((call) => JSON.stringify(call[0]?.queryKey))
    expect(lateKeys).not.toContain(keyJson(communityKeys.inboxMarked()))
    expect(lateKeys).not.toContain(keyJson(communityKeys.dms()))
  })

  it("invalidates communityKeys.machines() when the captured onReconnect fires", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await triggerReconnect()

    expect(invalidatedKeysOf(spy).some((key) => Array.isArray(key) && key.includes("machines"))).toBe(true)
    expect(spy).toHaveBeenCalledWith({
      queryKey: [...communityKeys.all, "bot"],
      exact: false,
      refetchType: "active",
    })
  })

  it("reconciles focused messages + canonical attention on reconnect, but not the read snapshot", async () => {
    vi.useFakeTimers()
    uiActions().subscribe({ channelId: "ch_focus" })

    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await triggerReconnect()

    const invalidatedKeys = invalidatedKeysOf(spy)
    // Focused channel messages use the bounded catch-up path instead of a
    // TanStack invalidation that would refetch every cached infinite page.
    expect(hasQueryKey(invalidatedKeys, communityKeys.channelMessages("ch_focus"))).toBe(false)
    expect(hasQueryKey(invalidatedKeys, communityKeys.channelMembers("ch_focus"))).toBe(true)
    expect(hasQueryKey(invalidatedKeys, communityKeys.channelAddableMembers("ch_focus"))).toBe(true)
    // Read-state snapshot MUST NOT be invalidated (mirrors useChannelReadStateSnapshot's freeze contract).
    expect(hasQueryKey(invalidatedKeys, ["community", "channel", "ch_focus", "read-state-snapshot"])).toBe(false)
    expect(hasQueryKey(invalidatedKeys, communityKeys.inboxMarked())).toBe(true)
    await vi.waitFor(() => expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => (
      path === "/api/community/users/me/attention"
    ))).toHaveLength(1))
  })

  it("reconciles both visible split panes and drops the hidden parent after owner cleanup", async () => {
    const owner = Symbol("split")
    uiActions().subscribe({ channelId: "thread_focus" })
    uiActions().claimSecondaryChannel(owner, "parent_focus")
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await capturedOnReconnect!({ reconnectDurationMs: 0 })
    const firstKeys = spy.mock.calls.map((call) => JSON.stringify(call[0]?.queryKey))
    for (const channelId of ["thread_focus", "parent_focus"]) {
      expect(firstKeys).toContain(keyJson(communityKeys.channelMembers(channelId)))
      expect(firstKeys).toContain(keyJson(communityKeys.channelAddableMembers(channelId)))
      expect(firstKeys).toContain(keyJson(communityKeys.pins(channelId)))
      expect(firstKeys).toContain(keyJson(communityKeys.threads(channelId)))
      expect(firstKeys).toContain(keyJson(communityKeys.threadParticipants(channelId)))
    }

    uiActions().releaseSecondaryChannel(owner)
    spy.mockClear()
    await capturedOnReconnect!({ reconnectDurationMs: 0 })
    const hiddenParentKeys = spy.mock.calls
      .map((call) => JSON.stringify(call[0]?.queryKey))
      .filter((key) => key.includes("parent_focus"))
    expect(hiddenParentKeys).toEqual([])
  })

  it("invalidates the focused thread opener's single-message query on reconnect", async () => {
    uiActions().setCurrentChannelId("thread_focus")
    await seedCanonicalFocusedChannel({ name: "thread", parentChannelId: "ch_parent", parentMessageId: "m_opener" })
    capturedQueryClient.setQueryData(communityKeys.message("m_opener"), { id: "m_opener" })
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.message("m_opener"),
      exact: true,
      refetchType: "active",
    })
  })

  it("re-seeds the rail list + open server's detail on reconnect (inbox-dot-ws-driven ②)", async () => {
    await mountHook()
    uiActions().setCurrentServerId("srv_open")
    capturedQueryClient.setQueryData(communityKeys.server("srv_open"), { id: "srv_open" })
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await triggerReconnect()

    const invalidatedKeys = invalidatedKeysOf(spy)
    expect(hasQueryKey(invalidatedKeys, communityKeys.servers())).toBe(true)
    expect(hasQueryKey(invalidatedKeys, communityKeys.server("srv_open"))).toBe(true)
    expect(hasQueryKey(invalidatedKeys, communityKeys.members("srv_open"))).toBe(true)
  })

  it("keeps inactive retained/meta/hint data painted while marking it stale", async () => {
    await mountHook()
    uiActions().setCurrentServerId("srv_open")
    const postA = communityKeys.forumSidebarRetained("srv_open", "post-a")
    seedQueries(capturedQueryClient, [
      [postA, { id: "post-a" }],
      [communityKeys.forumSidebarRetained("srv_open", "post-b"), null],
    ])

    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    expect(capturedQueryClient.getQueryData(postA)).toEqual({ id: "post-a" })
    expectInvalidated(capturedQueryClient, postA)
  })

  it("reconciles the focused DM's messages on reconnect, without invalidating its entry resource", async () => {
    uiActions().subscribe({ dmConversationId: "dm_focus" })

    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await triggerReconnect()

    const invalidatedKeys = invalidatedKeysOf(spy)
    expect(invalidatedKeys).toContainEqual(communityKeys.channelMembers("dm_focus"))
    expect(invalidatedKeys).not.toContainEqual(communityKeys.conversationEntry("dm_focus"))
    expect(hasQueryKey(invalidatedKeys, ["community", "dm", "dm_focus", "messages"])).toBe(false)
    expect(hasQueryKey(invalidatedKeys, ["community", "dm", "dm_focus", "read-state-snapshot"])).toBe(false)
  })

  it("only invalidates the focused scope — no channel invalidation when only a DM is focused", async () => {
    uiActions().subscribe({ dmConversationId: "dm_focus" })

    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await triggerReconnect()

    expect(
      invalidatedKeysOf(spy).some((k) => Array.isArray(k) && k[1] === "channel" && k[3] === "messages"),
    ).toBe(false)
  })

  it("reconciles every recognized cached server snapshot and ignores sentinel or unknown tuples", async () => {
    await mountHook()
    let directoryFetches = 0
    const { unsubscribe: unsubscribeDirectory } = observeQuery(
      capturedQueryClient,
      communityKeys.channelRefDirectory(),
      async () => {
        directoryFetches += 1
        return { servers: [] }
      },
    )
    await vi.waitFor(() => expect(directoryFetches).toBe(1))
    const invalidDerivedTuple = [...communityKeys.forumSidebarRetained("srv_a", "child"), "unexpected"] as const
    seedQueries(capturedQueryClient, [
      [communityKeys.server("srv_a"), { id: "srv_a" }],
      [communityKeys.members("srv_b"), { pages: [] }],
      [communityKeys.server("__none__"), { id: "__none__" }],
      [communityKeys.server("__pending__"), { id: "__pending__" }],
      [["community", "servers", "srv_ghost", "unknown-family"], {}],
      [["community", "servers", "srv_ghost", "members", "unexpected"], {}],
      [invalidDerivedTuple, { sentinel: true }],
      [communityKeys.forumSidebarRetained("srv_a", "child"), {}],
      [communityKeys.forumSidebarRetained("srv_b", "child"), {}],
    ])
    uiActions().setCurrentServerId("srv_a")
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    expect(directoryFetches).toBe(2)
    expect(capturedQueryClient.getQueryState(communityKeys.channelRefDirectory())?.isInvalidated).toBe(false)
    const calls = spy.mock.calls.map(([filters]) => filters)
    for (const serverId of ["srv_a", "srv_b"]) {
      const expectedRefetchType = serverId === "srv_a" ? "active" : "none"
      for (const queryKey of [
        communityKeys.server(serverId),
        communityKeys.presence(serverId),
        communityKeys.invites(serverId),
        communityKeys.invitableFriends(serverId),
      ]) {
        expect(calls).toContainEqual({ queryKey, exact: true, refetchType: expectedRefetchType })
      }
      expect(calls).toContainEqual({
        queryKey: communityKeys.members(serverId),
        exact: false,
        refetchType: expectedRefetchType,
      })
      expect(calls).toContainEqual({
        queryKey: communityKeys.forumSidebarThreads(serverId),
        exact: true,
        refetchType: "none",
      })
      const retainedKey = communityKeys.forumSidebarRetained(serverId, "child")
      expect(capturedQueryClient.getQueryData(retainedKey)).toEqual({})
      expectInvalidated(capturedQueryClient, retainedKey)
    }
    expect(calls.some((call) => call?.queryKey?.includes("__none__"))).toBe(false)
    expect(calls.some((call) => call?.queryKey?.includes("__pending__"))).toBe(false)
    expect(calls.some((call) => call?.queryKey?.includes("channel-ref-directory"))).toBe(true)
    expect(calls.some((call) => call?.queryKey?.includes("srv_ghost"))).toBe(false)
    expect(capturedQueryClient.getQueryData(invalidDerivedTuple)).toEqual({ sentinel: true })
    expect(calls.filter((call) => (
      call?.exact === true && JSON.stringify(call?.queryKey) === keyJson(communityKeys.servers())
    ))).toHaveLength(1)
    unsubscribeDirectory()
  })

  it("isolates one cached-server rejection while completing every other policy", async () => {
    capturedQueryClient.setQueryData(communityKeys.server("srv_a"), { id: "srv_a" })
    capturedQueryClient.setQueryData(communityKeys.server("srv_b"), { id: "srv_b" })
    const original = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) => {
      if (JSON.stringify(filters?.queryKey) === JSON.stringify(communityKeys.members("srv_a"))) {
        return Promise.reject(new Error("private backend detail"))
      }
      return original(filters, options)
    })

    const summary = await runReconnect(capturedQueryClient, 900, { jitterMs: 0 })

    expect(summary).toMatchObject({
      policyCount: 18,
      successCount: 17,
      failureCount: 1,
      reconnectDurationMs: 900,
    })
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.server("srv_b"),
      exact: true,
      refetchType: "none",
    })
  })

  it("waits for forum notify reconciliation and reports its reconnect failure", async () => {
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_notify")
    capturedQueryClient.setQueryData(communityKeys.server("srv_notify"), { id: "srv_notify" })
    let rejectSidebar!: (error: Error) => void
    mockReconnectApi((url) => {
      if (url.startsWith("/api/community/servers/srv_notify/channels?")) {
        return new Promise((_resolve, reject) => { rejectSidebar = reject })
      }
    })

    let settled = false
    const pending = runReconnect(capturedQueryClient, 25, { jitterMs: 0 }).finally(() => { settled = true })
    await vi.waitFor(() => expect(rejectSidebar).toBeTypeOf("function"))
    expect(settled).toBe(false)
    rejectSidebar(new Error("private sidebar transport detail"))
    const summary = await pending

    expect(summary).toMatchObject({ failureCount: 1, reconnectDurationMs: 25 })
  })

  it("isolates a policy rejection and reports only the stable policy key", async () => {
    const originalInvalidate = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    const invalidate = vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) =>
      JSON.stringify(filters?.queryKey) === JSON.stringify(communityKeys.friends())
        ? Promise.reject(new Error("private sync detail")) : originalInvalidate(filters, options))
    const summary = await runReconnect(capturedQueryClient, 10)
    invalidate.mockRestore()

    expect(summary).toMatchObject({ policyCount: 18, successCount: 17, failureCount: 1 })
  })

  it("can exclude only Inbox/DM repair while completing every other reconnect policy", async () => {
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    const summary = await runReconnect(capturedQueryClient, 0, { excludePolicies: ["inbox-dms"] })

    const keys = invalidatedKeysOf(spy)
    expect(hasQueryKey(keys, communityKeys.inboxMarked())).toBe(false)
    expect(hasQueryKey(keys, communityKeys.dms())).toBe(false)
    expect(hasQueryKey(keys, communityKeys.friends())).toBe(true)
    expect(hasQueryKey(keys, communityKeys.servers())).toBe(true)
    expect(summary).toMatchObject({ policyCount: 17, successCount: 17, failureCount: 0 })
  })

  it("actively refetches cached Friends and canonical attention after a socket gap", async () => {
    const queryClient = newTestQueryClient()
    createCommunityDbRegistry(queryClient, "u_me")
    let version = 1
    const friendsQuery = vi.fn(async () => ({ version }))
    const inboxQuery = vi.fn(async () => ({ version }))
    const friendsKey = communityKeys.friends()
    const inboxKey = communityKeys.accountAttention()
    await Promise.all([
      queryClient.query({ queryKey: friendsKey, queryFn: friendsQuery }),
      queryClient.query({ queryKey: inboxKey, queryFn: inboxQuery }),
    ])
    const { unsubscribe: unsubscribeFriends } = observeQuery(queryClient, friendsKey, friendsQuery)
    const { unsubscribe: unsubscribeInbox } = observeQuery(queryClient, inboxKey, inboxQuery)

    try {
      version = 2
      await runReconnect(queryClient)

      expect(friendsQuery).toHaveBeenCalledTimes(2)
      expect(inboxQuery).toHaveBeenCalledTimes(2)
      expect(queryClient.getQueryData(friendsKey)).toEqual({ version: 2 })
      expect(queryClient.getQueryData(inboxKey)).toEqual({ version: 2 })
    } finally {
      unsubscribeFriends()
      unsubscribeInbox()
    }
  })

  it("preserves presence through authoritative invalidation and refreshes the friends snapshot", async () => {
    getCapturedRuntime().ws.actions.setPresence("peer", "online")
    const writes = vi.spyOn(getCapturedRuntime().ws.actions, "setPresence")
    const invalidates = vi.spyOn(capturedQueryClient, "invalidateQueries")
    await runReconnect(capturedQueryClient)
    expect(writes).not.toHaveBeenCalled()
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("peer")).toBe("online")
    expect(invalidates).toHaveBeenCalledWith({ queryKey: communityKeys.friends(), refetchType: "active" })
    writes.mockRestore()
    invalidates.mockRestore()
  })

  it("waits for focused route reconciliation before starting background domains", async () => {
    uiActions().subscribe({ channelId: "ch_priority" })
    const members = deferred()
    const addable = deferred()
    const started: string[] = []
    const originalInvalidate = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) => {
      const key = JSON.stringify(filters?.queryKey)
      started.push(key)
      if (key === keyJson(communityKeys.channelMembers("ch_priority"))) return members.promise
      if (key === keyJson(communityKeys.channelAddableMembers("ch_priority"))) return addable.promise
      return originalInvalidate(filters, options)
    })

    const work = runReconnect(capturedQueryClient)
    await flushMicrotasks()
    expect(started).toContain(keyJson(communityKeys.channelMembers("ch_priority")))
    expect(started).not.toContain(keyJson(communityKeys.inboxMarked()))

    members.resolve()
    addable.resolve()
    await work
    expect(started).toContain(keyJson(communityKeys.inboxMarked()))
  })

  it("limits background reconciliation to three policies at a time", async () => {
    const gates = new Map<string, ReturnType<typeof deferred<void>>>()
    const started: string[] = []
    vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters) => {
      if (filters?.predicate) return Promise.resolve()
      const key = JSON.stringify(filters?.queryKey)
      started.push(key)
      const gate = deferred()
      gates.set(key, gate)
      return gate.promise
    })

    const work = runReconnect(capturedQueryClient)
    await flushMicrotasks()
    expect(started).toEqual(expect.arrayContaining([
      keyJson(communityKeys.inboxMarked()),
      keyJson(communityKeys.dms()),
      keyJson(communityKeys.friends()),
      keyJson(communityKeys.servers()),
    ]))
    expect(started).not.toContain(keyJson(communityKeys.machines()))
    expect(started).not.toContain(keyJson([...communityKeys.all, "bot"]))

    const step = async (
      releaseKey: readonly unknown[],
      nextKey: readonly unknown[],
      stillPending?: readonly unknown[],
    ) => {
      gates.get(keyJson(releaseKey))!.resolve()
      await vi.waitFor(() => expect(started).toContain(keyJson(nextKey)))
      if (stillPending) expect(started).not.toContain(keyJson(stillPending))
    }
    await step(communityKeys.friends(), communityKeys.machines(), [...communityKeys.all, "bot"])
    await step(communityKeys.machines(), [...communityKeys.all, "bot"], communityKeys.schedule())
    await step([...communityKeys.all, "bot"], communityKeys.schedule())
    await step(communityKeys.schedule(), communityKeys.botTasks())

    for (const gate of gates.values()) gate.resolve()
    await work
  })

  it("refetches an active focused addable-members picker after a socket gap", async () => {
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_picker" })
    const queryClient = newTestQueryClient()
    createCommunityDbRegistry(queryClient, "u_me").runtime.ui.actions.subscribe({ channelId: "ch_picker" })
    const queryKey = communityKeys.channelAddableMembers("ch_picker")
    let version = 1
    let fetchCount = 0
    const queryFn = async () => {
      fetchCount += 1
      return { version }
    }
    await queryClient.query({ queryKey, queryFn })
    const { unsubscribe } = observeQuery(queryClient, queryKey, queryFn)
    version = 2

    await runReconnect(queryClient)

    expect(queryClient.getQueryData(queryKey)).toEqual({ version: 2 })
    expect(fetchCount).toBe(2)
    unsubscribe()
    queryClient.clear()
  })

  it("refetches only active server A and makes inactive forever-fresh server B fetch on mount", async () => {
    const apiFetch = mockReconnectApi(undefined, { forumServerNow: "2026-08-01T00:00:00.000Z" })
    const queryClient = newTestQueryClient()
    const registry = createCommunityDbRegistry(queryClient, "u_me")
    registry.runtime.ui.actions.setCurrentServerId("srv_a")
    const versions = { srv_a: 1, srv_b: 1 }
    const fetches = new Map<string, number>()
    const keys = (serverId: "srv_a" | "srv_b") => [
      communityKeys.server(serverId),
      communityKeys.members(serverId),
      communityKeys.presence(serverId),
      communityKeys.invites(serverId),
    ] as const
    const queryFn = (serverId: "srv_a" | "srv_b", queryKey: readonly unknown[]) => async () => {
      const name = JSON.stringify(queryKey)
      fetches.set(name, (fetches.get(name) ?? 0) + 1)
      return { serverId, version: versions[serverId], key: queryKey.at(-1) }
    }
    for (const serverId of ["srv_a", "srv_b"] as const) {
      for (const queryKey of keys(serverId)) {
        await queryClient.query({ queryKey, queryFn: queryFn(serverId, queryKey) })
      }
      queryClient.setQueryData(communityKeys.forumSidebarThreads(serverId), { seeded: true })
    }
    queryClient.setQueryData(communityKeys.forumSidebarRetained("srv_b", "private-child"), { stale: true })
    const unsubscribes = keys("srv_a").map((queryKey) =>
      observeQuery(queryClient, queryKey, queryFn("srv_a", queryKey)).unsubscribe,
    )
    versions.srv_a = 2
    versions.srv_b = 2

    await runReconnect(queryClient, 50, { jitterMs: 0 })

    for (const queryKey of keys("srv_a")) {
      expect(queryClient.getQueryData(queryKey)).toMatchObject({ version: 2 })
      expect(fetches.get(JSON.stringify(queryKey))).toBe(2)
    }
    for (const queryKey of keys("srv_b")) {
      expect(queryClient.getQueryData(queryKey)).toMatchObject({ version: 1 })
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
      await queryClient.query({ queryKey, queryFn: queryFn("srv_b", queryKey) })
      expect(queryClient.getQueryData(queryKey)).toMatchObject({ version: 2 })
      expect(fetches.get(JSON.stringify(queryKey))).toBe(2)
    }
    expect(queryClient.getQueryData(communityKeys.forumSidebarThreads("srv_a")))
      .toMatchObject({ threads: [], serverNow: "2026-08-01T00:00:00.000Z" })
    expect(queryClient.getQueryState(communityKeys.forumSidebarThreads("srv_b"))?.isInvalidated)
      .toBe(true)
    expect(apiFetch.mock.calls.filter(([url]) => String(url).includes("/channels?")))
      .toHaveLength(1)
    expect(queryClient.getQueryState(communityKeys.forumSidebarRetained("srv_b", "private-child"))?.isInvalidated)
      .toBe(true)
    unsubscribes.forEach((unsubscribe) => unsubscribe())
    queryClient.clear()
  })

  it("applies reconnect jitter and marks multiple cached inactive servers stale with refetchType none", async () => {
    const forumChannelCalls: string[] = []
    mockReconnectApi((url) => {
      if (url.includes("/channels?")) {
        forumChannelCalls.push(url)
        return forumSidebarResponse(url, "2026-11-26T00:00:00.000Z")
      }
      if (url !== "/api/community/users/me/read-state" && url !== "/api/community/users/me/notifications") {
        return {}
      }
    })
    const queryClient = newTestQueryClient()
    const registry = createCommunityDbRegistry(queryClient, "u_me")
    for (let s = 0; s < 5; s++) {
      queryClient.setQueryData(communityKeys.server(`srv-${s}`), { id: `srv-${s}` })
    }
    registry.runtime.ui.actions.setCurrentServerId("srv-0")

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    const startedAt = Date.now()
    await runReconnect(queryClient, 500, { jitterMs: 60 })
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeGreaterThanOrEqual(50)
    expect(forumChannelCalls).toHaveLength(1)
    expect(forumChannelCalls[0]).toContain("/servers/srv-0/channels?")
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: communityKeys.server("srv-0"),
      exact: true,
      refetchType: "active",
    })
    for (let s = 1; s < 5; s++) {
      expect(queryClient.getQueryState(communityKeys.server(`srv-${s}`))?.isInvalidated).toBe(true)
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: communityKeys.server(`srv-${s}`),
        exact: true,
        refetchType: "none",
      })
    }
    queryClient.clear()
  })

  it("starts visible list policies immediately without waiting for background jitter", async () => {
    vi.useFakeTimers()
    const started: string[] = []
    const originalInvalidate = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) => {
      if (filters?.queryKey) started.push(JSON.stringify(filters.queryKey))
      return originalInvalidate(filters, options)
    })

    const work = runReconnect(capturedQueryClient, 1_000, { jitterMs: 500 })
    await flushMicrotasks()

    expect(started).toContain(JSON.stringify(communityKeys.dms()))
    expect(started).toContain(JSON.stringify(communityKeys.inboxMarked()))
    expect(started).toContain(JSON.stringify(communityKeys.servers()))
    expect(started).not.toContain(JSON.stringify(communityKeys.friends()))
    expect(started).not.toContain(JSON.stringify(communityKeys.machines()))
    expect(started).not.toContain(JSON.stringify(communityKeys.schedule()))

    await vi.advanceTimersByTimeAsync(500)
    await work

    expect(started).toContain(JSON.stringify(communityKeys.friends()))
    expect(started).toContain(JSON.stringify(communityKeys.machines()))
    expect(started).toContain(JSON.stringify(communityKeys.schedule()))
    vi.useRealTimers()
  })

  it("invalidates all cached server and DM sidebar following-bots queries across reconnect, including inactive servers", async () => {
    getCapturedRuntime().ui.actions.setCurrentServerId("srv-active")
    const activeSrvKey = communityKeys.serverFollowingBots("srv-active")
    const inactiveSrvKey = communityKeys.serverFollowingBots("srv-inactive")
    const dmKey = communityKeys.dmFollowingBots()
    seedQueries(capturedQueryClient, [
      [activeSrvKey, { channels: {} }],
      [inactiveSrvKey, { channels: {} }],
      [dmKey, { channels: {} }],
    ])

    await runOnlyPolicies(capturedQueryClient, ["focused-following-bots"])

    expectInvalidated(capturedQueryClient, activeSrvKey, inactiveSrvKey, dmKey)
  })

  it("reconciles notification settings, non-active serverFollowingBots, searched server members, standalone thread parent access roster, forum tags, invitable friends, and status overlays on reconnect", async () => {
    const apiFetch = mockReconnectApi((path) => {
      if (path === "/api/community/users/me/attention") {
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
      if (path === "/api/community/users/me/notifications") {
        return [{ id: "ns_1", serverId: null, channelId: "ch_muted", level: "nothing" }]
      }
      if (path === "/api/community/users/dm_peer/profile") {
        return profileFixture("dm_peer", {
          name: "NonFriendPeer",
          discriminator: "0009",
          image: "/api/community/users/dm_peer/avatar?v=1",
          avatarVersion: 1,
          statusEmoji: "🚀",
          statusText: "Shipping",
        })
      }
    }, { forumServerNow: "2026-11-26T00:00:00.000Z" })

    uiActions().setCurrentServerId("srv_a")
    uiActions().setCurrentChannelId("thread_mobile")
    uiActions().subscribe({ channelId: "thread_mobile", dmConversationId: "dm_non_friend" })
    getCapturedRuntime().ws.actions.observeChannelScope("srv_a", "thread_mobile", "ch_parent")
    await seedCanonicalFocusedChannel({
      name: "Standalone Thread",
      parentChannelId: "ch_parent",
      parentMessageId: "m_parent_opener",
    })
    await publishDmConversations(capturedQueryClient, [
      dmListRowFixture({ id: "dm_non_friend", userId: "dm_peer", name: "NonFriendPeer" }, "u_me"),
    ])
    getCommunityDbRegistry(capturedQueryClient)!.collections.friendships.utils.writeUpsert({
      id: "fr_dm_peer",
      userId: "dm_peer",
      kind: "accepted",
    })

    const searchedMembersA = [...communityKeys.members("srv_a"), "search", "ali"] as const
    const searchedMembersB = [...communityKeys.members("srv_b"), "search", "bob"] as const
    seedQueries(capturedQueryClient, [
      [communityKeys.server("srv_a"), { id: "srv_a" }],
      [communityKeys.server("srv_b"), { id: "srv_b" }],
      [searchedMembersA, { members: [] }],
      [searchedMembersB, { members: [] }],
      [communityKeys.invitableFriends("srv_a"), { friendIds: [] }],
      [communityKeys.invitableFriends("srv_b"), { friendIds: [] }],
      [communityKeys.serverFollowingBots("srv_a"), { channels: {} }],
      [communityKeys.serverFollowingBots("srv_b"), { channels: {} }],
      [communityKeys.forumTags("ch_parent"), { tags: ["bug"] }],
      [communityKeys.forumTags("ch_other_forum"), { tags: ["old"] }],
      [communityKeys.channelMembers("ch_parent", "access"), { members: [] }],
      [communityKeys.channelPresence("dm_non_friend"), { online: [] }],
      [communityKeys.channelPresence("group_other"), { online: [] }],
      [communityKeys.selfProfile(), { id: "u_me" }],
      [communityKeys.profile("closed_member"), { id: "closed_member" }],
    ])

    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const summary = await runReconnect(capturedQueryClient, 0, { jitterMs: 0 })

    expect(apiFetch).toHaveBeenCalledWith("/api/community/users/me/notifications", expect.anything())
    expect(capturedQueryClient.getQueryData(communityKeys.notificationSettings())).toEqual({
      ids: ["channel:ch_muted"],
    })
    expect(apiFetch).toHaveBeenCalledWith("/api/community/users/dm_peer/profile", expect.anything())
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.channelMembers("ch_parent", "access"),
      refetchType: "active",
    })
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.channelPresence("dm_non_friend"),
      exact: true,
      refetchType: "active",
    })
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.channelPresence("group_other"),
      exact: true,
      refetchType: "none",
    })
    expectInvalidated(
      capturedQueryClient,
      communityKeys.serverFollowingBots("srv_a"),
      communityKeys.serverFollowingBots("srv_b"),
      communityKeys.selfProfile(),
      communityKeys.profile("closed_member"),
      searchedMembersA,
      searchedMembersB,
      communityKeys.channelMembers("ch_parent", "access"),
      communityKeys.channelPresence("dm_non_friend"),
      communityKeys.channelPresence("group_other"),
      communityKeys.forumTags("ch_parent"),
      communityKeys.forumTags("ch_other_forum"),
      communityKeys.invitableFriends("srv_a"),
      communityKeys.invitableFriends("srv_b"),
    )
    expect(summary.failureCount).toBe(0)
  })

  it("refreshes sidebar following-bots on foreground recovery and reuses the run on immediate reconnect", async () => {
    const { reconcileCommunityForeground } = await import("./reconnect")
    const { client, runtime } = await createCommunityQueryOwner("u_fg")
    runtime.ui.actions.setCurrentServerId("srv_fg")
    runtime.ui.actions.subscribe({ channelId: "ch_fg" })

    const srvKey = communityKeys.serverFollowingBots("srv_fg")
    const dmKey = communityKeys.dmFollowingBots()
    const botsKey = communityKeys.bots()
    client.setQueryData(srvKey, { channels: {} })
    client.setQueryData(dmKey, { channels: {} })
    client.setQueryData(botsKey, { bots: [] })

    const serverFetch = vi.fn(async () => ({ channels: {} }))
    const dmFetch = vi.fn(async () => ({ channels: {} }))
    const botsFetch = vi.fn(async () => ({ bots: [] }))
    const subs = [
      observeQuery(client, srvKey, serverFetch).unsubscribe,
      observeQuery(client, dmKey, dmFetch).unsubscribe,
      observeQuery(client, botsKey, botsFetch).unsubscribe,
    ]

    try {
      await reconcileCommunityForeground(client)
      expect(serverFetch).toHaveBeenCalledTimes(1)
      expect(dmFetch).toHaveBeenCalledTimes(1)
      expect(botsFetch).toHaveBeenCalledTimes(1)

      // Immediate reconnect within the dedup window reuses the foreground run instead of double-fetching.
      await runOnlyPolicies(client, ["focused-following-bots", "identity-surfaces"])
      expect(serverFetch).toHaveBeenCalledTimes(1)
      expect(dmFetch).toHaveBeenCalledTimes(1)
      expect(botsFetch).toHaveBeenCalledTimes(1)
    } finally {
      for (const unsub of subs) unsub()
      client.clear()
    }
  })

  it("marks inactive cached pins and channelMembers stale with refetchType none on reconnect while focused ones refetch", async () => {
    const { client, runtime } = await createCommunityQueryOwner("u_pin_roster")
    runtime.ui.actions.setCurrentServerId("srv_1")
    runtime.ui.actions.subscribe({ channelId: "ch_focus" })

    const activePinsKey = communityKeys.pins("ch_focus")
    const inactivePinsKey = communityKeys.pins("ch_inactive")
    const activeMembersKey = communityKeys.channelMembers("ch_focus", "notify")
    const inactiveAccessKey = communityKeys.channelMembers("ch_inactive", "access")
    const inactiveNotifyKey = communityKeys.channelMembers("ch_inactive", "notify")
    const emptyRoster = (relation: "access" | "notify") => ({
      serverId: "srv_1", relation, creatorIds: [], members: [], observed: true,
    })
    seedQueries(client, [
      [activePinsKey, { pins: [] }],
      [inactivePinsKey, { pins: [{ id: "m_old" }] }],
      [activeMembersKey, emptyRoster("notify")],
      [inactiveAccessKey, emptyRoster("access")],
      [inactiveNotifyKey, emptyRoster("notify")],
    ])

    const activePinsFetch = vi.fn(async () => ({ pins: [] }))
    const activeMembersFetch = vi.fn(async () => emptyRoster("notify"))
    const subs = [
      observeQuery(client, activePinsKey, activePinsFetch).unsubscribe,
      observeQuery(client, activeMembersKey, activeMembersFetch).unsubscribe,
    ]
    const spy = vi.spyOn(client, "invalidateQueries")

    try {
      await runOnlyPolicies(client, ["focused-pins", "focused-channel-roster"])

      expect(activePinsFetch).toHaveBeenCalledTimes(1)
      expect(activeMembersFetch).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: inactivePinsKey, exact: true, refetchType: "none" })
      expect(spy).toHaveBeenCalledWith({ queryKey: communityKeys.channelMembers("ch_inactive"), refetchType: "none" })
      expectInvalidated(client, inactivePinsKey, inactiveAccessKey, inactiveNotifyKey)

      // Also marks inactive pins stale when no channel is currently focused.
      client.setQueryData(inactivePinsKey, { pins: [{ id: "m_fresh" }] })
      expect(client.getQueryState(inactivePinsKey)?.isInvalidated).toBe(false)
      runtime.ui.actions.subscribe({})
      await runOnlyPolicies(client, ["focused-pins"])
      expectInvalidated(client, inactivePinsKey)
    } finally {
      for (const unsub of subs) unsub()
      client.clear()
    }
  })

  it("marks inactive cached threads and forumFeed queries stale with refetchType none on reconnect while focused ones refetch", async () => {
    const { client, runtime } = await createCommunityQueryOwner("u_threads_reconnect")
    runtime.ui.actions.setCurrentServerId("srv_1")
    runtime.ui.actions.subscribe({ channelId: "forum_focus" })

    const activeFeedKey = communityKeys.forumFeed("forum_focus", null)
    const inactiveThreadsKey = communityKeys.threads("forum_other")
    const inactiveFeedKey = communityKeys.forumFeed("forum_other", null)
    const inactiveTaggedFeedKey = communityKeys.forumFeed("forum_other", "bug")
    const emptyFeed = { pages: [], pageParams: [null] }
    seedQueries(client, [
      [activeFeedKey, emptyFeed],
      [inactiveThreadsKey, { threads: [], parentType: "forum", serverId: "srv_1", parentChannelId: "forum_other" }],
      [inactiveFeedKey, emptyFeed],
      [inactiveTaggedFeedKey, emptyFeed],
    ])

    const activeFeedFetch = vi.fn(async () => emptyFeed)
    const { unsubscribe: sub } = observeQuery(client, activeFeedKey, activeFeedFetch)
    const spy = vi.spyOn(client, "invalidateQueries")

    try {
      await runOnlyPolicies(client, ["focused-threads"])

      expect(activeFeedFetch).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: communityKeys.threads("forum_focus"), refetchType: "active" })
      expect(spy).toHaveBeenCalledWith({ queryKey: communityKeys.threads("forum_other"), refetchType: "none" })
      expectInvalidated(client, inactiveThreadsKey, inactiveFeedKey, inactiveTaggedFeedKey)

      // Also marks inactive cached forum feeds stale when no forum/channel is focused.
      client.setQueryData(inactiveFeedKey, emptyFeed)
      expect(client.getQueryState(inactiveFeedKey)?.isInvalidated).toBe(false)
      runtime.ui.actions.subscribe({})
      await runOnlyPolicies(client, ["focused-threads"])
      expectInvalidated(client, inactiveFeedKey)
    } finally {
      sub()
      client.clear()
    }
  })

  it("recovers errored active community queries on foreground resume without refetching healthy, 4xx/non-retryable, hidden, or 3s-deduped queries", async () => {
    const { reconcileCommunityForeground, recoverErroredActiveCommunityQueries } = await import("./reconnect")
    const { client } = await createCommunityQueryOwner("recover-viewer")
    const mkCase = (
      ch: string,
      fn: ReturnType<typeof vi.fn<() => Promise<unknown>>>,
      expected: "error" | "success" = "error",
    ): [readonly unknown[], ReturnType<typeof vi.fn<() => Promise<unknown>>>, "error" | "success"] => [
      communityKeys.channelMembers(ch, "access"),
      fn,
      expected,
    ]
    const cases = [
      mkCase("ch_priv", vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue({ members: ["u1"] })),
      mkCase("ch_denied", vi.fn().mockRejectedValue(new ApiError("forbidden", 403))),
      mkCase("ch_429", vi.fn().mockRejectedValue(new ApiError("too many requests", 429))),
      mkCase("ch_400", vi.fn().mockRejectedValue(new ApiError("bad request", 400))),
      mkCase(
        "ch_nonretry",
        vi.fn().mockRejectedValue(
          new CommunityApiError({ code: "invalid_input", message: "invalid", retryable: false }, 500),
        ),
      ),
      mkCase("ch_schema", vi.fn().mockRejectedValue(new CommunityResourceError(new Error("parse")))),
      mkCase("ch_ok", vi.fn().mockResolvedValue({ members: ["u2"] }), "success"),
    ]
    const [erroredKey, erroredFn] = cases[0]!
    const subs = cases.map(([key, fn]) => observeQuery(client, key, () => fn(), { retry: false }).unsubscribe)
    try {
      await vi.waitFor(() => {
        for (const [key, , expected] of cases) expect(client.getQueryState(key)?.status).toBe(expected)
      })
      await withPropOverride(navigator, "onLine", false, true, async () => {
        await recoverErroredActiveCommunityQueries(client)
        expect(erroredFn).toHaveBeenCalledTimes(1)
      })
      await withPropOverride(document, "visibilityState", "hidden", "visible", async () => {
        await recoverErroredActiveCommunityQueries(client)
        expect(erroredFn).toHaveBeenCalledTimes(1)
      })
      await reconcileCommunityForeground(client)
      expect(erroredFn).toHaveBeenCalledTimes(2)
      expect(client.getQueryState(erroredKey)?.status).toBe("success")
      for (const [, fn] of cases.slice(1)) expect(fn).toHaveBeenCalledTimes(1)

      // Foreground -> WS reconnect within the 3s dedup window must not re-run errored recovery.
      const erroredKey2 = communityKeys.channelMembers("ch_dedup", "access")
      const erroredFn2 = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue({ members: [] })
      subs.push(observeQuery(client, erroredKey2, erroredFn2, { retry: false }).unsubscribe)
      await vi.waitFor(() => expect(client.getQueryState(erroredKey2)?.status).toBe("error"))
      await runOnlyPolicies(client, [])
      expect(erroredFn2).toHaveBeenCalledTimes(1)
    } finally {
      for (const unsub of subs) unsub()
      client.clear()
    }
  })

  it(
    "P1-2: bot-tasks reconnect policy reuses recent foreground run and refreshes open botTaskDetail without abort",
    async () => {
      const { reconcileActiveBotTaskAndMarkQueries, noteCommunityWsDisconnect } = await import("./reconnect")
      const client = newTestQueryClient()
      createCommunityDbRegistry(client, "u_me")
      let tasksFetches = 0
      let detailFetches = 0
      let detailAborted = false
      const { observer: tasksObs, unsubscribe: unsubTasks } = observeQuery(
        client,
        communityKeys.botTasks(),
        async () => {
          tasksFetches += 1
          return { tasks: [] }
        },
      )
      const { observer: detailObs, unsubscribe: unsubDetail } = observeQuery(
        client,
        communityKeys.botTaskDetail("msg_recon_1"),
        async ({ signal }) => {
          detailFetches += 1
          signal.addEventListener("abort", () => { detailAborted = true })
          return { pages: [{ task: { messageId: "msg_recon_1" }, replies: [], events: [] }], pageParams: [null] }
        },
      )
      try {
        await vi.waitFor(() => {
          expect(tasksObs.getCurrentResult().isSuccess).toBe(true)
          expect(detailObs.getCurrentResult().isSuccess).toBe(true)
        })
        // 1. Foreground refresh runs botTasks + botTaskDetail.
        await reconcileActiveBotTaskAndMarkQueries(client)
        await vi.waitFor(() => {
          expect(tasksFetches).toBe(2)
          expect(detailFetches).toBe(2)
        })
        // 2. Immediate reconnect policy within 3s reuses the foreground bot-tasks run (no duplicate list fetch).
        await runOnlyPolicies(client, ["bot-tasks"])
        expect(tasksFetches).toBe(2)

        // 3. After disconnect clears completed runs, reconnect policy refreshes exact botTasks + schedules detail,
        // and marks inactive cached botTaskDetail stale without refetching.
        const inactiveDetailKey = communityKeys.botTaskDetail("msg_recon_inactive")
        client.setQueryData(inactiveDetailKey, {
          pages: [{ task: { messageId: "msg_recon_inactive" }, replies: [], events: [] }],
          pageParams: [null],
        })
        noteCommunityWsDisconnect(client)
        await runOnlyPolicies(client, ["bot-tasks"])
        await vi.waitFor(() => {
          expect(tasksFetches).toBe(3)
          expect(detailFetches).toBeGreaterThanOrEqual(3)
        })
        expect(detailAborted).toBe(false)
        expect(client.getQueryState(inactiveDetailKey)?.isInvalidated).toBe(true)
      } finally {
        unsubTasks()
        unsubDetail()
        client.clear()
      }
    },
  )

  it(
    "R5-P1-1: reconciles serverMyPreferences and allServerMyPreferences across WS reconnect and foreground resume",
    async () => {
      const { reconcileCommunityForeground } = await import("./reconnect")
      const { client, runtime } = await createCommunityQueryOwner("prefs-viewer")
      runtime.ui.actions.setCurrentServerId("srv_1")

      const srvPrefsKey = communityKeys.serverMyPreferences("srv_1")
      const allPrefsKey = communityKeys.allServerMyPreferences()
      const inactiveSrvPrefsKey = communityKeys.serverMyPreferences("srv_inactive")
      let srvFetches = 0
      let allFetches = 0
      const { observer: srvObs, unsubscribe: unsubSrv } = observeQuery(client, srvPrefsKey, async () => {
        srvFetches += 1
        return { serverId: "srv_1", hideMyBots: srvFetches > 1 }
      })
      const { observer: allObs, unsubscribe: unsubAll } = observeQuery(client, allPrefsKey, async () => {
        allFetches += 1
        return { servers: [] }
      })
      try {
        await vi.waitFor(() => {
          expect(srvObs.getCurrentResult().isSuccess).toBe(true)
          expect(allObs.getCurrentResult().isSuccess).toBe(true)
        })
        client.setQueryData(inactiveSrvPrefsKey, { serverId: "srv_inactive", hideMyBots: false })

        // 1. WS reconnect invalidates active + inactive serverMyPreferences and allServerMyPreferences.
        await runOnlyPolicies(client, ["all-cached-servers"])
        await vi.waitFor(() => {
          expect(srvFetches).toBe(2)
          expect(allFetches).toBe(2)
        })
        expect(client.getQueryState(inactiveSrvPrefsKey)?.isInvalidated).toBe(true)

        // 2. Foreground resume refreshes active serverMyPreferences and allServerMyPreferences.
        await reconcileCommunityForeground(client)
        await vi.waitFor(() => {
          expect(srvFetches).toBe(3)
          expect(allFetches).toBe(3)
        })

        // 3. R5-R2 P2-1: Immediate WS reconnect within the 3s foreground dedup window reuses
        // the foreground all-server-my-preferences run without double-fetching.
        await runOnlyPolicies(client, ["all-cached-servers"])
        expect(allFetches).toBe(3)
      } finally {
        unsubSrv()
        unsubAll()
        client.clear()
      }
    },
  )

  it(
    "R6 B-P1-2: status-overlay skips unscoped DM peer /profile for non-friend or blocked peer, allows own bot",
    async () => {
      const apiFetch = getCommunityApiFetchMock()
      apiFetch.mockImplementation(async (url: unknown) =>
        profileFixture(String(url).split("/").at(-2) ?? "peer", { name: "Peer", kind: "bot" }),
      )
      const registry = getCommunityDbRegistry(capturedQueryClient)!
      await publishDmConversations(capturedQueryClient, [
        dmListRowFixture({ id: "dm_stranger", userId: "u_stranger", name: "Stranger" }, "u_me"),
        dmListRowFixture({ id: "dm_blocked", userId: "u_blocked", name: "Blocked" }, "u_me"),
        dmListRowFixture({ id: "dm_own_bot", userId: "b_own", name: "OwnBot" }, "u_me"),
      ])
      registry.collections.friendships.utils.writeUpsert({ id: "fr_blk", userId: "u_blocked", kind: "accepted" })
      registry.collections.friendships.utils.writeUpsert({
        id: "blocked:u_blocked", userId: "u_blocked", kind: "blocked",
      })
      registry.collections.profiles.utils.writeUpsert(
        botProfileRow("b_own", { name: "OwnBot", statusEmoji: null, statusText: null }),
      )

      // 1. Non-friend non-owner DM peer: must NOT call unscoped /users/u_stranger/profile.
      uiActions().subscribe({ dmConversationId: "dm_stranger" })
      await runOnlyPolicies(capturedQueryClient, ["status-overlay"])
      expect(apiFetch).not.toHaveBeenCalledWith("/api/community/users/u_stranger/profile", expect.anything())

      // 2. Blocked peer (even with stale accepted row): must NOT call /users/u_blocked/profile.
      uiActions().subscribe({ dmConversationId: "dm_blocked" })
      await runOnlyPolicies(capturedQueryClient, ["status-overlay"])
      expect(apiFetch).not.toHaveBeenCalledWith("/api/community/users/u_blocked/profile", expect.anything())

      // 3. Viewer-owned bot peer (without friendship): DOES call /users/b_own/profile.
      uiActions().subscribe({ dmConversationId: "dm_own_bot" })
      await runOnlyPolicies(capturedQueryClient, ["status-overlay"])
      expect(apiFetch).toHaveBeenCalledWith("/api/community/users/b_own/profile", expect.anything())
    },
  )

  it(
    "R7 B-P2-1: focused-channel-roster invalidates non-focused cached permissions, posters, and addable-members",
    async () => {
      const bgPermsKey = communityKeys.channelPermissions("ch_bg")
      const bgPostersKey = communityKeys.channelPosters("ch_bg")
      const bgAddableKey = communityKeys.channelAddableMembers("ch_bg")
      seedQueries(capturedQueryClient, [
        [bgPermsKey, { channelId: "ch_bg", overrides: [] }],
        [bgPostersKey, { posters: [] }],
        [bgAddableKey, { serverId: "srv_1", members: [] }],
        [communityKeys.channelPermissions("ch_focus"), { channelId: "ch_focus", overrides: [] }],
      ])
      uiActions().subscribe({ channelId: "ch_focus" })

      const invSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
      await runOnlyPolicies(capturedQueryClient, ["focused-channel-roster"])

      expect(invSpy).toHaveBeenCalledWith({ queryKey: bgPermsKey, refetchType: "none", exact: true })
      expect(invSpy).toHaveBeenCalledWith({ queryKey: bgPostersKey, refetchType: "none", exact: true })
      expect(invSpy).toHaveBeenCalledWith({ queryKey: bgAddableKey, refetchType: "none" })
      expectInvalidated(capturedQueryClient, bgPermsKey, bgPostersKey, bgAddableKey)
      invSpy.mockRestore()
    },
  )

  it(
    "R8 B-P0-3: reconnect scrubs inactive/active non-owned bot profile cards and non-focused server/channel caches",
    async () => {
      const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
      const registry = getCommunityDbRegistry(capturedQueryClient)!
      await writeCommunityCollectionChanges(registry, "profiles", [
        ownBotProfile(),
        botProfileRow("bot_ext", {
          name: "ExtBot", discriminator: "0002", aboutMe: "secret", ownerUserId: "u_other", ownedByViewer: false,
        }),
      ])
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_active")
      getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focus" })

      const mkBotCard = (id: string, owned: boolean) =>
        botCardFixture(id, owned, {
          ownerProfile: { id: owned ? "u_me" : "u_other", handle: "Owner#0001" },
          runtime: { backend: "codex" },
        })
      const inactiveCard3 = communityKeys.profile("bot_ext")
      const inactiveCard4 = communityKeys.profile("bot_ext", "srv_bg")
      const activeCard4 = communityKeys.profile("bot_ext", "srv_active")
      const ownCard = communityKeys.profile("bot_own")
      const bgMembersKey = communityKeys.members("srv_bg")
      const bgBansKey = communityKeys.bans("srv_bg")
      const bgChMembersKey = communityKeys.channelMembers("ch_bg")
      const bgAddableKey = communityKeys.channelAddableMembers("ch_bg")
      const bgPostersKey = communityKeys.channelPosters("ch_bg")
      const bgPermsKey = communityKeys.channelPermissions("ch_bg")
      seedQueries(capturedQueryClient, [
        [inactiveCard3, mkBotCard("bot_ext", false)],
        [inactiveCard4, mkBotCard("bot_ext", false)],
        [activeCard4, mkBotCard("bot_ext", false)],
        [ownCard, mkBotCard("bot_own", true)],
        [communityKeys.server("srv_bg"), { id: "srv_bg" }],
        [bgMembersKey, memberPages([
          workingBot("bot_ext", { id: "m1", addRestrictedReason: "owner_not_in_channel" }),
          workingBot("bot_own", { id: "m2" }),
        ])],
        [bgBansKey, {
          bans: [{ userId: "bot_ext", isBot: true, kind: "bot" }, { userId: "bot_own", isBot: true, kind: "bot" }],
        }],
        [bgChMembersKey, { serverId: "srv_bg", members: [workingBot("bot_ext"), workingBot("bot_own")] }],
        [bgAddableKey, {
          serverId: "srv_bg",
          members: [
            { userId: "bot_ext", isBot: true, addRestrictedReason: "owner_not_in_channel" },
            { userId: "bot_own", isBot: true },
          ],
        }],
        [bgPostersKey, { posters: [{ userId: "bot_ext", kind: "bot" }, { userId: "bot_own", kind: "bot" }] }],
        [bgPermsKey, channelPermsFixture(
          "read",
          [
            { userId: "bot_ext", kind: "bot", permission: "read" },
            { userId: "bot_own", kind: "bot", permission: "write" },
          ],
          ["bot_ext2", "bot_own"],
        )],
      ])

      const refetchGate = deferred<unknown>()
      const { unsubscribe: unsub } = observeQuery(
        capturedQueryClient,
        activeCard4,
        () => refetchGate.promise,
        { enabled: true },
      )
      const scrubbedCard = profileFixture("bot_ext", { mutualServers: 1 })
      try {
        const reconcilePromise = runOnlyPolicies(
          capturedQueryClient,
          ["status-overlay", "all-cached-servers", "focused-channel-roster"],
        )
        await vi.waitFor(() => expect(capturedQueryClient.getQueryData(activeCard4)).toEqual(scrubbedCard))
        refetchGate.resolve(scrubbedCard)
        await reconcilePromise

        expect(capturedQueryClient.getQueryState(inactiveCard3)).toBeUndefined()
        expect(capturedQueryClient.getQueryState(inactiveCard4)).toBeUndefined()
        expect(capturedQueryClient.getQueryData(ownCard)).toMatchObject({ kind: "bot", ownedByViewer: true })

        expect(capturedQueryClient.getQueryData(bgMembersKey)).toEqual(memberPages([
          scrubbedBot("bot_ext", { id: "m1" }),
          workingBot("bot_own", { id: "m2" }),
        ]))
        expect(capturedQueryClient.getQueryData(bgBansKey)).toEqual({
          bans: [{ userId: "bot_ext", isBot: false, kind: "human" }, { userId: "bot_own", isBot: true, kind: "bot" }],
        })
        expect(capturedQueryClient.getQueryData(bgChMembersKey)).toEqual({
          serverId: "srv_bg",
          members: [scrubbedBot("bot_ext"), workingBot("bot_own")],
        })
        expect(capturedQueryClient.getQueryData(bgAddableKey)).toEqual({
          serverId: "srv_bg",
          members: [scrubbedBot("bot_ext"), { userId: "bot_own", isBot: true }],
        })
        expect(capturedQueryClient.getQueryData(bgPostersKey)).toEqual({
          posters: [{ userId: "bot_ext", kind: "human" }, { userId: "bot_own", kind: "bot" }],
        })
        expect(capturedQueryClient.getQueryData(bgPermsKey)).toEqual(channelPermsFixture(
          "read",
          [
            { userId: "bot_ext", kind: "human", permission: "read" },
            { userId: "bot_own", kind: "bot", permission: "write" },
          ],
          ["bot_own"],
        ))
        expectInvalidated(capturedQueryClient, bgMembersKey, bgBansKey, bgChMembersKey, bgPermsKey)
      } finally {
        unsub()
      }
    },
  )

  it(
    "R8 R2 P0-1 & P2-3: scrubs inactive active-server/focused-channel caches and refetches active 4-seg DM peer card",
    async () => {
      const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
      const { canonicalChannelMembershipRow, canonicalChannelRow } = await import("@/lib/community-db/schema")
      const { channelResourceFixture } = await import("@/test/community-resource-fixtures")

      const registry = getCommunityDbRegistry(capturedQueryClient)!
      await writeCommunityCollectionChanges(registry, "friendships", [
        { id: "fr_dm_bot", userId: "bot_dm_peer", kind: "accepted" },
      ])
      await writeCommunityCollectionChanges(registry, "channels", [
        canonicalChannelRow(channelResourceFixture({ id: "dm_peer_ch", serverId: null, name: "PeerDM", type: "dm" })),
      ])
      await writeCommunityCollectionChanges(registry, "channelMemberships", [
        canonicalChannelMembershipRow("dm_peer_ch", "bot_dm_peer", "access", { source: "explicit" }),
      ])
      await writeCommunityCollectionChanges(registry, "profiles", [
        ownBotProfile(),
        botProfileRow("bot_dm_peer", {
          name: "PeerBot", discriminator: "0002", aboutMe: "bio", ownerUserId: "u_other", ownedByViewer: false,
        }),
      ])
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_active")
      getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focus", dmConversationId: "dm_peer_ch" })

      // Inactive caches on the ACTIVE server (closed member drawer & bans modal) and FOCUSED channel!
      const actMembersKey = communityKeys.members("srv_active")
      const actBansKey = communityKeys.bans("srv_active")
      const focChMembersKey = communityKeys.channelMembers("ch_focus", "access")
      const focAddableKey = communityKeys.channelAddableMembers("ch_focus")
      const focPostersKey = communityKeys.channelPosters("ch_focus")
      const focPermsKey = communityKeys.channelPermissions("ch_focus")
      const peerCard4Key = communityKeys.profile("bot_dm_peer", "srv_active")
      const cardData = botCardFixture("bot_dm_peer", false, {
        name: "PeerBot",
        discriminator: "0002",
        aboutMe: "bio",
      })
      seedQueries(capturedQueryClient, [
        [communityKeys.server("srv_active"), { id: "srv_active" }],
        [actMembersKey, memberPages([
          { id: "m1", userId: "bot_dm_peer", isBot: true, addRestrictedReason: "owner_not_in_channel" },
          { id: "m2", userId: "bot_own", isBot: true },
        ])],
        [actBansKey, {
          bans: [{ userId: "bot_dm_peer", isBot: true, kind: "bot" }, { userId: "bot_own", isBot: true, kind: "bot" }],
        }],
        [focChMembersKey, {
          serverId: "srv_active",
          members: [{ userId: "bot_dm_peer", isBot: true }, { userId: "bot_own", isBot: true }],
        }],
        [focAddableKey, {
          serverId: "srv_active",
          members: [{ userId: "bot_dm_peer", isBot: true, addRestrictedReason: "owner_not_in_channel" }],
        }],
        [focPostersKey, { posters: [{ userId: "bot_dm_peer", kind: "bot" }, { userId: "bot_own", kind: "bot" }] }],
        [focPermsKey, channelPermsFixture(
          "none",
          [{ userId: "bot_dm_peer", kind: "bot", permission: "read" }],
          [],
          ["bot_other"],
        )],
        // P2-3: Active 4-segment profile card for focusedDmPeerId must NOT be skipped by canFetchFocusedDmPeer!
        [peerCard4Key, cardData],
      ])
      let card4Refetched = false
      const { unsubscribe: unsub } = observeQuery(
        capturedQueryClient,
        peerCard4Key,
        async () => {
          card4Refetched = true
          return { ...cardData, kind: "human" as const, aboutMe: "", statusEmoji: null, statusText: null }
        },
        { enabled: true },
      )
      try {
        await runOnlyPolicies(capturedQueryClient, ["status-overlay", "all-cached-servers", "focused-channel-roster"])

        expect(capturedQueryClient.getQueryData(actMembersKey)).toEqual(memberPages([
          scrubbedBot("bot_dm_peer", { id: "m1" }),
          { id: "m2", userId: "bot_own", isBot: true },
        ]))
        expect(capturedQueryClient.getQueryData(actBansKey)).toEqual({
          bans: [
            { userId: "bot_dm_peer", isBot: false, kind: "human" },
            { userId: "bot_own", isBot: true, kind: "bot" },
          ],
        })
        expect(capturedQueryClient.getQueryData(focChMembersKey)).toEqual({
          serverId: "srv_active",
          members: [scrubbedBot("bot_dm_peer"), { userId: "bot_own", isBot: true }],
        })
        expect(capturedQueryClient.getQueryData(focAddableKey)).toEqual({
          serverId: "srv_active",
          members: [scrubbedBot("bot_dm_peer")],
        })
        expect(capturedQueryClient.getQueryData(focPostersKey)).toEqual({
          posters: [{ userId: "bot_dm_peer", kind: "human" }, { userId: "bot_own", kind: "bot" }],
        })
        expect(capturedQueryClient.getQueryData(focPermsKey)).toEqual(channelPermsFixture(
          "none",
          [{ userId: "bot_dm_peer", kind: "human", permission: "read" }],
        ))
        expect(card4Refetched).toBe(true)
      } finally {
        unsub()
      }
    },
  )

  it(
    "R9 B-P1-1: scrubs ACTIVE server/channel bot caches and refetches members/bans even with reusable active-server",
    async () => {
      const { noteCommunityWsDisconnect } = await import("./reconnect")
      const { recordForegroundRun } = await import("./foreground-reconcile-runs")
      const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")

      const registry = getCommunityDbRegistry(capturedQueryClient)!
      await writeCommunityCollectionChanges(registry, "profiles", [ownBotProfile()])
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_live")
      getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_live" })

      // Simulate long-suspend wake: foreground active-server run started right before disconnect.
      const fgGate = deferred()
      const fgPromise = recordForegroundRun(capturedQueryClient, "active-server", "srv_live", () => fgGate.promise)
      noteCommunityWsDisconnect(capturedQueryClient)
      fgGate.resolve()
      await fgPromise

      // ACTIVE server members/bans & ACTIVE channel permissions must scrub in-place and refetch post-reconnect!
      const liveMembersKey = communityKeys.members("srv_live")
      const liveBansKey = communityKeys.bans("srv_live")
      const livePermsKey = communityKeys.channelPermissions("ch_live")
      seedQueries(capturedQueryClient, [
        [communityKeys.server("srv_live"), { id: "srv_live" }],
        [liveMembersKey, memberPages([
          workingBot("bot_ext", { id: "m1" }),
          workingBot("bot_own", { id: "m2" }),
        ])],
        [liveBansKey, { bans: [{ userId: "bot_ext", isBot: true }] }],
        [livePermsKey, channelPermsFixture(
          "read",
          [
            { userId: "bot_ext", kind: "bot", permission: "read" },
            { userId: "bot_own", kind: "bot", permission: "write" },
          ],
          ["bot_ext2", "bot_own"],
        )],
      ])

      const membersGate = deferred<unknown>()
      const bansGate = deferred<unknown>()
      const permsGate = deferred<unknown>()
      let membersFetchCount = 0
      let bansFetchCount = 0
      const u1 = observeQuery(capturedQueryClient, liveMembersKey, () => {
        membersFetchCount += 1
        return membersGate.promise
      }, { enabled: true }).unsubscribe
      const u2 = observeQuery(capturedQueryClient, liveBansKey, () => {
        bansFetchCount += 1
        return bansGate.promise
      }, { enabled: true }).unsubscribe
      const u3 = observeQuery(capturedQueryClient, livePermsKey, () => permsGate.promise, { enabled: true }).unsubscribe
      try {
        const p = runOnlyPolicies(capturedQueryClient, ["all-cached-servers", "focused-channel-roster"])
        await vi.waitFor(() => {
          expect(capturedQueryClient.getQueryData(livePermsKey)).toEqual(channelPermsFixture(
            "read",
            [
              { userId: "bot_ext", kind: "human", permission: "read" },
              { userId: "bot_own", kind: "bot", permission: "write" },
            ],
            ["bot_own"],
          ))
        })
        permsGate.resolve(channelPermsFixture("read", []))
        await vi.waitFor(() => {
          expect(capturedQueryClient.getQueryData(liveMembersKey)).toEqual(memberPages([
            scrubbedBot("bot_ext", { id: "m1" }),
            workingBot("bot_own", { id: "m2" }),
          ]))
          expect(capturedQueryClient.getQueryData(liveBansKey)).toEqual({
            bans: [{ userId: "bot_ext", isBot: false }],
          })
        })
        expect(membersFetchCount).toBe(1)
        expect(bansFetchCount).toBe(1)
        membersGate.resolve(memberPages([{ id: "m1", userId: "bot_ext", isBot: false }]))
        bansGate.resolve({ bans: [{ userId: "bot_ext", isBot: false }] })
        await p
      } finally {
        u1()
        u2()
        u3()
      }
    },
  )
})
