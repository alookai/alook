import { CommunityChannelResourceSchema, AttentionIncludedChannelSchema } from "@alook/shared"
import { serverRailResponseFixture, serverResourceFixture, categoryResourceFixture, channelResourceFixture, fullResourceBundleFixture, serverDirectoryFixture, resourceBundleFixture } from "@/test/community-resource-fixtures"
import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider, CancelledError } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityDbRegistry, registerCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { captureCommunityLiveSnapshotToken, publishAccountAttentionSnapshot, publishCommunityLiveSnapshot, projectCommunityWsEventToDb, publishCommunityChannelDirectory, retireCommunityChannelReading } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import { ApiError } from "@/lib/errors"
import { forumConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { serversQueryFn, serversProjectedQueryFn, serverProjectedQueryFn, useServers, useServer, useViewerServerRole, type ServersResponse, type ServerDetail } from "./use-servers"

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }))
let client: QueryClient, registry: CommunityDbRegistry
beforeEach(async () => {
  apiFetchMock.mockReset()
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  registry = createCommunityDbRegistry(client, "viewer")
  await registry.preload()
  const ownerClient = client, ownerRegistry = registry
  return async () => {
    await act(async () => {
      await ownerClient.cancelQueries(); await ownerRegistry.cleanup(); ownerClient.clear()
    })
  }
})
function Owner({ children }: PropsWithChildren) { return createElement(QueryClientProvider, { client }, createElement(CommunityDbProvider, { registry }, children)) }
const identity = { id: "srv_1", name: "Alook", discriminator: "0001", description: "Build together", icon: null, ownerId: "viewer" }
const canonical = (id = "srv_1") => serverRailResponseFixture({ servers: [{ ...identity, id, role: "member", isOwner: false }] }, "viewer").servers[0]!
function publish(snapshot: Parameters<typeof publishCommunityLiveSnapshot>[1]["snapshot"]) {
  const token = captureCommunityLiveSnapshotToken(client)
  if (snapshot.kind === "read-state") {
    return publishCommunityLiveSnapshot(client, {
      snapshot,
      proof: {
        kind: "read-state",
        token,
        signal: undefined,
        requestGeneration: 1,
        currentRequestGeneration: 1,
        targetRevision: null,
      },
    })
  }
  return publishCommunityLiveSnapshot(client, {
    snapshot,
    proof: { kind: "structural", token, signal: undefined },
  })
}
async function seedList(servers: ServersResponse["servers"] = [canonical()]) {
  await publish({ kind: "servers", data: serverRailResponseFixture({ servers }, "viewer") })
  client.setQueryData(communityKeys.servers(), servers.map((server) => server.id))
}
async function seedDetail(channels: ServerDetail["categories"][number]["channels"] = []) {
  await seedList()
  await publish({ kind: "server-detail", data: serverDirectoryFixture({ ...identity, categories: [{ id: "cat_1", name: "Main", private: false, channels }] }) })
}
async function attention(channelId: string, count = 1, parentChannelId: string | null = null) {
  await publishAccountAttentionSnapshot(client, {
    snapshot: { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: fullResourceBundleFixture("viewer", [serverResourceFixture(identity)], parentChannelId
      ? [channelResourceFixture({ id: parentChannelId, serverId: identity.id, type: "forum" }), channelResourceFixture({ id: channelId, serverId: identity.id, type: "thread", parentChannelId, parentMessageId: `opener-${channelId}` })]
      : [(registry.collections.channels.get(channelId) ? CommunityChannelResourceSchema.strip().parse(registry.collections.channels.get(channelId)) : channelResourceFixture({ id: channelId, serverId: identity.id }))]), scopes: [{ scopeId: channelId, channelId, serverId: identity.id, parentChannelId, ordinaryUnread: true, lastUnreadSeq: 4, lastAttentionSeq: 4, attentionCount: count }], items: [], limit: 100, truncated: false },
    proof: { token: captureCommunityLiveSnapshotToken(client), signal: undefined },
  })
}
function fetchList() {
  return client.query({ queryKey: communityKeys.servers(), queryFn: serversProjectedQueryFn(client), staleTime: 0 })
}
function fetchDetail() {
  return client.query({ queryKey: communityKeys.server(identity.id), queryFn: ({ signal }) => serverProjectedQueryFn(client, identity.id, signal)(), staleTime: 0 })
}
function detailApi(url: string) {
  if (url === "/api/community/servers") return serverRailResponseFixture({ servers: [identity] }, "viewer")
  if (url.endsWith("/categories")) return { categories: [categoryResourceFixture({ id: "cat_1", serverId: identity.id, name: "Main" })] }
  if (url.endsWith("/channels")) return { channels: [] }
  throw new Error("unexpected " + url)
}
async function rawList() {
  let result!: ServersResponse
  await client.query({ queryKey: ["server-transform"], queryFn: async (context) => {
    result = await serversQueryFn(context)
    return result.servers.map((server) => server.id)
  } })
  return result
}

