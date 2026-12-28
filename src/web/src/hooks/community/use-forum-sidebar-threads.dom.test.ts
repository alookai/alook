import { BUSINESS_SCHEMA_VERSION, CommunityForumSidebarChannelSummarySchema } from "@alook/shared"
import {
  channelResourceFixture,
  fullResourceBundleFixture,
  messageResourceFixture,
  messageSeedFixture,
  serverDirectoryFixture,
  serverRailResponseFixture,
  serverResourceFixture,
} from "@/test/community-resource-fixtures"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { conversationEntryFromChannel } from "@/test/conversation-entry-fixtures"
import { conversationEntryOptions } from "@/lib/community/navigation/conversation-entry"
import "fake-indexeddb/auto"
import { createElement, useLayoutEffect, type PropsWithChildren } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { dehydrate, hydrate, CancelledError, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import {
  createCommunityDbRegistry,
  getCommunityDbRegistry,
  registerCommunityDbRegistry,
} from "@/lib/community-db/collections"
import { CommunityDbProvider, useServerSidebarProjection, useServerTreeProjection } from "@/lib/community-db/projections"
import { ChannelSidebarRevealBoundary } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { tid } from "@/lib/community/testids"
import {
  patchCanonicalCommunityChannel,
  patchCanonicalCommunityMessage,
  captureCommunityLiveSnapshotToken,
  ingestAttentionSnapshot,
  ingestMessages,
  ingestServerDetail,
  ingestServers,
  getCanonicalCommunityChannels,
  getCanonicalCommunityChannelMemberships,
  getCanonicalCommunityMessages,
  projectCommunityWsEventToDb,
  publishCommunityLiveSnapshot,
  purgeCommunityChannel,
  publishCommunityForumSidebar,
  publishCommunityCreatedChannel,
  publishCommunityChannelMetadata,
  removeCanonicalCommunityChannelMembership,
  setCanonicalCommunityChannelMembership,
} from "@/lib/community-db/sync"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { useChannelMetadata } from "./use-channel-metadata"
import { buildChannelRouteModel } from "./use-channel-route-model"
import { resolveChannelDisplayName } from "@/lib/community/channels/channel-display-name"
import { projectForumSidebar } from "@/lib/community/channels/forum-sidebar"
import { useForumOpenerHint } from "./use-forum-opener-hint"
import { isChannelMetadataTokenCurrent } from "@/lib/community/channels/channel-metadata"
import { communityKeys } from "@/lib/query-keys"
import {
  getForumSidebarBase,
  grantForumSidebarChild,
  invalidateForumSidebarBaseExact,
  normalizeForumSidebarEnvelope,
  patchForumSidebarActivityExact,
  patchForumSidebarTitleExact,
  reconcileForumSidebarNotifyMemberships,
  reconcileForumSidebarArchiveTag,
  removeForumSidebarProjectionExact,
  resolveForumSidebarRouteCandidate,
  useForumSidebarThreads,
  type SidebarThreadEnvelope,
} from "./use-forum-sidebar-threads"
import { readCommunityRestoredCollections,
  clearPersistedCache,
  createIdbPersister,
  PERSIST_BUSTER,
  MAX_PERSISTED_MESSAGES_PER_SCOPE,
  shouldDehydrateCommunityQuery,
} from "@/lib/query-persister"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

const cleanups: Array<() => void | Promise<void>> = []

beforeEach(() => {
  apiFetchMock.mockReset()

})

beforeEach(() => async () => {
  vi.useRealTimers()
  await act(async () => { await Promise.all(cleanups.splice(0).map((dispose) => dispose())) })
})

const EXPIRY_MS = 72 * 60 * 60 * 1000

function useFakeClock(isoTime?: string) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
  if (isoTime) vi.setSystemTime(new Date(isoTime))
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return {
    promise,
    resolve,
    reject,
    resolveAct: (value: T) => act(async () => { resolve(value) }),
  }
}

const advanceClock = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const idsOf = (rows?: ReadonlyArray<{ id: string }>) => rows?.map((row) => row.id)
const hasChannel = (queryClient: QueryClient, id: string) =>
  getCanonicalCommunityChannels(queryClient).some((row) => row.id === id)
const sidebarData = <T = unknown>(queryClient: QueryClient, serverId = "server-1") =>
  queryClient.getQueryData<T>(communityKeys.forumSidebarThreads(serverId))
const sidebarState = (queryClient: QueryClient, serverId = "server-1") =>
  queryClient.getQueryState(communityKeys.forumSidebarThreads(serverId))
const fetchCallUrl = (index: number) => new URL(String(apiFetchMock.mock.calls[index]![0]), "http://localhost")

const mockStalledFetch = () => {
  apiFetchMock.mockReturnValue(new Promise(() => {}))
}

function mockDeferredFetch(once = false) {
  const deferred = createDeferred<SidebarThreadEnvelope>()
  if (once) apiFetchMock.mockReturnValueOnce(deferred.promise)
  else apiFetchMock.mockReturnValue(deferred.promise)
  return deferred
}

function makeWrapper(queryClient: QueryClient, registry: ReturnType<typeof createCommunityDbRegistry>) {
  return function SidebarTestWrapper({ children }: PropsWithChildren) {
    return createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(CommunityDbProvider, { registry }, children),
    )
  }
}

function makeServerDirectory(overrides: Partial<Parameters<typeof serverDirectoryFixture>[0]> = {}) {
  return serverDirectoryFixture({
    id: "server-1",
    name: "Server",
    discriminator: "0001",
    description: "",
    icon: null,
    ownerId: "viewer",
    categories: [{
      id: "cat-1",
      name: "Forums",
      channels: [{ id: "forum-1", name: "forum", active: false, unread: false, type: "forum" }],
    }],
    ...overrides,
  })
}

function buildSidebarEnvelope(opts: {
  serverId?: string
  parents: Array<Parameters<typeof channelResourceFixture>[0]>
  threads: Array<Parameters<typeof channelResourceFixture>[0] & { unread?: boolean }>
  openers: Array<Parameters<typeof messageResourceFixture>[0]>
  activityAt?: string
}): SidebarThreadEnvelope {
  const serverId = opts.serverId ?? "server-1"
  const activityAt = opts.activityAt ?? new Date(Date.now() - 60_000).toISOString()
  const expiresAt = new Date(Date.parse(activityAt) + EXPIRY_MS).toISOString()
  const server = serverResourceFixture({ id: serverId, ownerId: "viewer" })
  const parents = opts.parents.map((p) => channelResourceFixture({ serverId, ...p }))
  const threads = opts.threads.map(({ unread: _unread, ...t }) =>
    channelResourceFixture({
      serverId, type: "thread", creatorId: "viewer", archived: false, lastMessageAt: activityAt, ...t,
    }),
  )
  const openers = opts.openers.map((o) => messageResourceFixture(o))
  const summaries = threads.map((thread, idx) =>
    CommunityForumSidebarChannelSummarySchema.parse({
      id: thread.id,
      name: thread.name,
      serverId,
      parentChannelId: thread.parentChannelId,
      parentMessageId: thread.parentMessageId,
      activityAt,
      expiresAt,
      unread: opts.threads[idx]?.unread ?? false,
    }),
  )
  return {
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    serverId,
    channels: summaries,
    canonicalChannels: summaries,
    retainedChannel: null,
    retainedDisposition: null,
    serverNow: new Date().toISOString(),
    resources: fullResourceBundleFixture("viewer", [server], [...parents, ...threads], openers),
  }
}

function envelope(): SidebarThreadEnvelope {
  return buildSidebarEnvelope({
    parents: [{ id: "forum-1", type: "forum" }],
    threads: [{
      id: "post-1",
      name: "fallback",
      parentChannelId: "forum-1",
      parentMessageId: "opener-1",
      unread: true,
    }],
    openers: [{ id: "opener-1", content: "Canonical title", channelId: "forum-1" }],
  })
}

function envelopeFor(ids: string[]): SidebarThreadEnvelope {
  return buildSidebarEnvelope({
    parents: ids.length > 0 ? [{ id: "forum-1", type: "forum" }] : [],
    threads: ids.map((id) => ({
      id,
      name: `fallback-${id}`,
      parentChannelId: "forum-1",
      parentMessageId: `opener-${id}`,
    })),
    openers: ids.map((id) => ({ id: `opener-${id}`, content: `title-${id}`, channelId: "forum-1", type: "chat" })),
  })
}

function retainedEnvelope(id: string, baseIds: string[] = []): SidebarThreadEnvelope {
  const base = envelopeFor(baseIds)
  const extra = envelopeFor([id])
  const channels = baseIds.length === 0
    ? extra.resources.channels
    : [
        ...base.resources.channels,
        ...extra.resources.channels.filter((row) => !base.resources.channels.some((known) => known.id === row.id)),
      ]
  const messages = baseIds.length === 0
    ? extra.resources.messages
    : [...base.resources.messages, ...extra.resources.messages]
  return {
    ...base,
    canonicalChannels: base.channels,
    retainedChannel: extra.channels[0]!,
    retainedDisposition: "eligible",
    resources: fullResourceBundleFixture("viewer", base.resources.servers, channels, messages),
  }
}

function negativeRetainedEnvelope(
  disposition: "opener-archived" | "genuine-negative",
  opts: { baseIds?: string[]; resources?: SidebarThreadEnvelope["resources"] } = {},
): SidebarThreadEnvelope {
  const base = envelopeFor(opts.baseIds ?? [])
  return {
    ...base,
    canonicalChannels: base.channels,
    retainedChannel: null,
    retainedDisposition: disposition,
    ...(opts.resources ? { resources: opts.resources } : {}),
  }
}

const getMembership = (
  registry: ReturnType<typeof createCommunityDbRegistry>,
  channelId: string,
  relation: "access" | "notify",
  userId = "viewer",
) => registry.collections.channelMemberships.get(`${channelId}:${userId}:${relation}`)

async function emitChildUpdate(
  queryClient: QueryClient,
  changes: Record<string, unknown>,
  channelId = "post-1",
  parentChannelId = "forum-1",
) {
  await act(() => {
    projectCommunityWsEventToDb(queryClient, {
      type: "community:channel.child_update",
      channelId,
      parentChannelId,
      changes,
    })
  })
}

const renderSidebar = (wrapper: ReturnType<typeof makeWrapper>, retainId: string | null = null) =>
  renderHook(() => useForumSidebarThreads("server-1", retainId), { wrapper })

const renderProjection = (wrapper: ReturnType<typeof makeWrapper>, retainId: string | null = null) =>
  renderHook(
    () => useServerSidebarProjection("server-1", retainId, Date.now(), undefined, false).projection,
    { wrapper },
  )

function renderSidebarFrames<T>(
  wrapper: ReturnType<typeof makeWrapper>,
  select: (sidebar: ReturnType<typeof useForumSidebarThreads>) => T,
) {
  const frames: T[] = []
  const view = renderHook(() => {
    const sidebar = useForumSidebarThreads("server-1", null)
    frames.push(select(sidebar))
    return sidebar
  }, { wrapper })
  return { frames, view }
}

function expectSidebarPending(view: ReturnType<typeof render>, hiddenThreadIds: string[] = []) {
  expect(view.getByTestId(tid.channelSidebarPending("server-1"))).toBeVisible()
  expect(view.queryByTestId(tid.channelRow("forum-1"))).toBeNull()
  for (const id of hiddenThreadIds) expect(view.queryByTestId(tid.forumSidebarThread(id))).toBeNull()
}