describe("useServers / serversQueryFn", () => {
  it("materialises raw server rows into render-ready Server shape", async () => {
    apiFetchMock.mockResolvedValueOnce(
      serverRailResponseFixture(
        {
          servers: [
            {
              ...identity,
              official: true,
              badge: "official",
              role: "owner",
              mentions: 3,
              unread: true,
              privateChannelCreatePolicy: "everyone",
              defaultNotificationLevel: "all",
            },
            {
              ...identity,
              id: "srv_2",
              name: "Beta",
              discriminator: "12345",
              role: "member",
              description: "",
              official: false,
              badge: "partner",
            },
          ],
        },
        "viewer",
      ),
    )
    const data = await rawList()
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/servers",
      expect.objectContaining({ signal: expect.any(AbortSignal), assertActive: expect.any(Function) }),
    )
    expect(data.servers[0]).toMatchObject({
      ...identity,
      official: true,
      badge: "official",
      initial: "A",
      isOwner: true,
      mentions: 0,
      active: false,
      unread: false,
    })
    expect(data.servers[1]).toMatchObject({
      official: false,
      badge: "partner",
      mentions: 0,
      isOwner: false,
      unread: false,
      description: "",
    })
    expect(client.getQueryData(["server-transform"])).toEqual(["srv_1", "srv_2"])
  })

  it("preserves mentions when provided; defaults to 0 when omitted", async () => {
    apiFetchMock.mockResolvedValueOnce(serverRailResponseFixture({ servers: [{ ...identity, mentions: 7 }, { ...identity, id: "srv_2" }] }, "viewer"))
    expect((await rawList()).servers.map((server) => server.mentions)).toEqual([0, 0])
  })

  it("passes TanStack's abort signal to the canonical request", async () => {
    apiFetchMock.mockResolvedValueOnce(serverRailResponseFixture({ servers: [] }, "viewer"))
    let signal!: AbortSignal
    await client.query({ queryKey: communityKeys.servers(), queryFn: async (context) => { signal = context.signal; return (await serversQueryFn(context)).servers.map((server) => server.id) } })
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/servers", expect.objectContaining({ signal, assertActive: expect.any(Function) }))
  })

  it("populates queryClient at communityKeys.servers() with transport IDs only", async () => {
    apiFetchMock.mockResolvedValueOnce(serverRailResponseFixture({ servers: [identity] }, "viewer"))
    await fetchList()
    expect(client.getQueryData(communityKeys.servers())).toEqual([identity.id])
    expect(registry.collections.servers.get(identity.id)).toMatchObject(identity)
  })

  it("rejects a server-list response captured for an earlier account epoch", async () => {
    let release!: (value: ServersResponse) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const pending = fetchList()
    const result = pending.catch((error) => error)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    registry.runtime.ws.actions.activateProfileAccount("replacement")
    release(serverRailResponseFixture({ servers: [identity] }, "viewer"))
    expect(await result).toMatchObject({ name: "AbortError" })
    expect(registry.collections.servers.size).toBe(0)
  })

  it("confirms live list authority only for the current QueryClient and auth generation", async () => {
    apiFetchMock.mockResolvedValueOnce(serverRailResponseFixture({ servers: [] }, "viewer"))
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    expect(rendered.result.current.isLiveAuthoritative).toBe(false)
    await waitFor(() => expect(rendered.result.current.isLiveAuthoritative).toBe(true))
    await act(() => registry.runtime.ws.actions.activateProfileAccount("replacement"))
    await waitFor(() => expect(rendered.result.current.isLiveAuthoritative).toBe(false))
    rendered.unmount()
    const other = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const otherRegistry = createCommunityDbRegistry(other, "viewer")
    await otherRegistry.preload()
    apiFetchMock.mockReturnValueOnce(new Promise(() => {}))
    function OtherOwner({ children }: PropsWithChildren) { return createElement(QueryClientProvider, { client: other }, createElement(CommunityDbProvider, { registry: otherRegistry }, children)) }
    const replacement = renderHook(() => useServers(), { wrapper: OtherOwner })
    expect(replacement.result.current.isLiveAuthoritative).toBe(false)
    replacement.unmount(); await other.cancelQueries(); await otherRegistry.cleanup(); other.clear()
  })

  it("invalidates live list authority when the access epoch changes", async () => {
    apiFetchMock.mockResolvedValueOnce(serverRailResponseFixture({ servers: [] }, "viewer"))
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.isLiveAuthoritative).toBe(true))
    await act(() => registry.runtime.ws.actions.revokeServerAccess("s1"))
    await waitFor(() => expect(rendered.result.current.isLiveAuthoritative).toBe(false))
  })

  it("binds live authority to the projected unordered server membership", async () => {
    const servers = Array.from({ length: 7 }, (_, index) => ({ ...canonical("s" + (index + 1)), name: "Server " + (index + 1) }))
    apiFetchMock.mockResolvedValueOnce(serverRailResponseFixture({ servers }, "viewer"))
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.isLiveAuthoritative).toBe(true))
    expect(rendered.result.current.servers.map((server) => server.id)).toEqual(servers.map((server) => server.id))
    await act(() => client.setQueryData(communityKeys.servers(), [...servers.map((server) => server.id)].reverse()))
    expect(rendered.result.current.isLiveAuthoritative).toBe(true)
    await act(async () => await publish({ kind: "servers", data: serverRailResponseFixture({ servers: servers.slice(0, 6) }, "viewer") }))
    await waitFor(() => expect(rendered.result.current.servers).toHaveLength(6))
    expect(rendered.result.current.isLiveAuthoritative).toBe(false)
    apiFetchMock.mockResolvedValueOnce(serverRailResponseFixture({ servers }, "viewer"))
    await act(async () => { await rendered.result.current.refetch() })
    await waitFor(() => expect(rendered.result.current.isLiveAuthoritative).toBe(true))
    await act(async () => await publish({ kind: "servers", data: serverRailResponseFixture({ servers: [...servers, canonical("s8")] }, "viewer") }))
    await waitFor(() => expect(rendered.result.current.servers).toHaveLength(8))
    expect(rendered.result.current.isLiveAuthoritative).toBe(false)
  })

  it("does not confirm live list authority after a transport failure", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("offline"))
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.error).toMatchObject({ message: "offline" }))
    expect(rendered.result.current.isLiveAuthoritative).toBe(false)
  })

  it("does not let the legacy unread ledger override canonical attention", async () => {
    await seedList([canonical(), { ...canonical("s2"), unread: true, mentions: 2 }, { ...canonical("s3"), unread: true }])
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.servers).toHaveLength(3))
    expect(rendered.result.current.servers.map(({ unread, mentions }) => ({ unread, mentions }))).toEqual(Array.from({ length: 3 }, () => ({ unread: false, mentions: 0 })))
  })

  it("projects live mention-source evidence onto canonical rail rows", async () => {
    await seedList(); await attention("c1")
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.servers[0]).toMatchObject({ id: identity.id, unread: true, mentions: 1 }))
  })

  it("returns the frozen empty server list before query data arrives", () => {
    apiFetchMock.mockReturnValueOnce(new Promise(() => {}))
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    const first = rendered.result.current.servers
    rendered.rerender()
    expect(rendered.result.current.servers).toBe(first)
    expect(first).toEqual([])
  })

  it("does not retain a legacy rail unread without canonical attention", async () => {
    await seedList([{ ...canonical(), unread: true }])
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.servers[0]?.unread).toBe(false))
    await act(async () => await seedList())
    await waitFor(() => expect(rendered.result.current.servers[0]?.unread).toBe(false))
  })

  it("keeps legacy rail source transitions subordinate to canonical attention", async () => {
    await seedList([{ ...canonical(), unread: true }])
    const rendered = renderHook(() => useServers(), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.servers[0]?.unread).toBe(false))
    await act(async () => await publish({ kind: "servers", data: serverRailResponseFixture({ servers: [{ ...canonical(), unread: true, unreadSources: [{ channelId: "c1", lastUnreadSeq: 4 }] }] }, "viewer") }))
    await waitFor(() => expect(rendered.result.current.servers[0]?.unread).toBe(false))
    await act(async () =>
      await publish({
        kind: "read-state",
        data: {
          revision: 1,
          readStates: [
            { channelId: "c1", lastReadMessageId: "m4", lastReadAt: "2026-10-01T00:00:00.000Z", lastReadSeq: 4 },
          ],
        },
      }),
    )
    expect(rendered.result.current.servers[0]?.unread).toBe(false)
  })
})