async function expectSidebarRevealed(view: ReturnType<typeof render>, threadIds: string[]) {
  await waitFor(() => expect(view.queryByTestId(tid.channelSidebarPending("server-1"))).toBeNull())
  expect(view.getByTestId(tid.channelRow("forum-1"))).toBeVisible()
  for (const id of threadIds) expect(view.getByTestId(tid.forumSidebarThread(id))).toBeVisible()
}

async function setupBare(options?: Parameters<typeof createCommunityDbRegistry>[2], preload = true) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(queryClient, "viewer", options)
  if (preload) await registry.preload()
  const unregister = registerCommunityDbRegistry(registry)
  cleanups.push(unregister, registry.cleanup.bind(registry))
  return { queryClient, registry, wrapper: makeWrapper(queryClient, registry) }
}

async function setup() {
  const ctx = await setupBare()
  ingestServers(
    ctx.registry,
    serverRailResponseFixture({
      servers: [{
        id: "server-1", name: "Server", initial: "S", active: false, unread: false, mentions: 0, ownerId: "viewer",
      }],
    }, ctx.registry.accountId),
  )
  ingestServerDetail(ctx.registry, makeServerDirectory())
  return ctx
}

async function publish(queryClient: QueryClient, data = envelope(), completeWindow = false, serverId = "server-1") {
  const normalized = normalizeForumSidebarEnvelope(data, null)
  await publishCommunityForumSidebar(queryClient, {
    serverId,
    resources: data.resources,
    channels: data.resources.channels.filter(row => row.type === "thread").map(row => ({ ...row, activityAt: data.channels.find(summary => summary.id === row.id)?.activityAt ?? data.serverNow, unread: data.channels.find(summary => summary.id === row.id)?.unread ?? false, participating: true })),
    openers: data.resources.messages,
    proof: {
      token: captureCommunityLiveSnapshotToken(queryClient),
      signal: undefined,
    },
  })
  if (completeWindow) queryClient.setQueryData(communityKeys.forumSidebarThreads(serverId), {
    ...normalized.base, threads: [], window: {
      version: BUSINESS_SCHEMA_VERSION, accountId: "viewer", serverId,
      parents: getCanonicalCommunityChannels(queryClient).filter(row => row.serverId === serverId && row.type === "forum").map(row => row.id),
      base: normalized.base.threads.map(({ id, parentChannelId, parentMessageId }) => ({ id, parentChannelId, parentMessageId })), retained: null,
    },
  })
  return normalized
}

async function publishResourceSet(queryClient: QueryClient, resources: SidebarThreadEnvelope["resources"]) {
  await publishCommunityForumSidebar(queryClient, { serverId: resources.servers[0]!.id, resources,
    channels: [], openers: resources.messages, proof: { token: captureCommunityLiveSnapshotToken(queryClient) } })
}

function setActivity(data: SidebarThreadEnvelope, index: number, activityAt: string) {
  const summary = data.channels[index]!
  summary.activityAt = activityAt
  if (Number.isFinite(Date.parse(activityAt))) summary.expiresAt = new Date(Date.parse(activityAt) + 72 * 3600_000).toISOString()
  data.resources.channels.find(row => row.id === summary.id)!.lastMessageAt = activityAt
}

async function restorePersistedSidebar(queryClient: QueryClient) {
  await clearPersistedCache("viewer")
  const persister = createIdbPersister("viewer")
  await persister.persistClient({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(queryClient, { shouldDehydrateQuery: shouldDehydrateCommunityQuery }) })
  const restored = await persister.restoreClient()
  expect(restored).toBeDefined()
  const restoredClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  hydrate(restoredClient, restored!.clientState)
  const registry = createCommunityDbRegistry(restoredClient, "viewer")
  registry.captureRestoredCollections(readCommunityRestoredCollections(restored, "viewer"))
  await registry.preload()
  const unregister = registerCommunityDbRegistry(registry)
  cleanups.push(unregister, registry.cleanup.bind(registry), () => clearPersistedCache("viewer"))
  return { queryClient: restoredClient, registry, wrapper: makeWrapper(restoredClient, registry) }
}

function ProjectedSidebar() {
  const primary = useServerTreeProjection("server-1")
  const forum = useForumSidebarThreads("server-1", null)
  const grouped: Record<string, typeof forum.threads> = {}
  for (const thread of forum.threads) (grouped[thread.parentChannelId] ??= []).push(thread)
  if (forum.sidebar.status === "error") return createElement("div", { role: "alert" }, "Forum unavailable",
    createElement("button", { onClick: () => { void forum.refetch() } }, "Retry"))
  return createElement(ChannelSidebarRevealBoundary, {
    categories: primary?.categories ?? [], primaryReady: !!primary, forumProjectionMissing: !forum.projectionReady,
    scopeKey: "server:server-1", targetServerId: "server-1", serverId: "server-1", serverName: primary?.name ?? "",
    activeChannel: "forum-1", setActiveChannel: () => {}, isAdmin: false, noHeader: true, forumThreadsByParent: grouped,
  })
}