describe("useServer / projected canonical detail", () => {
  it.each(["denial", "membership"] as const)("restarts a directory read superseded by channel %s without losing the server", async change => {
    await seedList()
    let release!: () => void
    const response = new Promise<void>(resolve => { release = resolve })
    let initial = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (initial) await response
      return url.endsWith("/channels")
        ? { channels: [channelResourceFixture({ id: "all", name: "all", serverId: identity.id, categoryId: "cat_1" })] }
        : detailApi(url)
    })
    const view = renderHook(() => useServer(identity.id), { wrapper: Owner })
    await waitFor(() => expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith("/channels"))).toHaveLength(1))
    const accessEpoch = registry.runtime.ws.get().accessEpoch
    await act(async () => {
      if (change === "denial") retireCommunityChannelReading(registry, "room", { reason: "read-denied", serverId: identity.id, denialCode: "not_allowed" })
      else registry.runtime.ws.actions.beginChannelMembershipChange(identity.id, "room")
      initial = false
      release()
    })
    expect(registry.runtime.ws.get().accessEpoch).toBe(accessEpoch)
    await waitFor(() => expect({ error: view.result.current.error?.message ?? null, channels: view.result.current.server?.categories[0]?.channels.map(channel => channel.id) }).toEqual({ error: null, channels: ["all"] }))
    expect(view.result.current.isError).toBe(false)
    expect(registry.collections.channels.has("room")).toBe(false)
    expect(registry.runtime.ws.actions.isChannelAccessRevoked("room", identity.id)).toBe(change === "denial")
    expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith("/channels"))).toHaveLength(2)
  })

  it.each(["account", "owner"])("rechecks %s ownership after structural retirement rejects and before the hook restarts", async retirement => {
    await seedList()
    let release!: () => void
    const response = new Promise<void>(resolve => { release = resolve })
    apiFetchMock.mockImplementation(async (url: string) => { await response; return detailApi(url) })
    const retireOwner = registerCommunityDbRegistry(registry)
    const unsubscribe = client.getQueryCache().subscribe(event => {
      if (event.type !== "updated" || event.action.type !== "error" || event.query.queryKey !== client.getQueryCache().find({ queryKey: communityKeys.server(identity.id), exact: true })?.queryKey) return
      if (retirement === "account") registry.runtime.ws.actions.activateProfileAccount("replacement")
      else retireOwner()
    })
    try {
      const view = renderHook(() => useServer(identity.id), { wrapper: Owner })
      await waitFor(() => expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith("/channels"))).toHaveLength(1))
      await act(async () => { registry.runtime.ws.actions.revokeServerAccess("other"); release() })
      await waitFor(() => expect(retirement === "owner" ? !registry.runtime.lifecycle.get().active : registry.runtime.ws.get().profileViewerId === "replacement").toBe(true))
      await waitFor(() => expect(view.result.current.fetchStatus).toBe("idle"))
      expect(view.result.current.server).toBeNull()
      expect(client.getQueryData(communityKeys.server(identity.id))).toBeUndefined()
      expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith("/categories"))).toHaveLength(1)
    } finally {
      unsubscribe()
    }
  })

  it.each(["target", "account", "signal", "generic-abort"])("does not restart a current detail read after %s retirement", async retirement => {
    await seedList()
    let release!: () => void
    const response = new Promise<void>(resolve => { release = resolve })
    apiFetchMock.mockImplementation(async (url: string) => {
      await response
      if (retirement === "generic-abort") throw new DOMException("Transport aborted", "AbortError")
      return detailApi(url)
    })
    const view = renderHook(() => useServer(identity.id), { wrapper: Owner })
    await waitFor(() => expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith("/channels"))).toHaveLength(1))
    await act(async () => {
      if (retirement === "target") registry.runtime.ws.actions.revokeServerAccess(identity.id)
      if (retirement === "account") registry.runtime.ws.actions.activateProfileAccount("replacement")
      if (retirement === "signal") await client.cancelQueries({ queryKey: communityKeys.server(identity.id), exact: true })
      release()
    })
    await waitFor(() => expect(view.result.current.fetchStatus).toBe("idle"))
    expect(view.result.current.server).toBeNull()
    expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith("/categories"))).toHaveLength(1)
    if (retirement !== "signal") expect(view.result.current.error?.name).toBe("AbortError")
  })

  it("retains a current server deadline failure across another native consumer and recovers on explicit retry", async () => {
    await seedList()
    const key = communityKeys.server(identity.id)
    client.setQueryDefaults(key, { retry: 1, retryDelay: 0 })
    let categorySignal!: AbortSignal
    apiFetchMock.mockImplementation((url: string, options: { signal: AbortSignal }) => url.endsWith("/categories")
      ? new Promise(() => { categorySignal = options.signal }) : Promise.resolve(detailApi(url)))
    vi.useFakeTimers()
    const first = renderHook(() => useServer(identity.id), { wrapper: Owner })
    let second: ReturnType<typeof renderHook> | undefined
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(categorySignal).toBeDefined()
      const originalQuery = client.getQueryCache().find({ queryKey: key, exact: true })!
      await act(async () => { await vi.advanceTimersByTimeAsync(15_100) })
      expect(first.result.current.isError).toBe(true)
      expect(first.result.current.fetchStatus).toBe("idle")
      expect(categorySignal.aborted).toBe(true)
      expect(originalQuery.state.fetchFailureCount).toBe(1)
      second = renderHook(() => useServer(identity.id), { wrapper: Owner })
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(first.result.current.isError).toBe(true)
      expect(first.result.current.fetchStatus).toBe("idle")
      expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(originalQuery)
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).endsWith("/categories"))).toHaveLength(1)
      apiFetchMock.mockImplementation((url: string) => Promise.resolve(detailApi(url)))
      await act(async () => { await first.result.current.refetch() })
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(first.result.current.server?.id).toBe(identity.id)
      expect(first.result.current.isError).toBe(false)
      expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(originalQuery)
      expect(apiFetchMock.mock.calls.filter(([path]) => String(path).endsWith("/categories"))).toHaveLength(2)
    } finally {
      second?.unmount()
      first.unmount()
      vi.useRealTimers()
    }
  })

  it.each([403, 404])("hides retained server detail after a definitive %s", async (status) => {
    await seedDetail()
    const rendered = renderHook(() => useServer(identity.id), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.server?.id).toBe(identity.id))
    apiFetchMock.mockRejectedValue(new ApiError("denied", status))
    await act(async () => { await rendered.result.current.refetch() })
    await waitFor(() => expect(rendered.result.current.server).toBeNull())
    expect(registry.collections.servers.get(identity.id)).toBeUndefined()
  })

  it("keeps the null-server query disabled without issuing API requests", () => {
    const rendered = renderHook(() => useServer(null), { wrapper: Owner })
    expect(rendered.result.current.fetchStatus).toBe("idle")
    expect(rendered.result.current.server).toBeNull()
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("executes the enabled hook query through the projected detail adapter", async () => {
    await seedList(); apiFetchMock.mockImplementation(detailApi)
    const rendered = renderHook(() => useServer(identity.id), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.server).toMatchObject({ ...identity, categories: [{ id: "cat_1", channels: [] }] }))
    expect(client.getQueryData(communityKeys.server(identity.id))).toMatchObject({ serverId: identity.id })
  })

  it.each([["offline", new Error("offline")], ["5xx", new ApiError("unavailable", 503)]])("keeps the cached server list on a transient %s failure", async (_label, error) => {
    await seedDetail(); apiFetchMock.mockRejectedValue(error)
    await expect(fetchDetail()).rejects.toBe(error)
    expect(client.getQueryData(communityKeys.servers())).toEqual([identity.id])
    expect(registry.collections.servers.get(identity.id)).toMatchObject(identity)
    expect(client.getQueryData(communityKeys.server(identity.id))).toMatchObject({ serverId: identity.id, categoryIds: ["cat_1"] })
  })

  it.each([403, 404])("evicts live and persisted server state on definitive %s", async (status) => {
    await seedDetail([{ id: "c1", name: "General", active: false, unread: false }])
    apiFetchMock.mockRejectedValue(new ApiError("denied", status))
    await expect(fetchDetail()).rejects.toBeInstanceOf(CancelledError)
    expect(client.getQueryState(communityKeys.server(identity.id))).toBeUndefined()
    expect(client.getQueryData(communityKeys.servers())).toEqual([])
    expect(registry.collections.servers.get(identity.id)).toBeUndefined()
    expect(registry.collections.channels.get("c1")).toBeUndefined()
    expect(Array.from(registry.collections.serverMemberships.values())).toEqual([])
  })

  it("does not merge stale positives from the retired server unread endpoint", async () => {
    await seedList(); apiFetchMock.mockImplementation((url: string) => url.endsWith("/unreads") ? { channelIds: ["c1"], sources: [{ channelId: "c1", lastUnreadSeq: 3 }], stale: true } : detailApi(url))
    await expect(fetchDetail()).resolves.toMatchObject({ serverId: identity.id })
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).endsWith("/unreads"))).toBe(false)
  })

  it("projects child scope metadata and confirms every loaded channel", async () => {
    await seedList()
    apiFetchMock.mockImplementation((url: string) =>
      url.endsWith("/channels")
        ? {
            channels: [{ id: "forum_1", name: "Forum", type: "forum" as const, categoryId: "cat_1" }].map((row) =>
              channelResourceFixture({ ...row, serverId: identity.id }),
            ),
          }
        : detailApi(url),
    )
    await fetchDetail()
    expect(registry.collections.channels.get("forum_1")).toMatchObject({ serverId: identity.id, type: "forum" })
  })

  it("projects server-detail channels from canonical sources only", async () => {
    await seedDetail([{ id: "c1", name: "One", active: false, unread: false }, { id: "c2", name: "Two", active: false, unread: true }]); await attention("c1")
    const rendered = renderHook(() => useServer(identity.id), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.server?.categories[0]?.channels.map((channel) => channel.unread)).toEqual([true, false]))
    const currentWindow = client.getQueryData(communityKeys.server(identity.id))
    await act(() => client.setQueryData(communityKeys.server(identity.id), { id: identity.id, categories: [{ channels: [{ id: "raw", unread: true }] }] }))
    expect(registry.collections.channels.has("raw")).toBe(false)
    expect(registry.collections.channels.has("c1")).toBe(true)
    expect(registry.collections.channels.has("c2")).toBe(true)
    await act(() => client.setQueryData(communityKeys.server(identity.id), currentWindow))
    await waitFor(() => expect(rendered.result.current.server?.categories[0]?.channels.map(channel => channel.id)).toEqual(["c1", "c2"]))
  })

  it("does not retain rolling-deploy server-detail unread without canonical attention", async () => {
    await seedDetail([{ id: "c1", name: "One", active: false, unread: true }, { id: "forum-base", name: "Base", type: "forum", active: false, unread: true }, { id: "forum-child", name: "Child", type: "forum", active: false, unread: true }])
    const rendered = renderHook(() => useServer(identity.id), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.server?.categories[0]?.channels.map((channel) => channel.unread)).toEqual([false, false, false]))
    await act(async () => await seedDetail([{ id: "c1", name: "One", active: false, unread: false }]))
    await waitFor(() => expect(rendered.result.current.server?.categories[0]?.channels.map((channel) => channel.unread)).toEqual([false]))
  })

  it("composes a single server detail from canonical resources", async () => {
    const legacyChannel = { id: "ch_1", name: "general", type: "text", serverId: identity.id, categoryId: "cat_1", topic: "Legacy topic", parentChannelId: null,
      parentMessageId: null, creatorId: "viewer", position: 2, archived: false, createdAt: "created", lastMessageAt: null, messageCount: 3 }
    apiFetchMock.mockImplementation((url: string) => url.endsWith("/channels") ? { channels: [legacyChannel, { ...legacyChannel, id: "ch_2", name: "loose", categoryId: null, archived: true }] } : detailApi(url))
    await fetchDetail()
    const rendered = renderHook(() => useServer(identity.id), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.server).toMatchObject({ ...identity, categories: [{ id: "cat_1", channels: [{ id: "ch_1", unread: false }] }, { id: "__uncategorized__", channels: [{ id: "ch_2", unread: false }] }] }))
    expect(client.getQueryData(communityKeys.server(identity.id))).toMatchObject({ serverId: identity.id })
    expect(client.getQueryData(communityKeys.servers())).toEqual([identity.id])
    expect(registry.collections.channels.get("ch_1")).toMatchObject({ topic: "Legacy topic", createdAt: "created", messageCount: 3, archived: false })
    expect(registry.collections.channels.get("ch_2")).toMatchObject({ archived: true })
  })

  it("passes the navigation AbortSignal to every server-detail resource", async () => {
    await seedList()
    apiFetchMock.mockImplementation(() => new Promise(() => {}))
    const controller = new AbortController()
    const result = serverProjectedQueryFn(client, identity.id, controller.signal)()
    const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    const signals = apiFetchMock.mock.calls.map(([, options]) => options.signal as AbortSignal)
    for (const path of ["categories", "channels"]) expect(apiFetchMock).toHaveBeenCalledWith(`/api/community/servers/${identity.id}/${path}`, expect.objectContaining({ signal: expect.any(AbortSignal), assertActive: expect.any(Function) }))
    expect(signals.every((signal) => !signal.aborted)).toBe(true)
    controller.abort(new DOMException("Retired navigation", "AbortError"))
    await rejected
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(client.getQueryData(communityKeys.server(identity.id))).toBeUndefined()
  })

  it("resolves warm canonical detail without joining an in-flight rail replacement", async () => {
    await seedList()
    let release!: (value: ServersResponse) => void
    apiFetchMock.mockImplementation((url: string) => url === "/api/community/servers" ? new Promise((resolve) => { release = resolve }) : Promise.resolve(detailApi(url)))
    const rail = fetchList()
    await waitFor(() => expect(release).toBeTypeOf("function"))
    try {
      await expect(fetchDetail()).resolves.toMatchObject({ serverId: identity.id })
      expect(client.getQueryState(communityKeys.servers())?.fetchStatus).toBe("fetching")
      expect(registry.collections.servers.get(identity.id)).toMatchObject(identity)
    } finally { release(serverRailResponseFixture({ servers: [identity] }, "viewer")); await rail }
  })

  it("joins a native in-flight rail read for a cold canonical identity without duplicate IO", async () => {
    let release!: (value: ServersResponse) => void
    apiFetchMock.mockImplementation((url: string) => url === "/api/community/servers" ? new Promise((resolve) => { release = resolve }) : Promise.resolve(detailApi(url)))
    const rail = fetchList()
    await waitFor(() => expect(release).toBeTypeOf("function"))
    const detail = fetchDetail()
    await waitFor(() => expect(apiFetchMock.mock.calls.filter(([url]) => String(url).endsWith("/channels"))).toHaveLength(1))
    expect(client.getQueryState(communityKeys.server(identity.id))?.fetchStatus).toBe("fetching")
    release(serverRailResponseFixture({ servers: [identity] }, "viewer"))
    await expect(rail).resolves.toEqual([identity.id]); await expect(detail).resolves.toMatchObject({ serverId: identity.id })
    expect(apiFetchMock.mock.calls.filter(([url]) => url === "/api/community/servers")).toHaveLength(1)
  })

  it("reads warm server identity without issuing another list request", async () => {
    await seedList(); apiFetchMock.mockImplementation(detailApi)
    await expect(fetchDetail()).resolves.toMatchObject({ serverId: identity.id })
    expect(apiFetchMock.mock.calls.filter(([url]) => url === "/api/community/servers")).toHaveLength(0)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })

  it("does not cold-boot forum unread from the retired server unread endpoint", async () => {
    apiFetchMock.mockImplementation((url: string) => url.endsWith("/channels") ? { channels: [channelResourceFixture({ id: "forum_1", name: "Forum", type: "forum", serverId: identity.id, categoryId: "cat_1" })] } : detailApi(url))
    const rendered = renderHook(() => useServer(identity.id), { wrapper: Owner })
    await waitFor(() => expect(rendered.result.current.server?.categories[0]?.channels[0]?.unread).toBe(false))
    expect(rendered.result.current.server?.forumUnreadState).toBeUndefined()
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).endsWith("/unreads"))).toBe(false)
  })

  it("nests the server(id) key under servers() so prefix invalidation cascades", async () => {
    apiFetchMock.mockImplementation(detailApi)
    await fetchDetail()
    await client.invalidateQueries({ queryKey: communityKeys.servers() })
    expect(client.getQueryState(communityKeys.server(identity.id))?.isInvalidated).toBe(true)
    apiFetchMock.mockClear(); await fetchDetail()
    expect(apiFetchMock.mock.calls.filter(([url]) => url === "/api/community/servers")).toHaveLength(0)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(client.getQueryState(communityKeys.server(identity.id))?.isInvalidated).toBe(false)
  })

  it("does not issue a raw server unread read", async () => {
    apiFetchMock.mockImplementation(detailApi)
    await expect(fetchDetail()).resolves.toMatchObject({ serverId: identity.id })
    expect(apiFetchMock.mock.calls.some(([url]) => String(url).endsWith("/unreads"))).toBe(false)
  })
})