describe("forum sidebar canonical projection", () => {
  it("renders a new zero-reply thread above five older replies without replacing its null activity", async () => {
    useFakeClock("2026-10-28T00:00:00.000Z")
    const { queryClient, registry, wrapper } = await setup()
    const previous = envelopeFor(["older-1", "older-2", "older-3", "older-4", "older-5"])
    previous.channels.forEach((_, index) => setActivity(previous, index, new Date(Date.now() - (index + 2) * 60_000).toISOString()))
    await publishResourceSet(queryClient, previous.resources)
    const response = envelopeFor(["new", "older-1", "older-2", "older-3", "older-4"])
    response.channels.forEach((_, index) => setActivity(response, index, new Date(Date.now() - (index + 1) * 60_000).toISOString()))
    const zeroReply = response.resources.channels.find(row => row.id === "new")!
    zeroReply.createdAt = response.channels[0]!.activityAt
    zeroReply.lastMessageAt = null
    zeroReply.messageCount = 0
    apiFetchMock.mockResolvedValue(response)
    const view = render(createElement(ProjectedSidebar), { wrapper })
    await advanceClock(1)
    const rows = () => Array.from(view.container.querySelectorAll(`[data-testid^="${tid.forumSidebarThread("")}"]`)).map(row => row.getAttribute("data-testid"))
    expect(rows()).toEqual(["new", "older-1", "older-2", "older-3", "older-4"].map(tid.forumSidebarThread))
    expect(registry.collections.channels.get("new")?.lastMessageAt).toBeNull()
    const project = (retainId: string | null, now: number) => projectForumSidebar(
      getCanonicalCommunityChannels(queryClient), getCanonicalCommunityChannelMemberships(queryClient),
      getCanonicalCommunityMessages(queryClient), "viewer", "server-1", retainId, now,
    ).threads
    const expiry = Date.parse(zeroReply.createdAt) + EXPIRY_MS
    expect(project(null, expiry - 1)[0]).toMatchObject({ id: "new", activityAt: zeroReply.createdAt, expiresAt: new Date(expiry).toISOString() })
    expect(project(null, expiry).some(row => row.id === "new")).toBe(false)
    expect(idsOf(project("new", expiry))).toEqual(["new"])
    mockStalledFetch()
    await advanceClock(expiry - Date.now() + 50)
    expect(rows()).toEqual([])
    expect(registry.collections.channels.get("new")?.lastMessageAt).toBeNull()
    view.unmount()
    queryClient.clear()
  })

  it("uses creation activity to reconcile a zero-reply miss above a fresh bounded cutoff", async () => {
    const { queryClient, registry } = await setup()
    const stale = envelopeFor(["new-miss", "old-miss"])
    for (const [index, age] of [30_000, 180_000].entries()) {
      setActivity(stale, index, new Date(Date.now() - age).toISOString())
      const row = stale.resources.channels.find(row => row.id === stale.channels[index]!.id)!
      row.createdAt = stale.channels[index]!.activityAt
      row.lastMessageAt = null
    }
    await publishResourceSet(queryClient, stale.resources)
    const fresh = envelopeFor(["a", "b", "c", "d", "e"])
    fresh.channels.forEach((_, index) => setActivity(fresh, index, new Date(Date.now() - 120_000).toISOString()))
    apiFetchMock.mockResolvedValue(fresh)
    const result = await reconcileForumSidebarNotifyMemberships(queryClient, "server-1")
    expect(result.removedIds).toEqual(["new-miss"])
    expect(getMembership(registry, "new-miss", "notify")).toBeUndefined()
    expect(getMembership(registry, "old-miss", "notify")).toBeDefined()
    expect(getMembership(registry, "new-miss", "access")).toBeDefined()
    expect(registry.collections.channels.get("new-miss")?.lastMessageAt).toBeNull()
  })

  it("admits repeated full current Sidebar resource bundles from live collection rows", async () => {
    const { queryClient, registry } = await setup()
    await publish(queryClient, envelopeFor(["post-1", "post-2"]), true)
    await publish(queryClient, envelopeFor(["post-1", "post-2"]), true)
    expect(registry.collections.channels.get("post-1")?.type).toBe("thread")
    expect(registry.collections.serverMemberships.get("server-1:viewer")?.memberId).toBe("member-server-1")
  })
  it("keeps visible posts through unrelated metadata admission and a same-window post switch", async () => {
    const { queryClient, wrapper } = await setup()
    await publish(queryClient, envelopeFor(["post-1", "post-2"]), true)
    mockStalledFetch()
    const frames: string[][] = []
    const view = renderHook(({ retainId }: { retainId: string }) => {
      const sidebar = useForumSidebarThreads("server-1", retainId)
      useLayoutEffect(() => { frames.push(sidebar.threads.map(({ id }) => id).sort()) })
      return sidebar
    }, { wrapper, initialProps: { retainId: "post-1" } })
    await waitFor(() => expect(view.result.current.threads).toHaveLength(2))
    frames.length = 0
    await act(async () => {
      await publishCommunityChannelMetadata(queryClient, {
        metadata: {
          ...envelopeFor(["unlisted"]).resources.channels.find(row => row.id === "unlisted")!,
          parentChannelId: "forum-1",
          parentMessageId: "unlisted-opener",
        },
        proof: { token: captureCommunityLiveSnapshotToken(queryClient), signal: undefined },
      })
    })
    view.rerender({ retainId: "post-2" })
    await waitFor(() => expect(view.result.current.threads.map(({ id }) => id).sort()).toEqual(["post-1", "post-2"]))
    expect(frames.length).toBeGreaterThan(0)
    expect(frames.every(ids => ids.join(",") === "post-1,post-2")).toBe(true)
    expect(view.result.current.threads.some(({ id }) => id === "unlisted")).toBe(false)
  })

  it.each(["metadata-first", "archive-first"] as const)("keeps a direct archived opener excluded after notify refresh with %s completion", async (order) => {
    const { queryClient, registry, wrapper } = await setup()
    const metadataReq = createDeferred<unknown>()
    const sidebarReq = createDeferred<SidebarThreadEnvelope>()
    apiFetchMock.mockImplementation((url: string) =>
      url.startsWith("/api/community/channels/") ? metadataReq.promise : sidebarReq.promise,
    )
    const rendered = renderHook(() => ({
      metadata: useChannelMetadata("server-1", "post-1"),
      sidebar: useForumSidebarThreads("server-1", "post-1"),
    }), { wrapper })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    const activityAt = new Date(Date.now() - 60_000).toISOString()
    const metadata = {
      id: "post-1",
      serverId: "server-1",
      name: "Readable archived post",
      type: "thread" as const,
      parentChannelId: "forum-1",
      parentMessageId: "opener-1",
      creatorId: "viewer",
      archived: false,
      lastMessageAt: activityAt,
      createdAt: activityAt,
    }
    const negative = negativeRetainedEnvelope("opener-archived", {
      baseIds: ["post-2", "post-3", "post-4", "post-5", "post-6"],
    })
    if (order === "metadata-first") {
      await metadataReq.resolveAct(conversationEntryFromChannel(metadata))
      await waitFor(() => expect(rendered.result.current.metadata.isVerified).toBe(true))
      await sidebarReq.resolveAct(negative)
    } else {
      await sidebarReq.resolveAct(negative)
      await waitFor(() => expect(rendered.result.current.sidebar.isSuccess).toBe(true))
      expect(registry.collections.channels.get("post-1")).toBeUndefined()
      expect(getMembership(registry, "post-1", "access")).toBeUndefined()
      await metadataReq.resolveAct(conversationEntryFromChannel(metadata))
    }
    await waitFor(() => expect(rendered.result.current.metadata.isVerified).toBe(true))
    await waitFor(() => expect(rendered.result.current.sidebar.isSuccess).toBe(true))
    await act(async () => {
      await publishCommunityLiveSnapshot(queryClient, {
        snapshot: {
          kind: "server-detail",
          data: makeServerDirectory({
            forumUnreadState: { "forum-1": { baseUnread: false, childIds: ["post-1"] } },
          }),
        },
        proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(queryClient), signal: undefined },
      })
    })
    const expected = ["post-6", "post-5", "post-4", "post-3", "post-2"]
    await waitFor(() => expect(idsOf(rendered.result.current.sidebar.threads)).toEqual(expected))
    expect(idsOf(getForumSidebarBase(queryClient, "server-1").threads)).toEqual(expected)
    expect(registry.collections.channels.get("post-1")).toMatchObject({
      name: "Readable archived post", archived: false, pending: false, tags: ["archived"],
      parentChannelId: "forum-1", parentMessageId: "opener-1",
    })
    expect(getMembership(registry, "post-1", "notify")).toBeUndefined()
    expect(registry.runtime.ws.actions.isChannelAccessRevoked("post-1", "server-1")).toBe(false)
    expect(rendered.result.current.metadata.isVerified).toBe(true)
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    rendered.unmount()
  })

  it("clears only the reserved opener archive tag on a current eligible response", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient)
    await emitChildUpdate(queryClient, { tags: ["bug", "archived"] })
    expect(getForumSidebarBase(queryClient, "server-1").threads).toEqual([])
    const eligible = envelope()
    eligible.retainedChannel = eligible.channels[0]
    eligible.retainedDisposition = "eligible"
    apiFetchMock.mockResolvedValue(eligible)
    const rendered = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(idsOf(rendered.result.current.threads)).toEqual(["post-1"]))
    expect(registry.collections.channels.get("post-1")).toMatchObject({ tags: ["bug"], archived: false })
    expect(idsOf(getForumSidebarBase(queryClient, "server-1").threads)).toEqual(["post-1"])
    rendered.unmount()
  })

  it.each(["pending", "failed"].flatMap(refresh => [false, true].map(existing => [refresh, existing] as const)))("keeps late metadata unarchived after WS unarchive with %s Sidebar refresh and existing=%s", async (refresh, existing) => {
    const { queryClient, registry, wrapper } = await setup()
    if (existing) await publish(queryClient)
    apiFetchMock.mockResolvedValueOnce(negativeRetainedEnvelope("opener-archived"))
    const sidebar = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(sidebar.result.current.isSuccess).toBe(true))
    expect(sidebarData(queryClient)).toMatchObject({
      window: { retained: { id: "post-1", disposition: "opener-archived" } },
    })
    const metadataReq = createDeferred<ReturnType<typeof conversationEntryFromChannel>>()
    let metadataRequested = false
    apiFetchMock.mockImplementation((path: string) => {
      if (path.includes("/messages?entry=1&window=tail")) {
        metadataRequested = true
        return metadataReq.promise
      }
      return refresh === "failed" ? Promise.reject(new Error("Sidebar unavailable")) : new Promise(() => {})
    })
    const { dispatchCommunityWsEvent } = await import("@/lib/community/ws/registry")
    await act(async () => {
      dispatchCommunityWsEvent(
        {
          type: "community:channel.child_update",
          channelId: "post-1",
          parentChannelId: "forum-1",
          changes: { tags: ["bug"] },
        },
        {
          contract: BUSINESS_SCHEMA_VERSION,
          deliveryMode: "single",
          queryClient,
          communityStore: registry.runtime.ui,
          wsStore: registry.runtime.ws,
          sub: { channelId: "post-1" },
          viewerUserIdRef: { current: "viewer" },
          matchesFocus: (event) => event.channelId === "post-1",
        },
      )
      expect(sidebarState(queryClient)?.isInvalidated).toBe(true)
    })
    await waitFor(() => expect(sidebarState(queryClient)?.isInvalidated).toBe(true))
    if (refresh === "failed") await waitFor(() => expect(sidebar.result.current.isError).toBe(true))
    const metadata = renderHook(() => useChannelMetadata("server-1", "post-1"), { wrapper })
    await waitFor(() => expect(metadataRequested).toBe(true))
    await metadataReq.resolveAct(conversationEntryFromChannel(channelResourceFixture({
      id: "post-1", serverId: "server-1", type: "thread",
      parentChannelId: "forum-1", parentMessageId: "opener-1", name: "After unarchive read",
    })))
    await waitFor(() => expect(registry.collections.channels.get("post-1")?.name).toBe("After unarchive read"))
    expect(registry.collections.channels.get("post-1")?.tags).not.toContain("archived")
    expect(metadata.result.current.canRead).toBe(true)
    if (existing) expect(getMembership(registry, "post-1", "notify")).toBeDefined()
    else expect(getMembership(registry, "post-1", "notify")).toBeUndefined()
    expect(sidebarData(queryClient)).toMatchObject({
      window: { retained: { disposition: "opener-archived" } },
    })
    metadata.unmount()
    sidebar.unmount()
  })

  it("preserves a newer WS opener archive against an older positive response and permits current unarchive", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient)
    const eligible = envelope()
    eligible.retainedChannel = eligible.channels[0]
    eligible.retainedDisposition = "eligible"
    const staleReq = mockDeferredFetch(true)
    apiFetchMock.mockResolvedValue(eligible)
    const rendered = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    await emitChildUpdate(queryClient, { tags: ["bug", "archived"] })
    await staleReq.resolveAct(eligible)
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true))
    await waitFor(() => expect(rendered.result.current.threads).toEqual([]))
    expect(registry.collections.channels.get("post-1")?.tags).toEqual(["bug", "archived"])
    expect(getForumSidebarBase(queryClient, "server-1").threads).toEqual([])
    await emitChildUpdate(queryClient, { tags: ["bug"] })
    await act(async () => { await reconcileForumSidebarArchiveTag(queryClient, "server-1", "post-1", false) })
    await waitFor(() => expect(idsOf(rendered.result.current.threads)).toEqual(["post-1"]))
    expect(registry.collections.channels.get("post-1")?.tags).toEqual(["bug"])
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    rendered.unmount()
  })

  it("publishes archive qualification without overwriting newer unrelated metadata", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient)
    await emitChildUpdate(queryClient, { tags: ["bug"] })
    const negativeReq = mockDeferredFetch()
    const rendered = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    await emitChildUpdate(queryClient, { name: "Newer title" })
    await negativeReq.resolveAct(negativeRetainedEnvelope("opener-archived"))
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true))
    await act(() => { setCanonicalCommunityChannelMembership(queryClient, "post-1", "notify", true) })
    await waitFor(() => expect(rendered.result.current.threads).toEqual([]))
    expect(registry.collections.channels.get("post-1")).toMatchObject({
      name: "Newer title", tags: ["bug", "archived"], archived: false,
    })
    expect(getForumSidebarBase(queryClient, "server-1").threads).toEqual([])
    rendered.unmount()
  })

  it("includes a notified text reply in the shared sidebar after its message read", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await act(() => ingestServerDetail(registry, makeServerDirectory({
      categories: [{ id: "cat-1", name: "Channels", channels: [
        { id: "forum-1", name: "forum", active: false, unread: false, type: "forum" },
        { id: "text-1", name: "text", active: false, unread: false, type: "text" },
      ] }],
    })))
    apiFetchMock.mockResolvedValue(envelope())
    const rendered = renderSidebar(wrapper)
    await waitFor(() => expect(rendered.result.current.threads.map((row) => row.id)).toEqual(["post-1"]))
    await act(async () => {
      await publishCommunityCreatedChannel(
        queryClient,
        channelResourceFixture({
          id: "text-child", serverId: "server-1", type: "thread",
          parentChannelId: "text-1", parentMessageId: "text-opener", name: "Text reply",
        }),
        { token: captureCommunityLiveSnapshotToken(queryClient) },
      )
      ingestMessages(registry, "text-1", messageSeedFixture("text-1", [{
        id: "text-opener", type: "chat", content: "Text reply opener", seq: 1,
        thread: { id: "text-child", name: "Text reply", messageCount: 1, lastReplyAt: new Date().toISOString() },
      }]))
      setCanonicalCommunityChannelMembership(queryClient, "text-child", "notify", true)
    })
    await waitFor(() => expect(hasChannel(queryClient, "text-child")).toBe(true))
    expect(getCanonicalCommunityMessages(queryClient).find((row) => row.id === "text-opener")?.content)
      .toBe("Text reply opener")
    const expectedTitles = [
      { id: "post-1", title: "Canonical title" },
      { id: "text-child", title: "Text reply" },
    ]
    const projectTitles = (rows: ReadonlyArray<{ id: string; title: string }>) =>
      rows.map((row) => ({ id: row.id, title: row.title }))
    expect(projectTitles(rendered.result.current.threads)).toEqual(expectedTitles)
    expect(projectTitles(getForumSidebarBase(queryClient, "server-1").threads)).toEqual(expectedTitles)
    expect(getMembership(registry, "text-child", "notify")).toBeDefined()
    rendered.unmount()
  })
  it("uses full current Sidebar access and opener while one protected metadata GET refreshes reading", async () => {
    const { queryClient, wrapper } = await setup()
    apiFetchMock.mockResolvedValueOnce(envelope())
    let retainId: string | null = null
    const sidebar = renderHook(() => useForumSidebarThreads("server-1", retainId), { wrapper })
    await waitFor(() => expect(sidebar.result.current.threads[0]?.title).toBe("Canonical title"))
    apiFetchMock.mockImplementation((url) =>
      url === "/api/community/channels/post-1/messages?entry=1&window=tail&includeRefs=1"
        ? Promise.resolve(
            conversationEntryFromChannel({
              parentChannelId: "forum-1",
              parentMessageId: "opener-1",
              creatorId: null,
              lastMessageAt: null,
              id: "post-1",
              serverId: "server-1",
              type: "thread",
              name: "Canonical title",
              archived: false,
              createdAt: new Date().toISOString(),
            }),
          )
        : Promise.resolve(envelope()),
    )
    retainId = "post-1"
    sidebar.rerender()
    const route = renderHook(() => {
      const metadata = useChannelMetadata("server-1", "post-1")
      const opener = useForumOpenerHint("server-1", metadata.data?.parentMessageId, metadata.isVerified)
      return { metadata, opener }
    }, { wrapper })
    try {
      expect(route.result.current.metadata.identityKnown).toBe(true)
      expect(route.result.current.metadata.canRead).toBe(true)
      await waitFor(() => expect(route.result.current.metadata.canRead).toBe(true))
      expect(route.result.current.opener.data?.content).toBe("Canonical title")
      expect(apiFetchMock.mock.calls.some(([url]) => new URL(url, "http://localhost").searchParams.get("retainId") === "post-1")).toBe(false)
      expect(apiFetchMock.mock.calls.filter(([url]) => url === "/api/community/channels/post-1/messages?entry=1&window=tail&includeRefs=1")).toHaveLength(1)
      await waitFor(() => expect(queryClient.getQueryData(conversationEntryOptions(queryClient, { serverId: "server-1", channelId: "post-1" }).queryKey)).toBeDefined())
      expect(isChannelMetadataTokenCurrent(queryClient.getQueryData(conversationEntryOptions(queryClient, { serverId: "server-1", channelId: "post-1" }).queryKey)!.proof)).toBe(true)
    } finally {
      route.unmount()
      sidebar.unmount()
      await invalidateForumSidebarBaseExact(queryClient, "server-1")
    }
  })

  it.each(["account", "access"] as const)("cannot qualify a sidebar response from before %s changed", async (race) => {
    const { queryClient } = await setup()
    const token = captureCommunityLiveSnapshotToken(queryClient)
    if (race === "account") getCommunityDbRegistry(queryClient)!.runtime.ws.actions.activateProfileAccount("other")
    else getCommunityDbRegistry(queryClient)!.runtime.ws.actions.revokeChannelAccess("server-1", "post-1")
    expect(() => publishCommunityForumSidebar(queryClient, {
      serverId: "server-1", resources: envelope().resources, channels: envelope().resources.channels.filter(row => row.type === "thread").map(row => ({ ...row, activityAt: envelope().serverNow, unread: false, participating: true })), openers: envelope().resources.messages,
      proof: { token, signal: undefined },
    })).toThrow()
    expect(getCanonicalCommunityChannels(queryClient).some(({ id }) => id === "post-1")).toBe(false)
  })

  it("does not qualify an archived child carried in a sidebar response", async () => {
    const { queryClient, registry } = await setup()
    const response = envelope()
    response.resources.channels.find(row => row.id === "post-1")!.archived = true
    await publish(queryClient, response)
    expect(registry.collections.channels.get("post-1")?.archived).toBe(true)
  })

  it("classifies retained route candidates and bounds an expired active extra in the canonical view", async () => {
    expect(resolveForumSidebarRouteCandidate(null, ["forum-1"], true)).toBeNull()
    expect(resolveForumSidebarRouteCandidate("forum-1", ["forum-1"], true)).toBeNull()
    expect(resolveForumSidebarRouteCandidate("post-6", ["forum-1"], true)).toBe("post-6")
    const { queryClient, wrapper } = await setup()
    const response = envelopeFor(["post-1", "post-2", "post-3", "post-4", "post-5", "post-6"])
    const expired = new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString()
    setActivity(response, 5, expired)
    await publishResourceSet(queryClient, response.resources)
    seedCommunityAttentionScope(queryClient, { channelId: "post-6", serverId: "server-1", parentChannelId: "forum-1" })
    const rendered = renderProjection(wrapper, "post-6")
    await waitFor(() => expect(rendered.result.current?.threads).toHaveLength(5))
    expect(rendered.result.current).toMatchObject({
      threads: expect.arrayContaining([expect.objectContaining({ id: "post-6", unread: true })]),
      parentUnread: { "forum-1": false },
    })
    rendered.rerender()
    rendered.unmount()
  })

  it("rejects incomplete child metadata while normalizing", () => {
    const response = envelope()
    response.channels[0] = { ...response.channels[0]!, serverId: undefined as unknown as string }
    expect(() => normalizeForumSidebarEnvelope(response, null, 0)).toThrow()
  })

  it("ignores another user's notify row in both Sidebar views and bounded negative reconciliation", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient)
    removeCanonicalCommunityChannelMembership(queryClient, "post-1", "notify")
    registry.collections.channelMemberships.utils.writeUpsert({
      id: "post-1:other:notify",
      channelId: "post-1",
      userId: "other",
      relation: "notify",
      source: "explicit",
    })
    expect(getForumSidebarBase(queryClient, "server-1").threads).toEqual([])
    const rendered = renderProjection(wrapper)
    await waitFor(() => expect(rendered.result.current?.threads).toEqual([]))
    apiFetchMock.mockResolvedValue(envelopeFor([]))
    const result = await reconcileForumSidebarNotifyMemberships(queryClient, "server-1")
    expect(result.removedIds).toEqual([])
    expect(getMembership(registry, "post-1", "notify", "other")).toBeDefined()
    expect(registry.collections.channels.get("post-1")).not.toHaveProperty("unread")
    rendered.unmount()
  })

  it.each((["forum", "text"] as const).flatMap(parentType => [null, "0", "expired"].map(retainId => ({ parentType, retainId }))))("shares $parentType candidates and expiry/top-five/retain=$retainId selector", async ({ parentType, retainId }) => {
    const { queryClient, registry, wrapper } = await setup()
    patchCanonicalCommunityChannel(queryClient, "forum-1", row => ({ ...row, type: parentType }))
    const data = envelopeFor(["0", "9", "A", "Z", "a", "z", "expired"])
    setActivity(data, 6, new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString())
    await publishResourceSet(queryClient, data.resources)
    const rendered = renderProjection(wrapper, retainId)
    const expected = retainId === null ? ["z", "a", "Z", "A", "9"] : ["z", "a", "Z", "A", retainId]
    await waitFor(() => expect(rendered.result.current?.threads.map((row) => row.id)).toEqual(expected))
    expect(getForumSidebarBase(queryClient, "server-1").threads.map((row) => row.id))
      .toEqual(["z", "a", "Z", "A", "9", "0", "expired"])
    expect(projectForumSidebar(
      getCanonicalCommunityChannels(queryClient),
      getCanonicalCommunityChannelMemberships(queryClient),
      getCanonicalCommunityMessages(queryClient),
      registry.accountId,
      "server-1",
      retainId,
      Date.now(),
    ).threads).toStrictEqual(rendered.result.current?.threads)
    rendered.unmount()
  })

  it("removes only bounded-base misses that could displace the authoritative top five", async () => {
    const { queryClient, registry } = await setup()
    const now = Date.now()
    const stale = envelopeFor([
      "post-archived", "post-left", "post-retained", "Z-retained", "post-expired", "post-invalid",
    ])
    setActivity(stale, 0, new Date(now - 30_000).toISOString())
    setActivity(stale, 1, new Date(now - 40_000).toISOString())
    setActivity(stale, 2, new Date(now - 180_000).toISOString())
    setActivity(stale, 3, new Date(now - 120_000).toISOString())
    setActivity(stale, 4, new Date(now - (73 * 60 * 60 * 1000)).toISOString())
    setActivity(stale, 5, "invalid")
    await publishResourceSet(queryClient, stale.resources)
    const fresh = envelopeFor(["z-fresh", "y-fresh", "x-fresh", "w-fresh", "a-cutoff"])
    fresh.channels.forEach((_, index) => setActivity(fresh, index, new Date(now - 120_000).toISOString()))
    apiFetchMock.mockResolvedValue({ ...fresh, canonicalChannels: fresh.channels })

    const result = await reconcileForumSidebarNotifyMemberships(queryClient, "server-1")

    expect(apiFetchMock).toHaveBeenCalledOnce()
    expect(result.removedIds).toEqual(expect.arrayContaining(["post-archived", "post-left"]))
    expect(result.removedIds).not.toContain("post-expired")
    await waitFor(() => {
      expect(getMembership(registry, "post-archived", "notify")).toBeUndefined()
      expect(getMembership(registry, "post-left", "notify")).toBeUndefined()
    })
    expect(getMembership(registry, "post-retained", "notify")).toBeDefined()
    expect(getMembership(registry, "Z-retained", "notify")).toBeDefined()
    expect(getMembership(registry, "z-fresh", "notify")).toBeDefined()
    expect(getMembership(registry, "post-archived", "access")).toBeDefined()
    expect(getMembership(registry, "post-left", "access")).toBeDefined()
  })

  it("uses one authoritative reconnect fetch with an active base observer", async () => {
    const { queryClient, wrapper } = await setup()
    apiFetchMock.mockResolvedValue(envelope())
    const rendered = renderSidebar(wrapper)
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true))
    apiFetchMock.mockClear()

    await reconcileForumSidebarNotifyMemberships(queryClient, "server-1")

    expect(apiFetchMock).toHaveBeenCalledOnce()
    rendered.unmount()
  })

  it("does not let an older reconnect response delete a newer WS notify membership", async () => {
    const { queryClient, registry } = await setup()
    await publish(queryClient, envelopeFor(["post-ws"]))
    await act(() => { removeCanonicalCommunityChannelMembership(queryClient, "post-ws", "notify") })
    const req = mockDeferredFetch()

    const pending = reconcileForumSidebarNotifyMemberships(queryClient, "server-1")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    setCanonicalCommunityChannelMembership(queryClient, "post-ws", "notify", true, { event: true })
    req.resolve(envelopeFor(["post-fresh"]))
    await pending

    expect(getMembership(registry, "post-ws", "notify")).toBeDefined()
  })

  it("keeps warm DB rows visible while the HTTP transport is stalled", async () => {
    const { queryClient, wrapper } = await setup()
    await publish(queryClient, envelope(), true)
    mockStalledFetch()

    const { frames, view: rendered } = renderSidebarFrames(wrapper, (s) => s.threads.map(({ id }) => id))

    expect(frames[0]).toEqual(["post-1"])
    expect(rendered.result.current.threads).toEqual([
      expect.objectContaining({ id: "post-1", title: "Canonical title", unread: false }),
    ])
    expect(rendered.result.current.projectionReady).toBe(true)
    expect(rendered.result.current.fetchStatus).toBe("idle")
    rendered.unmount()
    await invalidateForumSidebarBaseExact(queryClient, "server-1")
  })

  it("projects complete first frames for remounted A to B to A cached servers", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient, envelope(), true)
    ingestServerDetail(registry, makeServerDirectory({
      id: "server-2",
      name: "Second",
      discriminator: "0002",
      categories: [{
        id: "cat-2",
        name: "Second forums",
        channels: [{ id: "forum-2", name: "Second forum", type: "forum", active: false, unread: false }],
      }],
    }))
    const second = buildSidebarEnvelope({
      serverId: "server-2",
      parents: [{ id: "forum-2", type: "forum" }],
      threads: [{
        id: "post-2", name: "fallback-post-2", parentChannelId: "forum-2", parentMessageId: "opener-post-2",
      }],
      openers: [{ id: "opener-post-2", channelId: "forum-2", content: "title-post-2", type: "chat" }],
    })
    await publish(queryClient, second, true, "server-2")
    mockStalledFetch()
    const frames: Array<{ serverId: string; ids: string[]; ready: boolean }> = []
    function Probe({ serverId }: { serverId: string }) {
      const sidebar = useForumSidebarThreads(serverId, null)
      frames.push({ serverId, ids: sidebar.threads.map(({ id }) => id), ready: sidebar.projectionReady })
      return null
    }
    const view = render(createElement(Probe, { key: "server-1", serverId: "server-1" }), { wrapper })
    expect(frames[0]).toEqual({ serverId: "server-1", ids: ["post-1"], ready: true })
    frames.length = 0
    view.rerender(createElement(Probe, { key: "server-2", serverId: "server-2" }))
    expect(frames[0]).toEqual({ serverId: "server-2", ids: ["post-2"], ready: true })
    frames.length = 0
    view.rerender(createElement(Probe, { key: "server-1", serverId: "server-1" }))
    expect(frames[0]).toEqual({ serverId: "server-1", ids: ["post-1"], ready: true })
    view.unmount()
  })

  it.each(["empty", "error"])("finishes the initial projection after a cold %s response", async (outcome) => {
    const { wrapper } = await setup()
    if (outcome === "empty") apiFetchMock.mockResolvedValue(envelopeFor([]))
    else apiFetchMock.mockRejectedValue(new Error("Forum read unavailable"))
    const { frames, view } = renderSidebarFrames(wrapper, (s) => s.projectionReady)
    expect(frames[0]).toBe(false)
    await waitFor(() => expect(view.result.current.sidebar.status).toBe(outcome === "error" ? "error" : "ready"))
    expect(view.result.current.projectionReady).toBe(outcome !== "error")
    expect(view.result.current.threads).toEqual([])
    expect(view.result.current.isError).toBe(outcome === "error")
    view.unmount()
  })

  it("does not use a completed transport marker before canonical collections are ready", async () => {
    const restore = createDeferred<void>()
    const { queryClient, registry, wrapper } = await setupBare({ waitForRestore: restore.promise }, false)
    queryClient.setQueryData(communityKeys.forumSidebarThreads("server-1"), {
      threads: [], verifiedEpoch: 0, serverNow: new Date().toISOString(), serverClockOffsetMs: 0,
    })
    const view = renderHook(() => useForumSidebarThreads("server-1", null, false), { wrapper })
    try {
      expect(view.result.current.projectionReady).toBe(false)
      await act(async () => {
        restore.resolve()
        await registry.preload()
        ingestServerDetail(registry, makeServerDirectory({ categories: [] }))
      })
      await waitFor(() => expect(view.result.current.projectionReady).toBe(true))
      expect(view.result.current.threads).toEqual([])
    } finally {
      restore.resolve()
      view.unmount()
    }
  })

  it("keeps SSR and hydration consistent before projecting the mounted client clock", async () => {
    const { queryClient, wrapper } = await setup()
    await publish(queryClient, envelope(), true)
    mockStalledFetch()
    function Probe() {
      const sidebar = useForumSidebarThreads("server-1", null)
      const text = sidebar.projectionReady ? sidebar.threads.map(({ id }) => id).join(",") : "pending"
      return createElement("output", null, text)
    }
    const node = createElement(wrapper, {}, createElement(Probe))
    const html = renderToString(node)
    expect(html).toContain(">pending<")
    const host = document.createElement("div")
    host.innerHTML = html
    document.body.appendChild(host)
    const recoverable = vi.fn()
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
    let root: ReturnType<typeof hydrateRoot> | undefined
    try {
      await act(async () => { root = hydrateRoot(host, node, { onRecoverableError: recoverable }) })
      expect(recoverable).not.toHaveBeenCalled()
      expect(host).toHaveTextContent("post-1")
    } finally {
      await act(async () => root?.unmount())
      host.remove()
      now.mockRestore()
    }
  })

  it("removes a restored notify row displaced by the fresh bounded window", async () => {
    const { queryClient, registry, wrapper } = await setup()
    const restored = envelopeFor(["post-6", "post-5", "post-4", "post-3", "post-2"])
    await publish(queryClient, restored)
    const fresh = envelopeFor(["post-5", "post-4", "post-3", "post-2", "post-1"])
    fresh.channels.forEach((_, index) => setActivity(fresh, index, restored.channels[0]!.activityAt))
    apiFetchMock.mockResolvedValue({ ...fresh, canonicalChannels: fresh.channels })

    const rendered = renderSidebar(wrapper)

    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true))
    await waitFor(() =>
      expect(rendered.result.current.threads.map(({ id }) => id)).toEqual([
        "post-5", "post-4", "post-3", "post-2", "post-1",
      ]),
    )
    expect(getMembership(registry, "post-6", "notify")).toBeUndefined()
    expect(getMembership(registry, "post-6", "access")).toBeDefined()
    rendered.unmount()
  })

  it("keeps an unverified cold empty projection pending while HTTP is stalled", async () => {
    const { queryClient, wrapper } = await setup()
    mockStalledFetch()

    const rendered = renderSidebar(wrapper)

    await waitFor(() => expect(rendered.result.current.fetchStatus).toBe("fetching"))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(rendered.result.current.threads).toEqual([])
    expect(rendered.result.current.projectionReady).toBe(false)
    rendered.unmount()
    await invalidateForumSidebarBaseExact(queryClient, "server-1")
  })

  it("publishes the HTTP opener title from canonical rows", async () => {
    const { wrapper } = await setup()
    apiFetchMock.mockResolvedValue(envelope())
    const rendered = renderSidebar(wrapper)
    await waitFor(() => expect(rendered.result.current.threads[0]?.title).toBe("Canonical title"))
  })

  it("rejects a legacy default opener before canonical publication", async () => {
    const { queryClient, wrapper } = await setup()
    const response = envelope()
    response.resources.messages[0]!.type = "default" as never
    apiFetchMock.mockResolvedValue(response)
    const rendered = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(rendered.result.current.isError).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledOnce()
    expect(getCanonicalCommunityMessages(queryClient)).toEqual([])
    rendered.unmount()
  })

  it("drives sidebar archive exclusion and reopen via canonical archived while preserving notify", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient)
    const rendered = renderProjection(wrapper)
    await waitFor(() => expect(rendered.result.current?.threads).toHaveLength(1))

    await act(async () => { await reconcileForumSidebarArchiveTag(queryClient, "server-1", "post-1", true) })
    await waitFor(() => expect(rendered.result.current?.threads).toEqual([]))
    expect(registry.collections.channels.get("post-1")).toMatchObject({ archived: true })
    expect(getMembership(registry, "post-1", "access")).toBeDefined()
    expect(getMembership(registry, "post-1", "notify")).toBeDefined()

    // Base refetch while archived must not strip the preserved notify membership.
    apiFetchMock.mockResolvedValueOnce(envelopeFor([]))
    const reconciled = await reconcileForumSidebarNotifyMemberships(queryClient, "server-1")
    expect(reconciled.removedIds).toEqual([])
    expect(getMembership(registry, "post-1", "notify")).toBeDefined()

    await act(async () => { await reconcileForumSidebarArchiveTag(queryClient, "server-1", "post-1", false) })
    await waitFor(() => expect(rendered.result.current?.threads).toHaveLength(1))
    expect(registry.collections.channels.get("post-1")).toMatchObject({ archived: false })
    expect(getMembership(registry, "post-1", "notify")).toBeDefined()
  })

  it("keeps window references and request metadata without duplicated entities under a DB provider", async () => {
    const { queryClient, wrapper } = await setup()
    apiFetchMock.mockResolvedValue(envelope())
    const rendered = renderSidebar(wrapper)

    await waitFor(() =>
      expect(sidebarData<{ threads: unknown[]; serverNow: string }>(queryClient)).toMatchObject({
        threads: [],
        serverNow: expect.any(String),
        window: {
          version: BUSINESS_SCHEMA_VERSION,
          base: [{ id: "post-1", parentChannelId: "forum-1", parentMessageId: "opener-1" }],
        },
      }),
    )
    rendered.unmount()
  })

  it("keeps normalized child unread scoped to the child row without bubbling onto the parent", async () => {
    const { queryClient, wrapper } = await setup()
    await publish(queryClient, envelope())
    seedCommunityAttentionScope(queryClient, { channelId: "post-1", serverId: "server-1", parentChannelId: "forum-1" })
    const rendered = renderProjection(wrapper)
    await waitFor(() => expect(rendered.result.current).toEqual({
      threads: [expect.objectContaining({ id: "post-1", unread: true })],
      parentUnread: { "forum-1": false },
    }))
    act(() => {
      seedCommunityAttentionScope(queryClient, { channelId: "forum-1", serverId: "server-1", parentChannelId: null })
    })
    await waitFor(() => expect(rendered.result.current).toEqual({
      threads: [expect.objectContaining({ id: "post-1", unread: true })],
      parentUnread: { "forum-1": true },
    }))
    rendered.unmount()
  })

  it("preserves system opener types at the canonical ingress boundary", () => {
    const response = envelope()
    response.resources.messages[0]!.type = "system"

    expect(normalizeForumSidebarEnvelope(response, null, 0).openers.find((message) => message.id === "opener-1"))
      .toEqual(expect.objectContaining({ type: "system" }))
  })

  it("expires a canonical row 72h after its latest activity", async () => {
    useFakeClock("2026-09-26T00:00:00.000Z")
    const { queryClient, wrapper } = await setup()
    await publish(queryClient, envelopeFor(["post-1"]))
    mockStalledFetch()
    const rendered = renderSidebar(wrapper)

    await advanceClock(0)
    expect(idsOf(rendered.result.current.threads)).toEqual(["post-1"])
    await advanceClock(EXPIRY_MS + 50)
    expect(rendered.result.current.threads).toEqual([])
    rendered.unmount()
    await invalidateForumSidebarBaseExact(queryClient, "server-1")
  })

  it("keeps the server expiry deadline when a title update rebuilds the timer", async () => {
    useFakeClock("2026-10-30T00:00:00.000Z")
    const { queryClient, wrapper } = await setup()
    const response = envelopeFor(["post-1"])
    const serverNow = Date.now() + 60 * 60 * 1000
    response.serverNow = new Date(serverNow).toISOString()
    setActivity(response, 0, new Date(serverNow - EXPIRY_MS + 60_000).toISOString())
    await publish(queryClient, response, true)
    mockStalledFetch()
    const rendered = renderSidebar(wrapper)
    await advanceClock(30_000)
    await act(() => { patchForumSidebarTitleExact(queryClient, "server-1", "post-1", "Changed") })
    expect(rendered.result.current.threads[0]?.title).toBe("Changed")
    await advanceClock(30_024)
    expect(rendered.result.current.threads).toHaveLength(1)
    await advanceClock(1)
    expect(rendered.result.current.threads).toEqual([])
    expect(hasChannel(queryClient, "post-1")).toBe(true)
    rendered.unmount()
    queryClient.clear()
  })

  it("deduplicates one cold request across a StrictMode-style remount", async () => {
    const { wrapper } = await setup()
    const req = mockDeferredFetch()
    const first = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    first.unmount()
    const second = renderSidebar(wrapper, "post-1")
    expect(apiFetchMock).toHaveBeenCalledOnce()
    await req.resolveAct(retainedEnvelope("post-1"))
    await waitFor(() => expect(second.result.current.threads[0]?.id).toBe("post-1"))
    second.unmount()
  })

  it("restarts a cold request when the retained route candidate changes", async () => {
    const { wrapper } = await setup()
    apiFetchMock.mockReturnValueOnce(new Promise(() => {}))
    const secondReq = mockDeferredFetch(true)
    let retainId: string | null = null
    const rendered = renderHook(() => useForumSidebarThreads("server-1", retainId), { wrapper })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    retainId = "post-b"
    rendered.rerender()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    await secondReq.resolveAct(retainedEnvelope("post-b"))
    await waitFor(() => expect(rendered.result.current.threads[0]?.id).toBe("post-b"))
    expect(apiFetchMock.mock.calls[1]?.[0]).toContain("retainId=post-b")
    rendered.unmount()
  })

  it("accepts an in-flight response across a transport-only reconnect", async () => {
    const { wrapper, queryClient } = await setup()
    const req = mockDeferredFetch()
    const rendered = renderSidebar(wrapper)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    await act(() => {
      getCommunityDbRegistry(queryClient)!.runtime.ws.actions.markAccessDisconnected()
      getCommunityDbRegistry(queryClient)!.runtime.ws.actions.markAccessConnected()
    })
    await req.resolveAct(envelopeFor(["post-1"]))
    await waitFor(() => expect(rendered.result.current.threads[0]?.id).toBe("post-1"))
    rendered.unmount()
  })

  it("folds in-flight title, activity, and removal deltas into one canonical publish", async () => {
    const { queryClient, wrapper } = await setup()
    await publish(queryClient, envelopeFor(["post-1", "post-2"]))
    const activityAt = new Date(Date.now() - 60_000).toISOString()
    const req = mockDeferredFetch()
    const rendered = renderSidebar(wrapper)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    await act(() => { patchForumSidebarTitleExact(queryClient, "server-1", "post-1", "live title") })
    await act(() => { patchForumSidebarActivityExact(queryClient, "server-1", "post-1", "forum-1", activityAt) })
    await act(() => { patchForumSidebarActivityExact(queryClient, "server-1", "missing", "forum-1", activityAt) })
    await act(() => { purgeCommunityChannel(getCommunityDbRegistry(queryClient)!, "post-2") })
    await req.resolveAct(envelopeFor(["post-1", "post-2"]))
    await waitFor(() => expect(rendered.result.current.threads).toEqual([
      expect.objectContaining({ id: "post-1", title: "live title", activityAt }),
    ]))
    expect(hasChannel(queryClient, "post-2")).toBe(false)
    rendered.unmount()
  })

  it("folds an in-flight activity delta into an eligible retained row", async () => {
    const { queryClient, wrapper } = await setup()
    await publish(queryClient, envelopeFor(["post-1"]))
    const activityAt = new Date(Date.now() - 60_000).toISOString()
    const req = mockDeferredFetch()
    const rendered = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    await act(() => { patchForumSidebarActivityExact(queryClient, "server-1", "post-1", "forum-1", activityAt) })
    await req.resolveAct(retainedEnvelope("post-1"))
    await waitFor(() => expect(rendered.result.current.threads[0]?.activityAt).toBe(activityAt))
    rendered.unmount()
  })

  it("publishes a negative retained response without a matching projected thread", async () => {
    const { wrapper } = await setup()
    apiFetchMock.mockResolvedValue(
      negativeRetainedEnvelope("opener-archived", { resources: envelopeFor(["post-1"]).resources }),
    )
    const rendered = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true))
    expect(rendered.result.current.threads).toEqual([])
    rendered.unmount()
  })

  it("aborts an unobserved cold request after the StrictMode grace", async () => {
    useFakeClock()
    const { wrapper } = await setup()
    let requestSignal: AbortSignal | undefined
    apiFetchMock.mockImplementation((_url: string, init: RequestInit) => {
      requestSignal = init.signal as AbortSignal
      return new Promise(() => {})
    })
    const rendered = renderSidebar(wrapper, "post-1")
    await advanceClock(0)
    expect(apiFetchMock).toHaveBeenCalledOnce()
    rendered.unmount()
    await advanceClock(51)
    expect(requestSignal?.aborted).toBe(true)
  })

  it("keeps invalid canonical activity literal and removes children by parent", async () => {
    const { queryClient } = await setup()
    await publish(queryClient)
    await act(() => { patchForumSidebarTitleExact(queryClient, "server-1", "post-1", "updated title") })
    expect(getCanonicalCommunityMessages(queryClient).find(({ id }) => id === "opener-1")?.content)
      .toBe("updated title")
    await act(() => { patchForumSidebarActivityExact(queryClient, "server-1", "post-1", "forum-1", "invalid") })
    expect(getForumSidebarBase(queryClient, "server-1").threads[0]?.expiresAt).toBe("invalid")
    await act(() => { removeForumSidebarProjectionExact(queryClient, "server-1", "post-1") })
    await act(() => { purgeCommunityChannel(getCommunityDbRegistry(queryClient)!, "forum-1") })
    expect(hasChannel(queryClient, "post-1")).toBe(false)
  })

  it("renders the Native canonical transport publication and schedules its next expiry", async () => {
    useFakeClock()
    const { queryClient, wrapper } = await setup()
    apiFetchMock.mockResolvedValue(envelopeFor(["post-1", "post-2"]))
    const rendered = renderSidebar(wrapper)
    await advanceClock(1)
    expect(idsOf(rendered.result.current.threads)).toEqual(["post-2", "post-1"])
    expect(rendered.result.current.projectionReady).toBe(true)
    await advanceClock(EXPIRY_MS - 60_000 + 25)
    expect(rendered.result.current.threads).toEqual([])
    expect(getCanonicalCommunityChannels(queryClient).filter(({ type }) => type === "thread")).toHaveLength(2)
    rendered.unmount()
    queryClient.clear()
  })

  it("does not let a stale retained response revive an archived row", async () => {
    const { queryClient, registry, wrapper } = await setup()
    const staleReq = mockDeferredFetch(true)
    apiFetchMock.mockResolvedValueOnce(negativeRetainedEnvelope("opener-archived"))
    const rendered = renderSidebar(wrapper, "post-1")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    await act(async () => { await reconcileForumSidebarArchiveTag(queryClient, "server-1", "post-1", true) })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    await staleReq.resolveAct(retainedEnvelope("post-1"))
    await act(async () => Promise.resolve())
    expect(registry.collections.channels.get("post-1")).toBeUndefined()
    expect(getMembership(registry, "post-1", "access")).toBeUndefined()
    expect(getMembership(registry, "post-1", "notify")).toBeUndefined()
    expect(rendered.result.current.threads).toEqual([])
    expect(getForumSidebarBase(queryClient, "server-1").threads).toEqual([])
    rendered.unmount()
  })

  it("does not revive a row when grant races archive and removal", async () => {
    const { queryClient } = await setup()
    const grantReq = mockDeferredFetch()
    const grant = grantForumSidebarChild(queryClient, "server-1", "post-1").catch((error) => error)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    await act(() => { purgeCommunityChannel(getCommunityDbRegistry(queryClient)!, "post-1") })
    await reconcileForumSidebarArchiveTag(queryClient, "server-1", "post-1", true)
    grantReq.resolve(retainedEnvelope("post-1"))
    expect((await grant) instanceof CancelledError).toBe(true)
    expect(hasChannel(queryClient, "post-1")).toBe(false)
  })

  it("clears an in-flight removal delta when an unarchive wins", async () => {
    const { queryClient } = await setup()
    apiFetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise(
      (_resolve, reject) => init.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      ),
    ))
    const grant = grantForumSidebarChild(queryClient, "server-1", "post-1").catch(() => undefined)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())

    await reconcileForumSidebarArchiveTag(queryClient, "server-1", "post-1", false)
    await grant
  })

  it("preserves notify on opener-archived negative retain and removes notify only on genuine-negative", async () => {
    const { queryClient, registry } = await setup()
    await publish(queryClient)
    const publishNeg = (disposition: "opener-archived" | "genuine-negative") =>
      publishCommunityForumSidebar(queryClient, {
        serverId: "server-1",
        resources: envelopeFor([]).resources,
        channels: [],
        openers: [],
        negativeRetain: { id: "post-1", disposition },
        proof: { token: captureCommunityLiveSnapshotToken(queryClient), signal: undefined },
      })
    await publishNeg("opener-archived")
    expect(registry.collections.channels.get("post-1")).toMatchObject({ archived: false, tags: ["archived"] })
    expect(getMembership(registry, "post-1", "access")).toBeDefined()
    expect(getMembership(registry, "post-1", "notify")).toBeDefined()
    expect(getForumSidebarBase(queryClient, "server-1").threads).toEqual([])

    await publishNeg("genuine-negative")
    expect(getMembership(registry, "post-1", "access")).toBeDefined()
    expect(getMembership(registry, "post-1", "notify")).toBeUndefined()
  })

  it("clears hidden unread ownership when a canonical refetch removes participation", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient)
    apiFetchMock.mockResolvedValue(negativeRetainedEnvelope("genuine-negative"))
    const rendered = renderSidebar(wrapper, "post-1")

    await waitFor(() => expect(rendered.result.current).toMatchObject({ threads: [], parentUnread: {} }))
    expect(registry.collections.channels.get("post-1")).not.toHaveProperty("unread")
    expect(getMembership(registry, "post-1", "access")).toBeDefined()
    expect(getMembership(registry, "post-1", "notify")).toBeUndefined()
    rendered.unmount()
  })

  it("keeps cold hidden-child unread ownership in canonical rows without bubbling onto parent", async () => {
    const { queryClient, registry, wrapper } = await setup()
    ingestServerDetail(registry, makeServerDirectory({
      forumUnreadState: { "forum-1": { baseUnread: false, childIds: ["hidden-child"] } },
    }))
    seedCommunityAttentionScope(queryClient, {
      channelId: "hidden-child", serverId: "server-1", parentChannelId: "forum-1",
    })
    const rendered = renderProjection(wrapper)
    await waitFor(() => expect(rendered.result.current).toEqual({
      threads: [],
      parentUnread: { "forum-1": false },
    }))
    expect(registry.collections.channels.get("hidden-child")).toBeUndefined()
    expect(registry.collections.attentionScopes.get("hidden-child")).toMatchObject({
      channelId: "hidden-child",
      parentChannelId: "forum-1",
      ordinaryUnread: true,
    })
    rendered.unmount()
  })

  it("does not bubble persisted unread child ownership without notify membership onto parent", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient)
    registry.collections.channelMemberships.utils.writeDelete("post-1:viewer:notify")
    seedCommunityAttentionScope(queryClient, { channelId: "post-1", serverId: "server-1", parentChannelId: "forum-1" })
    const rendered = renderProjection(wrapper)
    await waitFor(() => expect(rendered.result.current).toEqual({
      threads: [],
      parentUnread: { "forum-1": false },
    }))
    expect(registry.collections.attentionScopes.get("post-1")).toMatchObject({
      channelId: "post-1",
      parentChannelId: "forum-1",
      ordinaryUnread: true,
    })
    rendered.unmount()
  })

  it("uses exact scope attention beyond the bounded item window for thread dots", async () => {
    const { queryClient, registry, wrapper } = await setup()
    await publish(queryClient)
    ingestAttentionSnapshot(registry, {
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
      resources: envelope().resources,
      scopes: [{
        scopeId: "post-1",
        channelId: "post-1",
        serverId: "server-1",
        parentChannelId: "forum-1",
        ordinaryUnread: false,
        lastUnreadSeq: 101,
        lastAttentionSeq: 101,
        attentionCount: 101,
      }],
      items: [],
      limit: 100,
      truncated: true,
    })

    const rendered = renderSidebar(wrapper)

    await waitFor(() => expect(rendered.result.current).toMatchObject({
      threads: [expect.objectContaining({ id: "post-1", unread: true })],
      parentUnread: { "forum-1": false },
    }))
    expect(registry.collections.attentionItems.size).toBe(0)
    rendered.unmount()
  })

  it("restores a warm persisted sidebar while HTTP is stalled", async () => {
    const { queryClient } = await setup()
    await publish(queryClient, envelope(), true)
    const { queryClient: restoredClient, wrapper } = await restorePersistedSidebar(queryClient)
    mockStalledFetch()
    const { frames, view: rendered } = renderSidebarFrames(wrapper, (s) => s.threads.map(({ id }) => id))
    expect(frames[0]).toEqual(["post-1"])
    expect(rendered.result.current.fetchStatus).toBe("fetching")
    const route = renderHook(() => useChannelMetadata("server-1", "post-1"), { wrapper })
    expect(route.result.current.isVerified).toBe(true)
    expect(route.result.current.canonical?.type).toBe("thread")
    route.unmount()
    rendered.unmount()
    await invalidateForumSidebarBaseExact(restoredClient, "server-1")
  })

  it.each(["post", "empty", "error"])("keeps a restored main-only tree hidden until its forum read settles with %s", async (outcome) => {
    const { queryClient } = await setup()
    const restored = await restorePersistedSidebar(queryClient)
    for (const name of ["channels", "channelMemberships", "messages"] as const) {
      expect(restored.registry.hasRestoredCollection(name)).toBe(true)
    }
    expect(sidebarData(restored.queryClient)).toBeUndefined()
    const forumReq = mockDeferredFetch()
    let settled = false
    const view = render(createElement(ProjectedSidebar), { wrapper: restored.wrapper })
    try {
      await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
      expect(view.getByTestId(tid.channelSidebarPending("server-1"))).toBeInTheDocument()
      expect(view.queryByTestId(tid.channelRow("forum-1"))).toBeNull()
      await act(async () => {
        settled = true
        if (outcome === "error") forumReq.reject(new Error("Forum unavailable"))
        else forumReq.resolve(outcome === "post" ? envelope() : envelopeFor([]))
      })
      await waitFor(() => expect(view.queryByTestId(tid.channelSidebarPending("server-1"))).toBeNull())
      if (outcome === "error") {
        expect(view.getByRole("alert")).toHaveTextContent("Forum unavailable")
        expect(view.queryByTestId(tid.channelRow("forum-1"))).toBeNull()
      } else expect(view.getByTestId(tid.channelRow("forum-1"))).toBeInTheDocument()
      if (outcome === "post") expect(view.getByTestId(tid.forumSidebarThread("post-1"))).toBeInTheDocument()
      else expect(view.queryByTestId(tid.forumSidebarThread("post-1"))).toBeNull()
      expect(sidebarState(restored.queryClient)?.status).toBe(outcome === "error" ? "error" : "success")
    } finally {
      if (!settled) await forumReq.resolveAct(envelopeFor([]))
      view.unmount()
    }
  })

  it("reveals a completed empty warm read on the first remount frame", async () => {
    const { wrapper } = await setup()
    apiFetchMock.mockResolvedValue(envelopeFor([]))
    const first = renderSidebar(wrapper)
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true))
    first.unmount()
    apiFetchMock.mockClear()
    const { frames, view: second } = renderSidebarFrames(wrapper, (f) => f.projectionReady)
    expect(frames[0]).toBe(true)
    expect(second.result.current.threads).toEqual([])
    expect(apiFetchMock).not.toHaveBeenCalled()
    second.unmount()
  })

  it.each(["primary-first", "forum-first"])("reveals one complete target with %s source completion", async order => {
    const { registry, wrapper } = await setupBare()
    const forumReq = mockDeferredFetch()
    const view = render(createElement(ProjectedSidebar), { wrapper })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    const publishPrimary = () => ingestServerDetail(registry, makeServerDirectory({
      categories: [{
        id: "cat-1",
        name: "Forum",
        channels: [{ id: "forum-1", name: "Forum", type: "forum", active: false, unread: false }],
      }],
    }))
    if (order === "primary-first") await act(publishPrimary)
    else await forumReq.resolveAct(envelope())
    expectSidebarPending(view, ["post-1"])
    if (order === "primary-first") await forumReq.resolveAct(envelope())
    else await act(publishPrimary)
    await expectSidebarRevealed(view, ["post-1"])
    view.unmount()
  })

  it("ends an incomplete successful response as one error and accepts an explicit retry", async () => {
    const owner = await setup()
    apiFetchMock.mockResolvedValue({ ...envelope(), included: { parentMessages: [] } })
    const view = renderSidebar(owner.wrapper)
    await waitFor(() => expect(view.result.current.sidebar.status).toBe("error"))
    expect(apiFetchMock).toHaveBeenCalledOnce()
    expect(sidebarData(owner.queryClient)).toBeUndefined()
    apiFetchMock.mockResolvedValue(envelope())
    await act(async () => { await view.result.current.refetch() })
    await waitFor(() => expect(view.result.current.sidebar.status).toBe("ready"))
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it.each(["memory", "restored"])("does not treat a single cached post as a complete %s window", async (kind) => {
    const owner = await setup()
    await publish(owner.queryClient)
    const target = kind === "restored" ? await restorePersistedSidebar(owner.queryClient) : owner
    const forumReq = mockDeferredFetch()
    const view = render(createElement(ProjectedSidebar), { wrapper: target.wrapper })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    expectSidebarPending(view, ["post-1"])
    await forumReq.resolveAct(envelopeFor(["post-1", "post-2"]))
    await expectSidebarRevealed(view, ["post-1", "post-2"])
    view.unmount()
  })

  it("restores a completed empty window on its first frame while revalidating", async () => {
    const owner = await setup()
    apiFetchMock.mockResolvedValue(envelopeFor([]))
    const first = renderSidebar(owner.wrapper)
    await waitFor(() => expect(first.result.current.sidebar.status).toBe("ready"))
    first.unmount()
    const target = await restorePersistedSidebar(owner.queryClient)
    mockStalledFetch()
    const { frames, view } = renderSidebarFrames(target.wrapper, (r) => r.sidebar.status)
    expect(frames[0]).toBe("ready")
    expect(view.result.current.threads).toEqual([])
    expect(view.result.current.fetchStatus).toBe("fetching")
    view.unmount()
  })

  it("persists the last successful window after a refresh failure without restoring error or access proof", async () => {
    const owner = await setup()
    apiFetchMock.mockResolvedValue(envelope())
    const first = renderSidebar(owner.wrapper)
    await waitFor(() => expect(first.result.current.sidebar.status).toBe("ready"))
    apiFetchMock.mockRejectedValue(new Error("Refresh unavailable"))
    await act(async () => { await first.result.current.refetch() })
    expect(sidebarState(owner.queryClient)?.status).toBe("error")
    await waitFor(() => expect(first.result.current.isError).toBe(true))
    expect(first.result.current.sidebar.status).toBe("ready")
    first.unmount()
    const target = await restorePersistedSidebar(owner.queryClient)
    expect(sidebarState(target.queryClient)).toMatchObject({
      status: "success", error: null, data: { verifiedEpoch: -1, threads: [] },
    })
    mockStalledFetch()
    const view = renderSidebar(target.wrapper)
    expect(view.result.current.sidebar.status).toBe("ready")
    expect(idsOf(view.result.current.threads)).toEqual(["post-1"])
    view.unmount()
  })

  it("rejects the window after the real message budget prunes its opener and starts a fresh read", async () => {
    const owner = await setup()
    await publish(owner.queryClient, envelope(), true)
    ingestMessages(owner.registry, "forum-1", messageSeedFixture("forum-1", Array.from(
      { length: MAX_PERSISTED_MESSAGES_PER_SCOPE },
      (_, index) => ({
        id: `newer-${index}`,
        type: "chat" as const,
        content: "Newer",
        seq: index + 2,
        createdAt: new Date().toISOString(),
      }),
    )))
    const target = await restorePersistedSidebar(owner.queryClient)
    expect(target.registry.collections.messages.get("opener-1")).toBeUndefined()
    expect(sidebarData(target.queryClient)).toBeUndefined()
    const forumReq = mockDeferredFetch()
    const view = render(createElement(ProjectedSidebar), { wrapper: target.wrapper })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    expect(view.getByTestId(tid.channelSidebarPending("server-1"))).toBeVisible()
    await forumReq.resolveAct(envelope())
    await waitFor(() => expect(view.getByTestId(tid.forumSidebarThread("post-1"))).toBeVisible())
    view.unmount()
  })

  it.each(["opener", "legacy-result"])("actively repairs a warm window after local %s loss without a retirement invalidation", async missing => {
    const owner = await setup()
    await publish(owner.queryClient, envelope(), true)
    if (missing === "legacy-result") {
      owner.queryClient.setQueryData(communityKeys.forumSidebarThreads("server-1"), {
        threads: [], serverNow: new Date().toISOString(), serverClockOffsetMs: 0, verifiedEpoch: -1,
      })
    }
    const forumReq = mockDeferredFetch()
    const view = renderSidebar(owner.wrapper)
    if (missing === "opener") {
      expect(view.result.current.sidebar.status).toBe("ready")
      expect(apiFetchMock).not.toHaveBeenCalled()
      await act(async () => { await writeCommunityCollectionRows(owner.registry, "messages", [], row => row.id) })
    }
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    expect(view.result.current.sidebar.status).toBe("pending")
    expect(fetchCallUrl(0).pathname).toBe("/api/community/servers/server-1/channels")
    await forumReq.resolveAct(envelope())
    await waitFor(() => expect(view.result.current.sidebar.status).toBe("ready"))
    expect(view.result.current.threads[0]).toMatchObject({ id: "post-1", title: "Canonical title" })
    view.unmount()
  })

  it("actively rereads an Infinity window when a referenced canonical post retires", async () => {
    const owner = await setup()
    await publish(owner.queryClient, envelope(), true)
    const forumReq = mockDeferredFetch()
    const view = renderSidebar(owner.wrapper)
    expect(view.result.current.sidebar.status).toBe("ready")
    expect(apiFetchMock).not.toHaveBeenCalled()
    await act(() => { purgeCommunityChannel(owner.registry, "post-1") })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    await forumReq.resolveAct(envelopeFor([]))
    await waitFor(() => expect(view.result.current.sidebar.status).toBe("ready"))
    expect(view.result.current.threads).toEqual([])
    expect(owner.registry.collections.channels.has("post-1")).toBe(false)
    view.unmount()
  })

  it("records the same base owner for grant and reconnect while keeping retained separate", async () => {
    const { queryClient } = await setup()
    apiFetchMock.mockResolvedValue(retainedEnvelope("retained-post", ["base-post"]))
    await grantForumSidebarChild(queryClient, "server-1", "retained-post")
    expect(sidebarData(queryClient)).toMatchObject({
      threads: [],
      window: {
        base: [{ id: "base-post" }],
        retained: { id: "retained-post", disposition: "eligible", reference: { id: "retained-post" } },
      },
    })
    apiFetchMock.mockResolvedValue(envelopeFor([]))
    await reconcileForumSidebarNotifyMemberships(queryClient, "server-1")
    expect(sidebarData(queryClient)).toMatchObject({
      threads: [], window: { base: [], retained: null },
    })
  })

  it("normalizes renamed text-channel side thread names while keeping forum post opener titles", () => {
    const normalized = normalizeForumSidebarEnvelope(
      buildSidebarEnvelope({
        parents: [
          { id: "text-public", type: "text", name: "general", categoryId: "cat-public" },
          { id: "text-private", type: "text", name: "ops", categoryId: "cat-private" },
          { id: "forum-1", type: "forum", name: "forum", categoryId: "cat-public" },
        ],
        threads: [
          {
            id: "thread-public",
            name: "renamed-public",
            parentChannelId: "text-public",
            parentMessageId: "opener-public",
          },
          {
            id: "thread-private",
            name: "renamed-private",
            parentChannelId: "text-private",
            parentMessageId: "opener-private",
          },
          { id: "thread-fallback", name: "", parentChannelId: "text-public", parentMessageId: "opener-fallback" },
          { id: "post-1", name: "stale-forum-slug", parentChannelId: "forum-1", parentMessageId: "opener-forum" },
        ],
        openers: [
          { id: "opener-public", channelId: "text-public", content: "Original public message" },
          { id: "opener-private", channelId: "text-private", content: "Original private message" },
          { id: "opener-fallback", channelId: "text-public", content: "Empty-name fallback message" },
          { id: "opener-forum", channelId: "forum-1", content: "Canonical forum post title" },
        ],
      }),
      null,
    )

    const titleById = new Map(normalized.base.threads.map((thread) => [thread.id, thread.title]))
    expect(titleById.get("thread-public")).toBe("renamed-public")
    expect(titleById.get("thread-private")).toBe("renamed-private")
    expect(titleById.get("thread-fallback")).toBe("Empty-name fallback message")
    expect(titleById.get("post-1")).toBe("Canonical forum post title")
  })

  it.each(["public", "private"] as const)("updates %s text-channel side thread sidebar row on live child_update rename and survives opening message edit across live update and reload", async (visibility) => {
    const parentId = visibility === "public" ? "text-public" : "text-private"
    const threadId = visibility === "public" ? "thread-public" : "thread-private"
    const openerId = visibility === "public" ? "opener-public" : "opener-private"
    const parentName = visibility === "public" ? "general" : "ops"
    const buildEnv = (threadName: string, openerContent: string, forumOpenerContent = "Forum opener title") =>
      buildSidebarEnvelope({
        parents: [
          { id: parentId, type: "text", name: parentName, categoryId: "cat-1" },
          { id: "forum-1", type: "forum", name: "forum", categoryId: "cat-1" },
        ],
        threads: [
          { id: threadId, name: threadName, parentChannelId: parentId, parentMessageId: openerId },
          { id: "post-1", name: "stale-forum-slug", parentChannelId: "forum-1", parentMessageId: "opener-forum" },
        ],
        openers: [
          { id: openerId, channelId: parentId, content: openerContent },
          { id: "opener-forum", channelId: "forum-1", content: forumOpenerContent },
        ],
      })

    const seedDirectory = (registry: NonNullable<ReturnType<typeof getCommunityDbRegistry>>) =>
      ingestServerDetail(registry, makeServerDirectory({
        categories: [{
          id: "cat-1",
          name: visibility === "public" ? "Channels" : "Private",
          private: visibility === "private",
          channels: [
            { id: parentId, name: parentName, type: "text", active: false, unread: false },
            { id: "forum-1", name: "forum", type: "forum", active: false, unread: false },
          ],
        }],
      }))

    const mockFetchFor = (threadName: string, openerContent: string, forumOpenerContent?: string) => {
      apiFetchMock.mockImplementation((url: string) =>
        url.includes(`/api/community/channels/${threadId}/messages`)
          ? Promise.resolve(conversationEntryFromChannel(channelResourceFixture({
              id: threadId, serverId: "server-1", type: "thread",
              name: threadName, parentChannelId: parentId, parentMessageId: openerId,
            })))
          : Promise.resolve(buildEnv(threadName, openerContent, forumOpenerContent)),
      )
    }

    function SidebarAndThreadHeader({ targetThreadId }: { targetThreadId: string }) {
      const server = useServerTreeProjection("server-1")
      const meta = useChannelMetadata("server-1", targetThreadId)
      const identity = meta.canRead && meta.data?.id === targetThreadId ? meta.data : undefined
      const childMeta = identity?.parentChannelId && identity.parentMessageId
        ? {
            ...identity,
            serverId: "server-1",
            name: identity.name ?? "",
            parentChannelId: identity.parentChannelId,
            parentMessageId: identity.parentMessageId,
            activityAt: identity.lastMessageAt ?? identity.createdAt,
            verifiedEpoch: 1,
          }
        : null
      const model = buildChannelRouteModel(
        server ?? null,
        childMeta,
        targetThreadId,
        { channelId: targetThreadId, settled: meta.canRead },
        identity,
      )
      const headerTitle = resolveChannelDisplayName({
        forumPostTitle: model.isForumPostChild ? "Forum header" : null,
        topLevelName: model.channel?.name,
        childChannelName: model.isForumPostChild ? null : model.currentChannelMeta?.name,
        fallback: "channel",
      })
      return createElement("div", null,
        createElement("h1", { "data-testid": "thread-header-title" }, headerTitle),
        createElement(ProjectedSidebar),
      )
    }

    const expectTitles = (view: ReturnType<typeof render>, threadTitle: string, forumTitle?: string) => {
      expect(view.getByTestId(tid.forumSidebarThread(threadId))).toHaveTextContent(threadTitle)
      expect(view.getByTestId("thread-header-title")).toHaveTextContent(threadTitle)
      if (forumTitle) expect(view.getByTestId(tid.forumSidebarThread("post-1"))).toHaveTextContent(forumTitle)
    }

    const owner = await setup()
    await act(() => seedDirectory(owner.registry))
    mockFetchFor("initial-thread-name", "Original root message")

    const view = render(createElement(SidebarAndThreadHeader, { targetThreadId: threadId }), { wrapper: owner.wrapper })
    await waitFor(() =>
      expect(view.getByTestId(tid.forumSidebarThread(threadId))).toHaveTextContent("initial-thread-name"),
    )
    await waitFor(() => expect(view.getByTestId("thread-header-title")).toHaveTextContent("initial-thread-name"))
    expect(view.getByTestId(tid.forumSidebarThread("post-1"))).toHaveTextContent("Forum opener title")

    // Live rename via WS child_update updates sidebar row and thread header immediately
    await emitChildUpdate(owner.queryClient, { name: "saved-thread-name" }, threadId, parentId)
    await waitFor(() =>
      expect(view.getByTestId(tid.forumSidebarThread(threadId))).toHaveTextContent("saved-thread-name"),
    )
    expect(view.getByTestId("thread-header-title")).toHaveTextContent("saved-thread-name")

    // Editing the opening message in another tab must not revert sidebar row or thread header
    await act(() => {
      patchCanonicalCommunityMessage(owner.queryClient, openerId, (row) => ({
        ...row, content: "Edited opening message from second tab",
      }))
      patchCanonicalCommunityMessage(owner.queryClient, "opener-forum", (row) => ({
        ...row, content: "Edited forum opener title",
      }))
    })
    expectTitles(view, "saved-thread-name", "Edited forum opener title")

    // patchForumSidebarTitleExact updates channel.name for text parents without mutating opener content
    await act(() => { patchForumSidebarTitleExact(owner.queryClient, "server-1", threadId, "patched-thread-name") })
    expectTitles(view, "patched-thread-name")
    expect(owner.registry.collections.messages.get(openerId)?.content).toBe("Edited opening message from second tab")
    view.unmount()

    // Reload: fresh session hydrating from server carrying the saved thread name + edited opening message
    const reloaded = await setup()
    await act(() => seedDirectory(reloaded.registry))
    mockFetchFor("saved-thread-name", "Edited opening message from second tab", "Edited forum opener title")

    const reloadedView = render(
      createElement(SidebarAndThreadHeader, { targetThreadId: threadId }),
      { wrapper: reloaded.wrapper },
    )
    await waitFor(() =>
      expect(reloadedView.getByTestId(tid.forumSidebarThread(threadId))).toHaveTextContent("saved-thread-name"),
    )
    await waitFor(() => expect(reloadedView.getByTestId("thread-header-title")).toHaveTextContent("saved-thread-name"))
    expect(reloadedView.getByTestId(tid.forumSidebarThread("post-1"))).toHaveTextContent("Edited forum opener title")
    reloadedView.unmount()
  })

  it("skips redundant sidebar invalidation when switching retainId across already-verified in-window threads or null, while still verifying unknown or archived retainIds fail-closed", async () => {
    const { queryClient, registry, wrapper } = await setup()
    apiFetchMock.mockResolvedValueOnce(envelopeFor(["post-1", "post-2"]))
    let retainId: string | null = null
    const rendered = renderHook(() => useForumSidebarThreads("server-1", retainId), { wrapper })
    await waitFor(() => expect(idsOf(rendered.result.current.threads)?.sort()).toEqual(["post-1", "post-2"]))
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    // Switching retainId to verified in-window threads and back to null must not trigger refetch.
    for (const next of ["post-1", "post-2", null] as const) {
      retainId = next
      rendered.rerender()
      await act(async () => { await Promise.resolve() })
    }
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    // Switching to an unknown / >72h thread must verify with server and preserve negative-retain fail-closed semantics.
    apiFetchMock.mockResolvedValueOnce(
      negativeRetainedEnvelope("opener-archived", { baseIds: ["post-1", "post-2"] }),
    )
    retainId = "post-archived-unknown"
    rendered.rerender()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    expect(fetchCallUrl(1).searchParams.get("retainId")).toBe("post-archived-unknown")
    await waitFor(() => expect(rendered.result.current.isFetching).toBe(false))
    expect(rendered.result.current.threads.some(({ id }) => id === "post-archived-unknown")).toBe(false)

    // If a verified in-window thread becomes archived in canonical DB, selecting it must still verify fail-closed.
    await act(async () => {
      patchCanonicalCommunityChannel(queryClient, "post-1", (row) => ({ ...row, archived: true }), ["archived"])
    })
    apiFetchMock.mockResolvedValueOnce(negativeRetainedEnvelope("genuine-negative", { baseIds: ["post-2"] }))
    retainId = "post-1"
    rendered.rerender()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(3))
    expect(fetchCallUrl(2).searchParams.get("retainId")).toBe("post-1")
    await waitFor(() => expect(idsOf(rendered.result.current.threads)).toEqual(["post-2"]))
    expect(getMembership(registry, "post-1", "notify")).toBeUndefined()
    rendered.unmount()
  })

})