function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe("qualified viewer server role", () => {
  it.each([false, true])("admits an authoritative owner role with newer forum-presence confirmation=%s", async confirmed => {
    const entry = forumConversationEntryFixture("forum", identity.id)
    await publishAccountAttentionSnapshot(client, {
      snapshot: { resources: fullResourceBundleFixture("viewer", [serverResourceFixture(identity)], [entry.channel]), scopes: [], items: [], limit: 100, truncated: false, included: {
        servers: [{ id: identity.id, name: identity.name, discriminator: identity.discriminator }],
        channels: [AttentionIncludedChannelSchema.strip().parse(entry.channel)], dms: [], profiles: [], messages: [],
      } },
      proof: { token: captureCommunityLiveSnapshotToken(client), signal: undefined },
    })
    const held = deferred<ServersResponse>()
    apiFetchMock.mockReturnValue(held.promise)
    const view = renderHook(() => useViewerServerRole(identity.id, "viewer"), { wrapper: Owner })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/api/community/servers", expect.anything()))
    expect(view.result.current).toBeUndefined()
    if (confirmed) await act(async () => { await seedConversationEntry(client, entry) })
    await act(async () => { held.resolve(serverRailResponseFixture({ servers: [{ ...identity, role: "owner", memberId: "own-member" }] }, "viewer")) })
    await waitFor(() => expect(view.result.current).toBe("owner"))
    view.unmount()
  })

  it("keeps a newer role demotion while admitting an older owner response", async () => {
    await seedList([{ ...canonical(), isOwner: true, role: "owner", memberId: "own-member" }])
    const held = deferred<ServersResponse>()
    apiFetchMock.mockReturnValue(held.promise)
    let request!: ReturnType<typeof fetchList>
    await act(async () => { request = fetchList() })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/api/community/servers", expect.anything()))
    await act(() => projectCommunityWsEventToDb(client, {
      type: "community:member.update", serverId: identity.id, memberId: "own-member", userId: "viewer", changes: { role: "member" },
    }))
    await act(async () => {
      held.resolve(serverRailResponseFixture({ servers: [{ ...identity, role: "owner", memberId: "own-member" }] }, "viewer"))
      await request
    })
    const view = renderHook(() => useViewerServerRole(identity.id, "viewer"), { wrapper: Owner })
    await waitFor(() => expect(view.result.current).toBe("member"))
    view.unmount()
  })

  it("keeps confirmed membership when an older server list omits it", async () => {
    const entry = forumConversationEntryFixture("forum", identity.id)
    await publishAccountAttentionSnapshot(client, {
      snapshot: { resources: fullResourceBundleFixture("viewer", [serverResourceFixture(identity)], [entry.channel]), scopes: [], items: [], limit: 100, truncated: false, included: {
        servers: [{ id: identity.id, name: identity.name, discriminator: identity.discriminator }],
        channels: [AttentionIncludedChannelSchema.strip().parse(entry.channel)], dms: [], profiles: [], messages: [],
      } },
      proof: { token: captureCommunityLiveSnapshotToken(client), signal: undefined },
    })
    const held = deferred<ServersResponse>()
    apiFetchMock.mockReturnValue(held.promise)
    const request = fetchList()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/api/community/servers", expect.anything()))
    await act(async () => { await seedConversationEntry(client, entry) })
    await act(async () => { held.resolve(serverRailResponseFixture({ servers: [] }, "viewer")); await request })
    expect(registry.collections.servers.get(identity.id)).toBeDefined()
    expect(registry.collections.serverMemberships.get("srv_1:viewer")).toMatchObject({ userId: "viewer", viewer: true })
  })

  it("uses the live own membership before roster pagination and follows member-id-only demotion", async () => {
    apiFetchMock.mockResolvedValue(serverRailResponseFixture({ servers: [{ ...identity, role: "admin", memberId: "own-member" }] }, "viewer"))
    await fetchList()
    const view = renderHook(() => useViewerServerRole(identity.id, "viewer"), { wrapper: Owner })
    await waitFor(() => expect(view.result.current).toBe("admin"))
    expect(apiFetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/community/servers"])
    await act(async () => await publishCommunityChannelDirectory(client, { resources: resourceBundleFixture({ viewerId: "viewer", servers: [serverResourceFixture(identity)], serverMemberships: [{ serverId: identity.id, userId: "viewer", memberId: "own-member", role: "admin" }] }), directory: [{ id: identity.id, name: identity.name, discriminator: identity.discriminator, channels: [] }], proof: { token: captureCommunityLiveSnapshotToken(client), signal: undefined } }))
    expect(registry.collections.serverMemberships.get("srv_1:viewer")).toMatchObject({ role: "admin", memberId: "own-member" })
    await act(() => projectCommunityWsEventToDb(client, { type: "community:member.update", serverId: identity.id, memberId: "own-member", changes: { role: "member" } }))
    await waitFor(() => expect(view.result.current).toBe("member"))
    view.unmount()
  })

  it("retains a current own role when access to an unrelated channel is revoked", async () => {
    apiFetchMock.mockResolvedValue(serverRailResponseFixture({ servers: [{ ...identity, role: "admin", memberId: "own-member" }] }, "viewer"))
    await fetchList()
    const view = renderHook(() => useViewerServerRole(identity.id, "viewer"), { wrapper: Owner })
    await waitFor(() => expect(view.result.current).toBe("admin"))
    await act(() => registry.runtime.ws.actions.revokeChannelAccess("other-server", "other-channel"))
    expect(view.result.current).toBe("admin")
    view.unmount()
  })

  it("does not authorize a restored role, a revoked server or another viewer", async () => {
    await seedList()
    const restoredMembership = registry.collections.serverMemberships.get("srv_1:viewer")!
    await registry.collections.serverMemberships.utils.writeUpsert([{ id: restoredMembership.id, serverId: restoredMembership.serverId,
      userId: restoredMembership.userId, memberId: restoredMembership.memberId, role: "admin", viewer: true }])
    const held = deferred<ServersResponse>()
    apiFetchMock.mockReturnValue(held.promise)
    const view = renderHook(({ viewerId }) => useViewerServerRole(identity.id, viewerId), { wrapper: Owner, initialProps: { viewerId: "viewer" } })
    expect(view.result.current).toBeUndefined()
    await act(async () => { const request = fetchList(); held.resolve(serverRailResponseFixture({ servers: [{ ...identity, role: "admin", memberId: "own-member" }] }, "viewer")); await request })
    await waitFor(() => expect(view.result.current).toBe("admin"))
    view.rerender({ viewerId: "other-account" })
    expect(view.result.current).toBeUndefined()
    view.rerender({ viewerId: "viewer" })
    await act(() => registry.runtime.ws.actions.revokeServerAccess(identity.id))
    expect(view.result.current).toBeUndefined()
    view.unmount()
  })
})
