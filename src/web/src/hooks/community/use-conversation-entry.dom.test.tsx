import "fake-indexeddb/auto"
import { MessageList } from "@/components/community/messages/list/message-list"
import { persistQueryClientRestore } from "@tanstack/react-query-persist-client"
import { createCommunityRestorePersister, createIdbPersister, clearPersistedCache, PERSIST_MAX_AGE_MS, shouldDehydrateCommunityQuery } from "@/lib/query-persister"
import { discardCommunityRestoreReplacements, restoreCommunityCollections, publishCommunityForumFeed } from "@/lib/community-db/sync"
import { channelResourceFixture, messageResourceFixture, forumFeedScenarioFixture } from "@/test/community-resource-fixtures"
import { forumFeedWindow, normalizeThreadResources } from "@/lib/community/channels/forum-feed-window"
import { CommunityChannelResourceSchema, CommunityResourceProfileSchema } from "@alook/shared"
import { conversationEntryFromChannel, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { resourceBundleFixture, fullResourceBundleFixture, serverResourceFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, type PropsWithChildren } from "react"
import { dehydrate, IsRestoringProvider, QueryClientProvider, QueryObserver } from "@tanstack/react-query"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { conversationEntryFixture as fixture, dmConversationEntryFixture, forumConversationEntryFixture, conversationEntryTarget as target } from "@/test/conversation-entry-fixtures"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken, publishCommunityResourceBundle, publishCommunityMessages, ingestMessages, ingestReadStateSnapshot, publishAccountAttentionSnapshot } from "@/lib/community-db/sync"
import { conversationEntryOptions, currentConversationReadState, publishConversationEntry } from "@/lib/community/navigation/conversation-entry"
import { communityKeys } from "@/lib/query-keys"
import { ConversationReadTimeoutError } from "@/lib/community/navigation/conversation-read"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { appendContiguousTailMessageToWindow, isMessageWindowRetained, reconcileWindow } from "@/lib/community/messages/message-reconcile"
import { useConversationEntry, useConversationResource } from "./use-conversation-entry"
import { useChannelMetadata } from "./use-channel-metadata"
import { useDmMessages, useMessages } from "./use-messages"
import { useSendDmMessage, useSendMessage } from "./mutations/messages"
import { handleMessageCreate } from "@/lib/community/ws/message-events"
import type { CommunityWsHandlerContext } from "@/lib/community/ws/handler-context"
import { useForumFeed } from "./use-forum-feed"
import { useMessageListController } from "@/components/community/messages/list/message-list-controller"
import { installMessageScrollFixture, restoreMessageScrollFixture, resize } from "@/test/message-scroll-fixture"
import { renderMessageListRow } from "@/components/community/messages/list/message-list-row"
import { confirmReadSurface, disposeReadCoordinator, getReadCoordinator, registerReadSurface, releaseReadSurface, submitReadIntentGeneration } from "./read-coordinator"
import { disposeAccountReadStateReconciliation } from "@/lib/community/ws/read-state-reconciliation"
import { PERSIST_BUSTER, readCommunityRestoredCollections } from "@/lib/query-persister"
import { restoreConversationDisplayWindows } from "@/lib/community/navigation/restored-conversation-window"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"

const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async (original) => ({ ...await original<typeof import("@/lib/api/client")>(), apiFetch: (...args: unknown[]) => load(...args) }))
beforeEach(() => { load.mockReset() })

type EntryPacket = ReturnType<typeof fixture>
type QueryOwner = Awaited<ReturnType<typeof createCommunityQueryOwner>>
type SetupOwner = Awaited<ReturnType<typeof setup>>
type WindowCache = {
  pages: Array<{ messages: Array<{ id: string; seq?: number }>; hasMoreNewer?: boolean; newestCursor?: string }>
  pageParams: unknown[]
}
type ResourceTarget = {
  channelId: string
  serverId: string | null
  anchorMessageId?: string | null
  newAfterSeq?: number | null
}

const ts = (sec: number) => new Date(Date.UTC(2026, 9, 1, 0, 0, sec)).toISOString()
const channelMsg = (
  id: string,
  seq: number,
  authorId: string,
  content: string,
  sec = seq,
  extra: Record<string, unknown> = {},
) => messageResourceFixture({ id, channelId: "c1", seq, authorId, content, createdAt: ts(sec), ...extra })
const makeMsg = <T extends Record<string, unknown>, O extends Record<string, unknown> = Record<never, never>>(
  base: T,
  seq: number,
  overrides?: O,
): T & O => ({ ...base, id: `m${seq}`, seq, createdAt: ts(seq), ...(overrides ?? ({} as O)) })
const makeSeqMessages = <T extends Record<string, unknown>>(
  base: T,
  startSeq: number,
  count: number,
  overrides: Record<string, unknown> = {},
): T[] => Array.from({ length: count }, (_, i) => makeMsg(base, startSeq + i, overrides))
const readPtr = (seq: number, lastReadAt = ts(seq)) =>
  ({ channelId: "c1", lastReadMessageId: `m${seq}`, lastReadSeq: seq, lastReadAt })
const newTarget = (afterSeq: number, targetSeq: number | null, authorId = "peer") => ({
  afterSeq,
  target: targetSeq == null ? null : { id: `m${targetSeq}`, channelId: "c1", seq: targetSeq, authorId },
})
const TAIL_SELECTION = Object.freeze({ reason: "tail" as const, anchorMessageId: null })
const closedPage = (latestSeq: number, extra: Record<string, unknown> = {}) =>
  ({ olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq, ...extra })
const ingestRead = (registry: QueryOwner["registry"], revision: number, seq: number, lastReadAt = ts(seq)) =>
  ingestReadStateSnapshot(registry, { revision, readStates: [readPtr(seq, lastReadAt)] })

function makeTail(opts: {
  kind?: "channel" | "dm"
  range?: [number, number]
  seqs?: number[]
  authorId?: string
  readSeq?: number
  readAt?: string
  rev?: number
  boundary?: [number, number | null]
  latestSeq?: number
  page?: Partial<EntryPacket["page"]>
  viewerProfile?: boolean
  count?: number
} = {}): EntryPacket {
  const packet = opts.kind === "dm" ? dmConversationEntryFixture() : fixture()
  const baseMessage = packet.messages[0]
  const authorOverride = opts.authorId ? { authorId: opts.authorId } : {}
  if (opts.range) {
    packet.messages = makeSeqMessages(baseMessage, opts.range[0], opts.range[1], authorOverride)
  } else if (opts.seqs) {
    packet.messages = opts.seqs.map((seq) => makeMsg(baseMessage, seq, authorOverride))
  }
  if (opts.viewerProfile) {
    packet.profiles = [...packet.profiles, profileResourceFixture({ id: "viewer", name: "Viewer" })]
  }
  if (opts.readSeq !== undefined) {
    packet.readState = readPtr(opts.readSeq, opts.readAt)
  }
  if (opts.rev !== undefined) {
    packet.readStateRevision = opts.rev
  }
  packet.selection = { ...TAIL_SELECTION }
  if (opts.boundary) {
    packet.newBoundary = newTarget(opts.boundary[0], opts.boundary[1])
  }
  if (opts.latestSeq !== undefined) {
    packet.page = closedPage(opts.latestSeq, opts.page)
  } else if (opts.page) {
    packet.page = { ...packet.page, ...opts.page }
  }
  if (opts.count !== undefined) {
    packet.channel.messageCount = opts.count
    if (packet.messages.length > 0) {
      packet.channel.lastMessageAt = packet.messages.at(-1)!.createdAt
    }
  }
  return packet
}

function holdLoad<T = EntryPacket>() {
  const held = deferred<T>()
  load.mockReturnValue(held.promise)
  return held
}

const removeEntries = (client: QueryOwner["client"], channelId = "c1") =>
  client.removeQueries({ queryKey: communityKeys.conversationEntries(channelId) })

const entryCallCount = () => load.mock.calls.filter(([url]) => String(url).includes("entry=1")).length

const publishBundle = (
  client: QueryOwner["client"],
  bundle: Parameters<typeof publishCommunityResourceBundle>[1],
) => publishCommunityResourceBundle(client, bundle, { token: captureCommunityLiveSnapshotToken(client) })

function makeThreadPacket(parentType: "text" | "forum" = "text") {
  const value = fixture()
  value.channel = { ...value.channel, type: "thread", parentChannelId: "parent", parentMessageId: "opener" }
  value.parent = { ...fixture().channel, id: "parent", type: parentType }
  value.surfaceReceipt = { channelId: "c1", surfaceKind: "thread" }
  return value
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

async function setup() {
  const owner = await createCommunityQueryOwner()
  const wrapper = makeOwnerWrapper(owner)
  const publish = async (
    value = fixture(),
    destination: { channelId: string; serverId: string | null; anchorMessageId?: string | null } = target,
  ) => {
    const resource = await publishConversationEntry(owner.client, destination, value, {
      token: captureCommunityLiveSnapshotToken(owner.client, destination.channelId),
    })
    owner.client.setQueryData(conversationEntryOptions(owner.client, destination).queryKey, resource)
    return resource
  }
  return { ...owner, wrapper, publish }
}

async function persistAndColdRestoreOwner(
  account: string,
  source: QueryOwner,
  writer: ReturnType<typeof createIdbPersister>,
  reader: ReturnType<typeof createIdbPersister>,
) {
  await writer.persistClient({
    timestamp: Date.now(),
    buster: PERSIST_BUSTER,
    clientState: dehydrate(source.client, { shouldDehydrateQuery: shouldDehydrateCommunityQuery }),
  })
  writer.stopPersisting()
  await source.registry.cleanup()
  source.client.clear()

  const next = await createCommunityQueryOwner(account)
  const restore = createCommunityRestorePersister(reader, account)
  await persistQueryClientRestore({
    queryClient: next.client,
    persister: restore.persister,
    buster: PERSIST_BUSTER,
    maxAge: PERSIST_MAX_AGE_MS,
  })
  const input = restore.takeCollections()
  await restoreCommunityCollections(next.registry, input)
  next.registry.captureRestoredCollections(input)
  next.registry.runtime.ws.actions.activateProfileAccount(account)
  discardCommunityRestoreReplacements(next.registry)
  restoreConversationDisplayWindows(next.registry, input)
  return next
}

function makeOwnerWrapper(owner: QueryOwner) {
  return function OwnerWrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={owner.client}>
        <CommunityDbProvider registry={owner.registry}>{children}</CommunityDbProvider>
      </QueryClientProvider>
    )
  }
}

function makeNavWrapper(Owner: SetupOwner["wrapper"], initialHref: string | null, getActive?: () => boolean) {
  const navigation: { entryIntent: { href: string; resume?: boolean } | null } = {
    entryIntent: initialHref ? { href: initialHref } : null,
  }
  function Wrapper({ children }: PropsWithChildren) {
    const inner = getActive ? createElement(ConversationActivityContext, { value: getActive() }, children) : children
    return createElement(Owner, null, createElement(CommunityRouteContext, { value: { navigation } as never }, inner))
  }
  return { navigation, Wrapper }
}

function makeTwoMessageEntry(kind: "channel" | "dm" = "dm", rev?: number) {
  const entry = makeTail({ kind, viewerProfile: true, readSeq: 1, rev, latestSeq: 2, boundary: [1, 2] })
  entry.messages = [
    makeMsg(entry.messages[0], 1, { authorId: "viewer" }),
    makeMsg(entry.messages[0], 2, { authorId: "peer" }),
  ]
  return entry
}

async function withHeldChannelEntry<T extends EntryPacket>(
  base: T,
  run: (ctx: {
    owner: SetupOwner
    held: ReturnType<typeof deferred<T>>
    hook: ReturnType<typeof renderHook<ReturnType<typeof useMessages>, unknown>>
  }) => Promise<void>,
  beforeMount?: (owner: SetupOwner) => Promise<void> | void,
) {
  const owner = await setup()
  await owner.publish(base)
  if (beforeMount) await beforeMount(owner)
  removeEntries(owner.client)
  const held = holdLoad<T>()
  const hook = renderHook(() => useMessages("c1", { serverId: "s1", viewerUserId: "viewer" }), {
    wrapper: owner.wrapper,
  })
  try {
    await run({ owner, held, hook })
  } finally {
    hook.unmount()
    owner.client.clear()
  }
}

function mountWarmDmReentryRoute(owner: SetupOwner, viewerUserId?: string) {
  let showBody = true
  let body: ReturnType<typeof useDmMessages> | undefined
  const navigation = { entryIntent: { href: "/c/me/c1" } }
  function Body() {
    body = useDmMessages("c1", viewerUserId ? { viewerUserId } : undefined)
    return null
  }
  function Route() {
    useChannelMetadata(null, "c1")
    return showBody ? createElement(Body) : null
  }
  const tree = () => createElement(CommunityRouteContext, { value: { navigation } as never }, createElement(Route))
  const view = render(tree(), { wrapper: owner.wrapper })
  const nav = (show: boolean, href: string) => {
    showBody = show
    navigation.entryIntent = { href }
    view.rerender(tree())
  }
  return {
    view,
    get body() { return body },
    leave: () => nav(false, "/c/me"),
    reenter: () => nav(true, "/c/me/c1"),
  }
}

async function withWarmDmRoute<T extends EntryPacket>(
  initialEntry: T,
  viewerUserId: string | undefined,
  run: (ctx: { owner: SetupOwner; route: ReturnType<typeof mountWarmDmReentryRoute> }) => Promise<void>,
  leaveAfterM2 = false,
) {
  const owner = await setup()
  load.mockResolvedValue(initialEntry)
  const route = mountWarmDmReentryRoute(owner, viewerUserId)
  try {
    if (leaveAfterM2) {
      await waitFor(() => expect(route.body?.newBoundary?.target?.id).toBe("m2"))
      route.leave()
    }
    await run({ owner, route })
  } finally {
    route.view.unmount()
    owner.client.clear()
  }
}

const expectUnpinnedRefresh = () =>
  expect(new URL(load.mock.calls[1][0], "https://test.invalid").searchParams.has("newAfterSeq")).toBe(false)

function mountGatedRoute<T>(
  owner: SetupOwner,
  serverId: string | null,
  useBody: () => T,
  wrapTree?: (node: ReturnType<typeof createElement>) => ReturnType<typeof createElement>,
) {
  let body: T | undefined
  function Body() {
    body = useBody()
    return null
  }
  function Route() {
    const metadata = useChannelMetadata(serverId, "c1")
    return metadata.canRead ? createElement(Body) : null
  }
  const tree = () => (wrapTree ? wrapTree(createElement(Route)) : createElement(Route))
  const view = render(tree(), { wrapper: owner.wrapper })
  return { view, get body() { return body }, rerender: () => view.rerender(tree()) }
}

async function publishUnreadAttentionScope(
  client: QueryOwner["client"],
  lastUnreadSeq: number,
  opts: { channelId?: string; serverId?: string | null; ordinaryUnread?: boolean } = {},
) {
  const channelId = opts.channelId ?? "c1"
  await publishAccountAttentionSnapshot(client, {
    snapshot: {
      resources: resourceBundleFixture(),
      scopes: [{
        scopeId: channelId,
        channelId,
        serverId: opts.serverId !== undefined ? opts.serverId : "s1",
        ordinaryUnread: opts.ordinaryUnread ?? true,
        lastUnreadSeq,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
    },
    proof: { token: captureCommunityLiveSnapshotToken(client), signal: undefined },
  })
}

async function triggerHeldEntryRefresh<T>(owner: SetupOwner, expectedLoadCalls = 2) {
  const held = deferred<T>()
  load.mockReturnValue(held.promise)
  let refresh!: Promise<void>
  act(() => { refresh = owner.client.invalidateQueries({ queryKey: communityKeys.conversationEntries("c1") }) })
  await waitFor(() => expect(load).toHaveBeenCalledTimes(expectedLoadCalls))
  return {
    held,
    resolve: (value: T) => act(async () => {
      held.resolve(value)
      await refresh
    }),
    reject: (error: Error) => act(async () => {
      held.reject(error)
      await refresh.catch(() => undefined)
    }),
  }
}

function dispatchWsMessages(
  owner: Pick<SetupOwner, "registry" | "runtime">,
  scope: { kind: "channel"; id: string; serverId: string } | { kind: "dm"; id: string },
  messages: EntryPacket["messages"],
) {
  ingestMessages(owner.registry, scope.id, messages)
  for (const message of messages) {
    owner.runtime.messageStream.actions.dispatch(scope, { type: "wsMessage", message })
  }
}

function appendCanonicalTail(owner: SetupOwner, message: EntryPacket["messages"][number]) {
  ingestMessages(owner.registry, "c1", [message])
  expect(appendContiguousTailMessageToWindow(owner.client, "c1", message)).toBe(true)
}

function updateFirstWindowPage(
  client: QueryOwner["client"],
  windowKey: readonly unknown[],
  updater: (page: WindowCache["pages"][0]) => WindowCache["pages"][0],
) {
  client.setQueryData(windowKey, (cache: WindowCache | undefined) =>
    cache ? { ...cache, pages: [updater(cache.pages[0]!), ...cache.pages.slice(1)] } : cache,
  )
}

type ColdRestoreCtx = {
  account: string
  source: QueryOwner
  writer: ReturnType<typeof createIdbPersister>
  reader: ReturnType<typeof createIdbPersister>
}

async function withColdRestoreEnv(prefix: string, run: (ctx: ColdRestoreCtx) => Promise<void>) {
  const account = `${prefix}-${crypto.randomUUID()}`
  const source = await createCommunityQueryOwner(account)
  const writer = createIdbPersister(account)
  const reader = createIdbPersister(account)
  try {
    await run({ account, source, writer, reader })
  } finally {
    writer.stopPersisting()
    reader.stopPersisting()
    await clearPersistedCache(account)
  }
}

async function seedTwoMessageColdOwner(
  source: QueryOwner,
  account: string,
  kind: "channel" | "dm",
  authorForSeq: (seq: number) => string,
) {
  const base = kind === "dm" ? dmConversationEntryFixture() : fixture()
  base.viewerId = account
  base.channel = { ...base.channel, creatorId: account }
  base.profiles = [...base.profiles, profileResourceFixture({ id: account, name: "Viewer" })]
  base.messages = [1, 2].map((seq) =>
    makeMsg(base.messages[0], seq, { authorId: authorForSeq(seq), content: `Initial ${seq}` }),
  )
  base.page = closedPage(2)
  if (kind === "channel") {
    await writeCommunityCollectionChanges(source.registry, "servers", [
      serverResourceFixture({ id: "s1", ownerId: account }),
    ])
  }
  await seedConversationEntry(source.client, base)
  return base
}

async function withRestoredHook<THook, TEntry>(
  ctx: ColdRestoreCtx,
  useHook: () => THook,
  run: (res: {
    hook: ReturnType<typeof renderHook<THook, unknown>>
    held: ReturnType<typeof deferred<TEntry>>
  }) => Promise<void>,
) {
  const next = await persistAndColdRestoreOwner(ctx.account, ctx.source, ctx.writer, ctx.reader)
  const held = deferred<TEntry>()
  load.mockReturnValue(held.promise)
  const hook = renderHook(useHook, { wrapper: makeOwnerWrapper(next) })
  try {
    await run({ hook, held })
  } finally {
    hook.unmount()
    await next.registry.cleanup()
    next.client.clear()
  }
}

type TrackedResource<T extends ResourceTarget> = {
  hook: ReturnType<typeof renderHook<ReturnType<typeof useConversationResource>, { targetProp: T }>>
  readonly renders: number
}

async function withTrackedResource<TTarget extends ResourceTarget>(
  owner: SetupOwner,
  initialTarget: TTarget,
  run: (tracked: TrackedResource<TTarget>) => Promise<void>,
  onRender?: (value: ReturnType<typeof useConversationResource>) => void,
) {
  let renders = 0
  const hook = renderHook(
    ({ targetProp }: { targetProp: TTarget }) => {
      renders += 1
      const value = useConversationResource(targetProp, null, "metadata", false)
      onRender?.(value)
      return value
    },
    { initialProps: { targetProp: initialTarget }, wrapper: owner.wrapper },
  )
  try {
    await waitFor(() => expect(hook.result.current.displayWindowReady).toBe(true))
    await run({ hook, get renders() { return renders } })
  } finally {
    hook.unmount()
  }
}

describe("conversation entry selection", () => {
  it.each(["row", "clock only"] as const)("keeps a restored display stable with a %s read snapshot while entry is held", async pointer => {
    const { client, registry, wrapper, publish } = await setup()
    const packet = fixture()
    await publish(packet)
    if (pointer === "clock only") {
      await writeCommunityCollectionChanges(registry, "readStates", [], ["c1"])
      await writeCommunityCollectionChanges(registry, "readStateClock", [{ id: "account", revision: 4 }])
      expect(currentConversationReadState(client, "c1")).toMatchObject({ lastReadSeq: 0, observedRevision: 4 })
    }
    const restored = readCommunityRestoredCollections({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(client) }, "viewer")
    client.removeQueries({ queryKey: communityKeys.channelMessages("c1") })
    removeEntries(client)
    restoreConversationDisplayWindows(registry, restored)
    const held = holdLoad<typeof packet>()
    const hook = renderHook(() => useMessages("c1", { serverId: "s1" }), { wrapper })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"])
    expect(hook.result.current.initialPositionKnown).toBe(false)
    expect(hook.result.current.readSnapshotFetching).toBe(true)
    if (pointer === "clock only") packet.newBoundary = newTarget(0, 1)
    await act(async () => held.resolve(packet))
    await waitFor(() => expect(hook.result.current.initialPositionKnown).toBe(true))
    expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"])
    expect(hook.result.current.readSnapshotFetching).toBe(false)
    expect(entryCallCount()).toBe(1)
  })

  it.each([
    { kind: "text", useSurface: function useText() { return useMessages("c1", { serverId: "s1" }) } },
    { kind: "dm", useSurface: function useDm() { return useDmMessages("c1") } },
  ])("keeps a qualified local $kind window readable before this document confirms its account", async ({ kind, useSurface }) => {
    const { registry, client, wrapper, publish } = await setup()
    const value = kind === "dm" ? dmConversationEntryFixture() : fixture()
    const destination = { channelId: "c1", serverId: value.channel.serverId }
    const resource = await publish(value, destination)
    registry.bindAuthentication(() => undefined, async () => {})
    const local = renderHook(useSurface, { wrapper })
    await waitFor(() => expect(local.result.current.messages.map(message => message.id)).toEqual(["m1"]))
    expect(local.result.current.navigationBlocked).toBe(false)
    expect(client.getQueryData(resource.windowKey)).toBeDefined()
    expect(() => registry.assertOnlineAccount()).toThrow(expect.objectContaining({ name: "AbortError" }))
    await expect(
      client.query({ ...conversationEntryOptions(client, destination), staleTime: 0, retry: false }),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(local.result.current.messages.map(message => message.id)).toEqual(["m1"])
  })

  it("waits for a refreshing warm null boundary and preserves the captured cutoff across ACK", async () => {
    const owner = await setup()
    const old = fixture()
    const resource = await owner.publish(old)
    owner.client.setQueryData(conversationEntryOptions(owner.client, target).queryKey, resource, {
      updatedAt: Date.now() - 6000,
    })
    const held = holdLoad()
    const hook = renderHook(() => useMessages("c1", { serverId: "s1" }), { wrapper: owner.wrapper })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"])
    expect(hook.result.current.newBoundary).toBeUndefined()
    expect(new URL(load.mock.calls[0][0], "https://test.invalid").searchParams.get("newAfterSeq")).toBe("1")
    const fresh = makeTail({ seqs: [1, 2], page: { latestSeq: 2 }, readSeq: 2, rev: 5, boundary: [1, 2] })
    await act(async () => held.resolve(fresh))
    await waitFor(() => expect(hook.result.current.newBoundary?.target?.id).toBe("m2"))
    await act(async () => ingestRead(owner.registry, 6, 3))
    expect(hook.result.current.newBoundary).toEqual(fresh.newBoundary)
    expect(entryCallCount()).toBe(1)
    hook.unmount()
    owner.client.clear()
  })

  it("offers entry Retry after warm New metadata fails while leaving the current messages readable", async () => {
    const owner = await setup()
    const packet = fixture()
    const resource = await owner.publish(packet)
    owner.client.setQueryData(conversationEntryOptions(owner.client, target).queryKey, resource, {
      updatedAt: Date.now() - 6000,
    })
    load.mockRejectedValueOnce(new ConversationReadTimeoutError()).mockResolvedValue(packet)
    const hook = renderHook(() => useMessages("c1", { serverId: "s1" }), { wrapper: owner.wrapper })
    await waitFor(() => expect(hook.result.current.targetLoadError).toBeInstanceOf(ConversationReadTimeoutError))
    expect(hook.result.current.initialDisplayReady).toBe(true)
    expect(hook.result.current.newBoundary).toBeUndefined()
    act(() => hook.result.current.retryInitialLoad())
    await waitFor(() => expect(hook.result.current.newBoundary).toEqual({ afterSeq: 1, target: null }))
    expect(hook.result.current.targetLoadError).toBeNull()
    expect(entryCallCount()).toBe(2)
    hook.unmount()
    owner.client.clear()
  })

  it("keeps takeover on its original entry and retires that selection on a fresh navigation", async () => {
    const { client, wrapper: Owner, publish, registry } = await setup()
    const old = fixture()
    const original = await publish(old)
    const fresh = makeTail({ seqs: [2], readSeq: 2, rev: 5, boundary: [2, null], page: { latestSeq: 2 } })
    ingestRead(registry, 5, 2)
    removeEntries(client)
    const held = deferred<EntryPacket>()
    load.mockImplementation((url: string) =>
      url.includes("entry=1")
        ? held.promise
        : Promise.resolve({ ...old.page, messages: old.messages, profiles: old.profiles }),
    )
    const { navigation, Wrapper } = makeNavWrapper(Owner, "/c/channels/s1/c1")
    const hook = renderHook(() => useConversationEntry(target), { wrapper: Wrapper })
    const retained = hook.result.current.window
    const oldTakeover = hook.result.current.retainWindow
    act(() => {
      oldTakeover()
      oldTakeover()
    })
    await act(async () => held.resolve(fresh))
    await waitFor(() => expect(hook.result.current.targetCovered).toBe(true))
    expect(hook.result.current.window).toBe(retained)
    expect(hook.result.current.window?.key).toEqual(original.windowKey)
    navigation.entryIntent = { href: "/c/channels/s1/c1" }
    hook.rerender()
    expect(hook.result.current.window?.initial).toEqual({ mode: "newest" })
    act(oldTakeover)
    expect(hook.result.current.window?.initial).toEqual({ mode: "newest" })
    await act(async () => registry.runtime.ws.actions.revokeChannelAccess("s1", "c1"))
    act(() => hook.result.current.retainWindow())
    expect(hook.result.current.window).toBeNull()
    expect(hook.result.current.canRead).toBe(false)
    hook.unmount()
  })

  it("ignores actual reconnect helper cache keys when the original entry hook consumes a complete warm window", async () => {
    const { client, wrapper, publish } = await setup()
    const value = fixture()
    const resource = await publish(value)
    const observer = new QueryObserver(client, { queryKey: resource.windowKey, queryFn: async () => client.getQueryData(resource.windowKey), staleTime: Infinity })
    const stop = observer.subscribe(() => undefined)
    const repairPage = { profiles: value.profiles, messages: value.messages, ...value.page }
    const held = deferred<typeof repairPage>()
    load.mockReturnValue(held.promise)
    const repair = reconcileWindow(client, { kind: "channel", scopeId: "c1", serverId: "s1" }, resource.windowKey, 1)
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(client.getQueryData([...resource.windowKey, "reconcile-target"])).toBe(1)
    const reads = load.mock.calls.length
    const hook = renderHook(() => ({ entry: useConversationEntry(target), surface: useMessages("c1", { serverId: "s1" }) }), { wrapper })
    await waitFor(() => expect(hook.result.current.surface.messages.map(message => message.id)).toEqual(["m1"]))
    expect(hook.result.current.surface.navigationBlocked).toBe(false)
    expect(hook.result.current.entry.window).not.toBeNull()
    expect(load).toHaveBeenCalledTimes(reads)
    await act(async () => { held.resolve(repairPage); await repair })
    expect(client.getQueryData([...resource.windowKey, "reconcile"])).toEqual({ latestSeq: 1 })
    expect(hook.result.current.surface.navigationBlocked).toBe(false)
    expect(load).toHaveBeenCalledTimes(reads)
    hook.unmount()
    stop()
  })

  it("keeps a complete current window usable when an unselected old anchor has no author", async () => {
    const { client, wrapper, registry, publish } = await setup()
    const value = fixture()
    value.selection = { reason: "tail", anchorMessageId: null }
    const current = await publish(value)
    const old = { ...value.messages[0], id: "old-message", authorId: "old-author", seq: 0 }
    await publishCommunityMessages(client, { channelId: "c1", messages: [old], profiles: [profileResourceFixture({ id: "old-author", name: "Old Author" })], proof: { token: captureCommunityLiveSnapshotToken(client, "c1") } })
    const oldKey = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: old.id })
    const oldWindow = { pages: [{ ...value.page, messages: [{ id: old.id, seq: old.seq }] }], pageParams: [{ mode: "anchor", anchor: old.id }] }
    client.setQueryData(oldKey, oldWindow)
    registry.collections.profiles.utils.writeDelete("old-author")
    load.mockReturnValue(new Promise(() => {}))
    const hook = renderHook(() => ({ metadata: useChannelMetadata("s1", "c1"), surface: useMessages("c1", { serverId: "s1" }) }), { wrapper })
    await waitFor(() => expect(hook.result.current.metadata.windowReady).toBe(true))
    expect(hook.result.current.surface.navigationBlocked).toBe(false)
    expect(hook.result.current.surface.messages.map(message => message.id)).toEqual(["m1"])
    expect(client.getQueryData(oldKey)).toBe(oldWindow)
    expect(client.getQueryData(current.windowKey)).toBeDefined()
    expect(registry.collections.messages.get(old.id)).toMatchObject({ authorId: "old-author" })
    expect(registry.collections.profiles.has("old-author")).toBe(false)
    expect(load).not.toHaveBeenCalled()
    hook.unmount()
  })

  it("repairs the current missing author even when an unselected old anchor has no body", async () => {
    const { client, wrapper, registry, publish } = await setup()
    const value = fixture()
    value.selection = { reason: "tail", anchorMessageId: null }
    await publish(value)
    const oldKey = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "missing-old-body" })
    const oldWindow = { pages: [{ ...value.page, messages: [{ id: "missing-old-body", seq: 0 }] }], pageParams: [{ mode: "anchor", anchor: "missing-old-body" }] }
    client.setQueryData(oldKey, oldWindow)
    const held = holdLoad<typeof value>()
    const hook = renderHook(() => ({ metadata: useChannelMetadata("s1", "c1"), surface: useMessages("c1", { serverId: "s1" }) }), { wrapper })
    await waitFor(() => expect(hook.result.current.metadata.windowReady).toBe(true))
    expect(load).not.toHaveBeenCalled()
    await act(async () => { registry.collections.profiles.utils.writeDelete("peer") })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(hook.result.current.metadata.windowReady).toBe(false)
    expect(hook.result.current.surface.navigationBlocked).toBe(true)
    await act(async () => held.resolve(value))
    await waitFor(() => expect(hook.result.current.metadata.windowReady).toBe(true))
    expect(hook.result.current.surface.navigationBlocked).toBe(false)
    expect(client.getQueryData(oldKey)).toBe(oldWindow)
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
  })

  it.each(["messages-shape", "missing-author", "forum-shape"])("rereads an incomplete cached dependency through ordinary entry ($0)", async defect => {
    const { client, wrapper, registry, publish } = await setup()
    const value = defect === "forum-shape" ? forumConversationEntryFixture() : fixture()
    const destination = { channelId: "c1", serverId: value.channel.serverId }
    const resource = await publish(value, destination)
    if (defect === "messages-shape") {
      client.setQueryData(resource.windowKey, { pages: [{ messages: 42 }], pageParams: [{ mode: "newest" }] })
    }
    if (defect === "forum-shape") {
      client.setQueryData(communityKeys.forumFeed("c1", null), { pages: [{ threads: 42 }], pageParams: [null] })
    }
    if (defect === "missing-author") registry.collections.profiles.utils.writeDelete(value.messages[0].authorId)
    const held = holdLoad<typeof value>()
    const hook = renderHook(() => useChannelMetadata(destination.serverId, "c1"), { wrapper })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(hook.result.current.canRead).toBe(true)
    expect(hook.result.current.windowReady).toBe(false)
    await act(async () => held.resolve(value))
    await waitFor(() => expect(hook.result.current.windowReady).toBe(true))
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
  })

  it.each([
    { kind: "text", useSurface: function useText() { return useMessages("c1", { serverId: "s1" }) } },
    { kind: "dm", useSurface: function useDm() { return useDmMessages("c1") } },
  ])("keeps current $kind permission separate from a missing owned entry window", async ({ kind, useSurface }) => {
    const { client, wrapper } = await setup()
    const value = kind === "dm" ? dmConversationEntryFixture() : fixture()
    await publishCommunityResourceBundle(client, fullResourceBundleFixture(value.viewerId,
      value.channel.serverId ? [serverResourceFixture({ id: value.channel.serverId, ownerId: value.viewerId })] : [],
      [value.channel], [], value.peer ? [value.peer] : []), { token: captureCommunityLiveSnapshotToken(client) })
    const held = holdLoad<typeof value>()
    const hook = renderHook(() => ({ metadata: useChannelMetadata(value.channel.serverId, "c1"),
      messages: useSurface() }), { wrapper })
    await waitFor(() => expect(hook.result.current.metadata.canRead).toBe(true))
    expect(hook.result.current.metadata.data?.id).toBe("c1")
    expect(hook.result.current.metadata.windowReady).toBe(false)
    expect(hook.result.current.messages.navigationBlocked).toBe(true)
    expect(hook.result.current.messages.messages).toEqual([])
    expect(load).toHaveBeenCalledOnce()
    await act(async () => held.resolve(value))
    await waitFor(() => expect(hook.result.current.metadata.windowReady).toBe(true))
    await waitFor(() => expect(hook.result.current.messages.navigationBlocked).toBe(false))
    await waitFor(() => expect(hook.result.current.messages.messages[0]?.id).toBe("m1"))
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
  })

  it("offers the existing retry after a scope-only entry window fails, while retaining identity", async () => {
    const { client, wrapper } = await setup()
    const value = dmConversationEntryFixture()
    await publishCommunityResourceBundle(client, fullResourceBundleFixture(value.viewerId, [], [value.channel], [], [value.peer!]),
      { token: captureCommunityLiveSnapshotToken(client) })
    load.mockRejectedValue(new ConversationReadTimeoutError())
    const hook = renderHook(() => ({ metadata: useChannelMetadata(null, "c1"), messages: useDmMessages("c1") }), { wrapper })
    await waitFor(() => expect(hook.result.current.metadata.status).toBe("retryable-error"))
    expect(hook.result.current.metadata.canRead).toBe(true)
    expect(hook.result.current.metadata.data?.id).toBe("c1")
    expect(hook.result.current.metadata.windowReady).toBe(false)
    expect(hook.result.current.messages.navigationBlocked).toBe(true)
    load.mockResolvedValue(value)
    await act(async () => { await hook.result.current.metadata.retry() })
    await waitFor(() => expect(hook.result.current.metadata.windowReady).toBe(true))
    expect(hook.result.current.metadata.status).toBe("readable")
    expect(load).toHaveBeenCalledTimes(2)
    hook.unmount()
  })

  it.each([
    { kind: "text", useSurface: function useText() { return useMessages("c1", { serverId: "s1" }) } },
    { kind: "dm", useSurface: function useDm() { return useDmMessages("c1") } },
    { kind: "forum", useSurface: function useForum() { return useForumFeed("s1", "c1") } },
    { kind: "thread", useSurface: function useThread() { return useMessages("c1", { serverId: "s1" }) } },
  ] as const)("presents the qualified $kind cache while the missing entry is actually pending", async ({ kind, useSurface }) => {
    const { client, wrapper, publish } = await setup()
    const value =
      kind === "dm"
        ? dmConversationEntryFixture()
        : kind === "forum"
          ? forumConversationEntryFixture()
          : kind === "thread"
            ? makeThreadPacket("text")
            : fixture()
    const destination = { channelId: "c1", serverId: value.channel.serverId }
    await publish(value, destination)
    client.removeQueries({ queryKey: communityKeys.conversationEntries("c1") })
    const held = holdLoad<typeof value>()
    const hook = renderHook(() => ({
      metadata: useChannelMetadata(destination.serverId, "c1"),
      surface: useSurface(),
    }), { wrapper })
    await waitFor(() => {
      const requested = load.mock.calls.some(([url]) =>
        String(url).startsWith("/api/community/channels/c1/messages?entry=1&"),
      )
      expect(requested).toBe(true)
    })
    expect(hook.result.current.metadata.canRead).toBe(true)
    expect(hook.result.current.metadata.windowReady).toBe(true)
    expect(hook.result.current.metadata.data?.id).toBe("c1")
    expect(hook.result.current.metadata.isFetching).toBe(true)
    if ("messages" in hook.result.current.surface) {
      await waitFor(() =>
        expect(hook.result.current.surface).toMatchObject({
          isLoading: false,
          messages: [expect.objectContaining({ id: "m1", content: "Body" })],
        }),
      )
    } else {
      await waitFor(() => {
        const surface = hook.result.current.surface
        expect("posts" in surface ? surface.posts.map(post => post.id) : []).toEqual(["t1"])
      })
    }
    hook.unmount()
  })

  it("does not block a valid cached empty window on missing entry data", async () => {
    const { client, wrapper, publish } = await setup()
    const value = makeTail({ seqs: [], boundary: [0, null], latestSeq: 0 })
    value.readState = { channelId: "c1", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
    await publish(value)
    removeEntries(client)
    load.mockReturnValue(new Promise(() => {}))
    const hook = renderHook(() => useMessages("c1", { serverId: "s1" }), { wrapper })
    await waitFor(() => expect(hook.result.current.isLoading).toBe(false))
    expect(hook.result.current.messages).toEqual([])
    expect(hook.result.current.initialPositionKnown).toBe(true)
    expect(hook.result.current.positionDataState).toBe("empty")
    expect(hook.result.current.navigationBlocked).toBe(false)
    expect(hook.result.current.isFetching).toBe(true)
    hook.unmount()
  })

  it("keeps the current qualified cache while another server retires old entry proofs", async () => {
    const { wrapper, publish, registry } = await setup()
    await publish()
    const held = deferred<ReturnType<typeof fixture>>()
    load.mockReturnValue(held.promise)
    const hook = renderHook(() => useMessages("c1", { serverId: "s1" }), { wrapper })
    await waitFor(() => expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"]))
    await act(async () => registry.runtime.ws.actions.revokeServerAccess("unrelated"))
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(hook.result.current.entryCanRead).toBe(true)
    expect(hook.result.current.isLoading).toBe(false)
    expect(hook.result.current.messages[0]?.content).toBe("Body")
    expect(hook.result.current.initialPositionKnown).toBe(true)
    expect(hook.result.current.readSnapshot?.lastReadMessageId).toBe("m1")
    hook.unmount()
  })

  it("retains a parent's window and NEW through background and semantic resume, while a fresh entry reselects", async () => {
    const { wrapper: Owner, publish, registry } = await setup()
    const value = fixture()
    value.messages.push(makeMsg(value.messages[0], 2, { content: "Second" }))
    value.page.latestSeq = 2
    value.newBoundary = newTarget(1, 2)
    await publish(value)
    let active = true
    const { navigation, Wrapper } = makeNavWrapper(Owner, "/c/channels/s1/c1", () => active)
    const hook = renderHook(() => useConversationEntry(target), { wrapper: Wrapper })
    const original = hook.result.current.window
    expect(original).not.toBeNull()
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1")
    active = false
    navigation.entryIntent = { href: "/c/channels/s1/child" }
    hook.rerender()
    await act(async () => ingestRead(registry, 5, 2, "later"))
    expect(hook.result.current.window).toBe(original)
    active = true
    navigation.entryIntent = { href: "/c/channels/s1/c1", resume: true }
    hook.rerender()
    expect(hook.result.current.window).toBe(original)
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1")
    load.mockResolvedValue({
      ...value,
      readState: { ...value.readState, lastReadMessageId: "m2", lastReadSeq: 2 },
      readStateRevision: 5,
      newBoundary: newTarget(2, null),
    })
    navigation.entryIntent = { href: "/c/channels/s1/c1" }
    hook.rerender()
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m2")
    expect(load).toHaveBeenCalledOnce()
  })

  it("shares one returned-DM read between metadata and the subsequently mounted body", async () => {
    const owner = await setup()
    const dmTarget = { channelId: "c1", serverId: null }
    await owner.publish(dmConversationEntryFixture(), dmTarget)
    ingestRead(owner.registry, 6, 2, "later")
    const next = makeTail({ kind: "dm", seqs: [2], readSeq: 2, rev: 6, boundary: [2, null], page: { latestSeq: 2 } })
    load.mockResolvedValue(next)
    const navigation = { entryIntent: { href: "/c/me/c1" } }
    const route = mountGatedRoute(owner, null, () => useDmMessages("c1"), (node) =>
      createElement(CommunityRouteContext, { value: { navigation } as never }, node),
    )
    await waitFor(() => expect(route.body?.messages.map(message => message.id)).toContain("m2"))
    expect(load).toHaveBeenCalledOnce()
    route.view.unmount()
  })

  it("joins the held cold child entry when sidebar scope publishes before the body", async () => {
    const owner = await setup()
    const value = makeThreadPacket("forum")
    const held = holdLoad()
    const route = mountGatedRoute(owner, "s1", () => useMessages("c1", { serverId: "s1" }))
    try {
      await waitFor(() => expect(load).toHaveBeenCalledOnce())
      expect(route.body).toBeUndefined()
      await act(async () =>
        publishBundle(
          owner.client,
          fullResourceBundleFixture(
            "viewer",
            [serverResourceFixture({ id: "s1", ownerId: "viewer" })],
            [value.parent!, value.channel],
          ),
        ),
      )
      await waitFor(() => expect(route.body?.entryCanRead).toBe(true))
      expect(route.body?.navigationBlocked).toBe(true)
      expect(route.body?.messages).toEqual([])
      expect(load).toHaveBeenCalledOnce()
      await act(async () => held.resolve(value))
      await waitFor(() => expect(route.body?.messages.map(message => message.id)).toEqual(["m1"]))
      expect(route.body?.navigationBlocked).toBe(false)
      expect(load).toHaveBeenCalledOnce()
    } finally {
      route.view.unmount()
      owner.client.clear()
    }
  })

  it("captures a fresh DM cutoff after confirmed reading while metadata stays mounted", async () => {
    const old = makeTwoMessageEntry("dm")
    await withWarmDmRoute(old, undefined, async ({ owner, route }) => {
      const readState = readPtr(2, old.messages[1].createdAt)
      await act(async () => ingestReadStateSnapshot(owner.registry, { revision: 5, readStates: [readState] }))
      const fresh = { ...old, readState, readStateRevision: 5, newBoundary: newTarget(2, null) }
      load.mockResolvedValue(fresh)
      route.reenter()
      await waitFor(() => expect(route.body?.newBoundary).toEqual(fresh.newBoundary))
      expect(route.body?.readSnapshot?.lastReadSeq).toBe(2)
      expect(entryCallCount()).toBe(2)
    }, true)
  })

  it("shares the restored cutoff when metadata initializes before restored scope", async () => {
    const owner = await setup()
    let restoring = true
    const held = holdLoad()
    const route = mountGatedRoute(owner, "s1", () => useMessages("c1", { serverId: "s1" }), (node) =>
      createElement(IsRestoringProvider, { value: restoring }, node),
    )
    try {
      expect(load).not.toHaveBeenCalled()
      const value = fixture()
      const restored = await owner.publish(value)
      owner.client.setQueryData(conversationEntryOptions(owner.client, target).queryKey, restored, {
        updatedAt: Date.now() - 6000,
      })
      route.rerender()
      await waitFor(() => expect(route.body?.entryCanRead).toBe(true))
      expect(load).not.toHaveBeenCalled()
      restoring = false
      route.rerender()
      await waitFor(() => expect(load, JSON.stringify(load.mock.calls.map(([url]) => url))).toHaveBeenCalledOnce())
      await act(async () => held.resolve(value))
      await waitFor(() => expect(route.body?.isFetching).toBe(false))
      expect(load).toHaveBeenCalledOnce()
      expect(route.body?.newBoundary).toEqual(value.newBoundary)
    } finally {
      route.view.unmount()
      owner.client.clear()
    }
  })

  it("does not freeze a previous New target into a fresh DM while its metadata refresh is held", async () => {
    const old = makeTwoMessageEntry("dm")
    await withWarmDmRoute(old, undefined, async ({ owner, route }) => {
      const fresh = { ...old, readState: readPtr(2), readStateRevision: 5, newBoundary: newTarget(2, null) }
      const refresh = await triggerHeldEntryRefresh<typeof fresh>(owner)
      route.reenter()
      expect(route.body?.messages.map(message => message.id)).toEqual(["m1", "m2"])
      await refresh.resolve(fresh)
      await waitFor(() => expect(route.body?.isFetching).toBe(false))
      expect(route.body?.newBoundary).toEqual(fresh.newBoundary)
      expect(entryCallCount()).toBe(2)
    }, true)
  })

  it("shares one cold entry when metadata mounts the body after its real publication", async () => {
    const owner = await setup()
    load.mockResolvedValue(fixture())
    const route = mountGatedRoute(owner, "s1", () => useMessages("c1", { serverId: "s1" }))
    await waitFor(() => expect(route.body?.messages.map(message => message.id)).toEqual(["m1"]))
    expect(load).toHaveBeenCalledOnce()
    expect(route.body?.newBoundary).toEqual({ afterSeq: 1, target: null })
    route.view.unmount()
    owner.client.clear()
  })

  it("resolves a cold main window and freezes NEW from the single entry GET", async () => {
    const { wrapper } = await setup()
    const transport = holdLoad()
    const hook = renderHook(() => useConversationEntry(target), { wrapper })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(hook.result.current.isPending).toBe(true)
    expect(hook.result.current.snapshot).toBeNull()
    await act(async () => transport.resolve(fixture()))
    await waitFor(() => expect(hook.result.current.window).not.toBeNull())
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1")
    expect(hook.result.current.canRead).toBe(true)
    expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?entry=1&window=tail&includeRefs=1"])
    hook.unmount()
  })

  it("renders a warm covered window without GET and freezes the current document pointer", async () => {
    const { wrapper, publish, registry } = await setup()
    const value = fixture()
    value.messages.push(makeMsg(value.messages[0], 2, { content: "Second" }))
    value.page.latestSeq = 2
    value.newBoundary = newTarget(2, null)
    await publish(value)
    ingestRead(registry, 5, 2, "at")
    const hook = renderHook(() => useConversationEntry(target), { wrapper })
    expect(hook.result.current.window).not.toBeNull()
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m2")
    expect(hook.result.current.isPending).toBe(false)
    expect(load).not.toHaveBeenCalled()
    await act(async () => {
      ingestRead(registry, 6, 3, "later")
    })
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m2")
    expect(load).not.toHaveBeenCalled()
    hook.unmount()
  })

  it("keeps its selected window and NEW during a background timeout", async () => {
    const { wrapper, publish } = await setup()
    await publish()
    const hook = renderHook(() => useConversationEntry(target), { wrapper })
    const window = hook.result.current.window
    const transport = holdLoad()
    let refreshing!: Promise<unknown>
    await act(async () => { refreshing = hook.result.current.refetch({ cancelRefetch: false }); await Promise.resolve() })
    expect(hook.result.current.window).toBe(window)
    expect(hook.result.current.isPending).toBe(false)
    await act(async () => { transport.reject(new ConversationReadTimeoutError()); await refreshing })
    expect(hook.result.current.window).toBe(window)
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1")
    expect(hook.result.current.canRead).toBe(true)
    expect(hook.result.current.isPending).toBe(false)
    hook.unmount()
  })

  it("does not freeze an unqualified disk pointer", async () => {
    const { wrapper, client } = await setup()
    client.setQueryData(communityKeys.communityDbCollection("viewer", "readStates"), [{ channelId: "c1", lastReadMessageId: "old-disk-pointer", lastReadAt: "old", lastReadSeq: 100, observedRevision: 1 }])
    const transport = holdLoad()
    const hook = renderHook(() => useConversationEntry(target), { wrapper })
    expect(hook.result.current.snapshot).toBeNull()
    await act(async () => transport.resolve(fixture()))
    await waitFor(() => expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1"))
    hook.unmount()
  })

  it("loads one new entry when a newer current pointer is outside all cached windows", async () => {
    const { wrapper, publish, registry } = await setup()
    await publish()
    ingestRead(registry, 5, 2, "second")
    const transport = holdLoad()
    const hook = renderHook(() => useConversationEntry(target), { wrapper })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(hook.result.current.window).not.toBeNull()
    expect(hook.result.current.targetCovered).toBe(false)
    const next = makeTail({
      seqs: [2],
      readSeq: 2,
      readAt: "second",
      rev: 5,
      boundary: [2, null],
      page: { latestSeq: 2 },
    })
    next.messages[0] = { ...next.messages[0], content: "Second" }
    await act(async () => transport.resolve(next))
    await waitFor(() => expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m2"))
    expect(hook.result.current.window?.initial).toEqual({ mode: "newest" })
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
  })

  it("takes the current covered pointer for a new same-channel navigation while retaining the native resource", async () => {
    const { wrapper: Owner, publish, registry } = await setup()
    const packet = fixture()
    packet.messages.push(makeMsg(packet.messages[0], 2))
    packet.page.latestSeq = 2
    await publish(packet)
    const { navigation, Wrapper } = makeNavWrapper(Owner, null)
    const hook = renderHook(() => useConversationEntry(target), { wrapper: Wrapper })
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1")
    await act(async () => {
      ingestRead(registry, 5, 2, "later")
    })
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1")
    load.mockResolvedValue({
      ...packet,
      readState: { ...packet.readState, lastReadMessageId: "m2", lastReadSeq: 2 },
      readStateRevision: 5,
      newBoundary: newTarget(2, null),
    })
    navigation.entryIntent = { href: "/c/channels/s1/c1" }
    hook.rerender()
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m2")
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
  })

  it("withdraws a selected window immediately on target revocation", async () => {
    const { wrapper, publish, registry } = await setup()
    await publish()
    const hook = renderHook(() => useConversationEntry(target), { wrapper })
    expect(hook.result.current.canRead).toBe(true)
    await act(async () => { registry.runtime.ws.actions.revokeChannelAccess("s1", "c1") })
    expect(hook.result.current.canRead).toBe(false)
    expect(hook.result.current.window).toBeNull()
    expect(hook.result.current.denied).toBe(true)
    expect(load).not.toHaveBeenCalled()
    hook.unmount()
  })
  it("verifies a newly selected revoked target but does not retry a later access withdrawal", async () => {
    const { wrapper, registry } = await setup()
    const request = holdLoad()
    const hook = renderHook(({ selected }) => useConversationEntry(selected), {
      wrapper, initialProps: { selected: null as typeof target | null },
    })
    await act(async () => registry.runtime.ws.actions.revokeChannelAccess("s1", "c1"))
    hook.rerender({ selected: target })
    expect(hook.result.current.denied).toBe(false)
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    await act(async () => request.resolve(fixture()))
    await waitFor(() => expect(hook.result.current.canRead).toBe(true))
    await act(async () => registry.runtime.ws.actions.revokeChannelAccess("s1", "c1"))
    expect(hook.result.current.canRead).toBe(false)
    expect(hook.result.current.denied).toBe(true)
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
  })

  it("retires the old entry proof and refetches while qualifying the current canonical scope after registry registration changes", async () => {
    const { wrapper, publish, registry, client } = await setup()
    const original = await publish()
    const hook = renderHook(() => useConversationEntry({ ...target }), { wrapper })
    expect(hook.result.current.canRead).toBe(true)
    const invalidate = vi.spyOn(client, "invalidateQueries")
    const request = holdLoad()
    const unregister = registerCommunityDbRegistry(registry)
    let dispose!: () => void
    await act(async () => {
      unregister()
      dispose = registerCommunityDbRegistry(registry)
      hook.rerender()
    })
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    expect(invalidate).toHaveBeenCalledWith({ queryKey: conversationEntryOptions(client, { ...target, newAfterSeq: 1 }).queryKey, exact: true })
    expect(hook.result.current.canRead).toBe(true)
    expect(hook.result.current.scope?.proof.ownerGeneration).toBeGreaterThan(original.proof.ownerGeneration)
    expect(hook.result.current.resource).toBeUndefined()
    await act(async () => request.resolve(fixture()))
    await waitFor(() => expect(hook.result.current.canRead).toBe(true))
    expect(hook.result.current.resource?.proof.ownerGeneration).toBe(registry.runtime.lifecycle.get().generation)
    expect(hook.result.current.resource?.proof.ownerGeneration).toBeGreaterThan(original.proof.ownerGeneration)
    invalidate.mockRestore()
    hook.unmount()
    dispose()
  })

})

describe("conversation entry return during accepted reading", () => {
  beforeEach(installMessageScrollFixture)
  afterEach(restoreMessageScrollFixture)

  async function withReadingOwner(
    run: (
      owner: Awaited<ReturnType<typeof readingOwner>> & {
        mount: (scrollToMessageId?: string) => ReturnType<typeof mountReadingEntry>
      },
      registerUnmount: (fn: () => void) => void,
    ) => Promise<void>,
  ) {
    const owner = await readingOwner()
    const cleanups: Array<() => void> = []
    const mount = (scrollToMessageId?: string) => {
      const view = mountReadingEntry(owner, scrollToMessageId)
      cleanups.push(() => view.view.unmount())
      return view
    }
    try {
      await run({ ...owner, mount }, (fn) => cleanups.push(fn))
    } finally {
      while (cleanups.length > 0) {
        cleanups.pop()!()
      }
      releaseReadSurface(owner.lease)
      await owner.finish()
    }
  }

  function expectPendingReadingHold(view: ReturnType<typeof mountReadingEntry>) {
    expect(view.latest.feed.initialPositionKnown).toBe(false)
    expect(view.latest.feed.initialPositionMessageId).toBeNull()
    expect(view.latest.controller.readPositionReady).toBe(false)
  }

  function expectRevealedTail(view: ReturnType<typeof mountReadingEntry>, visibleId: string, readSeq: number) {
    expect(view.latest.feed.initialPositionKnown).toBe(true)
    expect(view.latest.feed.initialPositionMessageId).toBeNull()
    expect(view.visible(visibleId)).toBe(true)
    expect(view.latest.feed.readSnapshot?.lastReadSeq).toBe(readSeq)
  }

  function submitReadIntent(owner: Awaited<ReturnType<typeof readingOwner>>, seq = 42, accepted = true) {
    const gen = submitReadIntentGeneration(owner.lease, {
      kind: "timeline",
      channelId: "c1",
      messageId: `m${seq}`,
      seq,
    })
    if (accepted) expect(gen).not.toBeNull()
    else expect(gen).toBeNull()
  }

  function interceptEntryRead(expectedRequest: string) {
    const entryRead = deferred<EntryPacket>()
    const originalLoad = load.getMockImplementation()!
    load.mockImplementation((url: string, options: unknown) => {
      if (!url.includes("/messages?entry=1")) return originalLoad(url, options)
      if (url !== expectedRequest) throw new Error(`Unexpected entry request ${url}`)
      return entryRead.promise
    })
    return {
      entryRead,
      entryUrls: () => load.mock.calls.filter(([url]) => url.includes("/messages?entry=1")).map(([url]) => url),
    }
  }

  async function readingOwner() {
    const owner = await setup()
    const value = makeTail({ range: [1, 42], count: 42, readSeq: 30, boundary: [30, 31], latestSeq: 42 })
    await owner.publish(value)
    const historyTarget = { ...target, anchorMessageId: "m30" }
    await owner.publish({ ...value, selection: { reason: "explicit_anchor", anchorMessageId: "m30" } }, historyTarget)
    const put = deferred<{ changed: boolean; revision: number; targetSeq: number }>()
    const canonical = deferred<{ revision: number; readStates: typeof value.readState[] }>()
    load.mockImplementation((url: string) => {
      if (url === "/api/community/channels/c1/read") return put.promise
      if (url === "/api/community/users/me/read-state") return canonical.promise
      if (url === "/api/community/users/me/attention") {
        return Promise.resolve({ scopes: [], items: [], limit: 100, truncated: false })
      }
      throw new Error(`Unexpected reading transport ${url}`)
    })
    const coordinator = getReadCoordinator(owner.client, "viewer")
    const lease = registerReadSurface(owner.client, "viewer", { kind: "timeline", channelId: "c1" }, 30)
    const read42 = readPtr(42)
    const finish = async () => {
      disposeReadCoordinator(owner.client)
      disposeAccountReadStateReconciliation(owner.client)
      await act(async () => {
        put.resolve({ changed: true, revision: 5, targetSeq: 42 })
        canonical.resolve({ revision: 5, readStates: [read42] })
      })
    }
    return {
      ...owner,
      put,
      canonical,
      coordinator,
      lease,
      read42,
      finish,
      scope: () => coordinator.state.get().scopes.get("timeline:c1")!,
    }
  }

  function mountReadingEntry(owner: Awaited<ReturnType<typeof readingOwner>>, scrollToMessageId?: string) {
    let latest!: {
      feed: ReturnType<typeof useMessages>
      controller: ReturnType<typeof useMessageListController>
      newDividerBefore: string | undefined
    }
    function EntryList() {
      const feed = useMessages("c1", { serverId: "s1", viewerUserId: "viewer" })
      const newDividerBefore = feed.newBoundary?.target?.id
      const props = { channel: "Channel", messages: feed.messages,
        loading: feed.isLoading, initialLoadError: feed.initialLoadError,
        newBoundary: feed.newBoundary, retiredNewTargetId: feed.retiredNewTargetId, scrollToMessageId,
        initialScrollReady: feed.initialDisplayReady,
        onUserTakeover: feed.onUserTakeover,
        positionDataState: feed.positionDataState, positionEntry: feed.positionEntry, messageWindow: feed.messageWindow,
        hasMore: feed.hasMoreOlder, hasMoreNewer: feed.hasMoreNewer,
        historyStartKnown: feed.historyStartKnown,
        initialPositionMessageId: feed.initialPositionMessageId,
        isFetching: feed.isFetching, isFetchingOlder: feed.isFetchingOlder, isFetchingNewer: feed.isFetchingNewer,
        presentVersion: feed.presentVersion, variant: "channel" as const, hoverCapable: false,
        onOpenThread: () => undefined,
      }
      const controller = useMessageListController(props)
      latest = { feed, controller, newDividerBefore }
      return createElement("div", { "data-slot": "community-conversation-surface" },
        createElement("div", { ref: controller.scrollRef, "data-testid": "community-message-scroller" },
          createElement("div", { "data-message-list-content": "", className: "flex min-h-full flex-col", "data-read-position-ready": String(controller.readPositionReady) },
            createElement("div", { "data-message-rows": "", className: "mt-auto flex w-full flex-col", style: { paddingBottom: controller.tailPaddingEnd } },
              controller.items.map((item, index) => createElement("div", { key: item.key, "data-index": index, className: "w-full" },
                item.kind === "leading" ? renderMessageListRow(item, props, controller) : createElement("div", {
                  "data-message-row-key": item.key, "data-fixture-kind": item.kind,
                  "data-fixture-date": String(item.kind === "divider" && !!item.dateLabel),
                  "data-message-divider-for": item.kind === "divider" ? item.messageId : undefined,
                }, item.kind === "message" ? createElement("div", { "data-msg-id": item.m.id }) :
                  item.kind === "divider" && item.newDivider ? createElement("div", { "data-new-divider": "" }) : null),
              )),
            ))),
        createElement("div", { "data-slot": "community-conversation-footer" }))
    }
    const view = render(createElement(EntryList), { wrapper: owner.wrapper })
    const root = view.getByTestId("community-message-scroller")
    resize()
    const visible = (id: string) => {
      const row = root.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)
      if (!row) return false
      const rect = row.getBoundingClientRect(), viewport = root.getBoundingClientRect()
      return rect.top >= viewport.top && rect.bottom <= viewport.bottom
    }
    return { view, root, visible, get latest() { return latest } }
  }

  it.each([30, 42])("preserves an admitted reader through canonical read %s and slow refresh without granting early reads or replacing its New cutoff", async readSeq => {
    await withReadingOwner(async (owner, onCleanup) => {
      const held = deferred<EntryPacket>()
      const fresh = makeTail({ range: [1, 45], readSeq, rev: 5, boundary: [30, 31], latestSeq: 45 })
      const oldLoad = load.getMockImplementation()!
      load.mockImplementation((url: string, options: unknown) =>
        url.includes("/messages") ? held.promise : oldLoad(url, options),
      )
      onCleanup(() => held.resolve(fresh))
      const view = owner.mount()
      expect(view.latest.controller.initialPosition.contentVisible).toBe(true)
      act(() => {
        view.root.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }))
        view.root.scrollTo({ top: 1800 })
      })
      resize()
      await act(async () => {
        ingestRead(owner.registry, 5, readSeq)
        await publishUnreadAttentionScope(owner.client, 45)
      })
      await act(async () => {
        void owner.client.invalidateQueries({ queryKey: communityKeys.conversationEntries("c1") })
        await vi.advanceTimersByTimeAsync(0)
      })
      await act(async () => vi.advanceTimersByTimeAsync(0))
      resize()
      expect(view.latest.feed.readSnapshotFetching).toBe(true)
      expect(view.latest.feed.initialPositionKnown).toBe(true)
      expect(view.latest.controller.initialPosition.contentVisible).toBe(true)
      expect(view.latest.controller.readPositionReady).toBe(false)
      expect(view.latest.controller.paginationEnabled).toBe(false)
      const anchor = [...view.root.querySelectorAll<HTMLElement>("[data-msg-id]")].find(
        row => row.getBoundingClientRect().bottom > 0,
      )!
      const before = anchor.getBoundingClientRect().top
      const id = anchor.dataset.msgId!
      await act(async () => vi.advanceTimersByTimeAsync(6500))
      resize()
      expect(view.latest.controller.initialPosition.contentVisible).toBe(true)
      const readPutCalled = load.mock.calls.some(
        ([url, options]) => url === "/api/community/channels/c1/read" && options?.method === "PUT",
      )
      expect(readPutCalled).toBe(false)
      await act(async () => held.resolve(fresh))
      await act(async () => vi.advanceTimersByTimeAsync(0))
      resize()
      expect(view.root.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)!.getBoundingClientRect().top).toBeCloseTo(
        before,
        0,
      )
      expect(view.latest.feed.readSnapshot?.lastReadSeq).toBe(30)
      expect(view.latest.newDividerBefore).toBe("m31")
      expect(view.latest.controller.initialPosition.contentVisible).toBe(true)
    })
  })

  it.each(["before PUT confirmation", "after ACK before canonical readback", "after ACK and failed canonical readback"] as const)(
    "keeps accepted local reading in the returned viewport %s without confirming the entry snapshot", async boundary => {
      await withReadingOwner(async (owner, onCleanup) => {
        const first = mountReadingEntry(owner)
        onCleanup(() => first.view.unmount())
        expect(first.latest.feed.readSnapshot?.lastReadSeq).toBe(30)
        act(() => first.latest.controller.pillOnClick())
        resize()
        expect(first.latest.controller.readPositionReady).toBe(true)
        expect(first.visible("m42")).toBe(true)
        submitReadIntent(owner, 42)
        expect(owner.scope().accepted?.intent).toEqual({ kind: "timeline", channelId: "c1", messageId: "m42", seq: 42 })
        submitReadIntent(owner, 31, false)
        first.view.unmount()
        releaseReadSurface(owner.lease)
        await act(async () => vi.advanceTimersByTimeAsync(0))
        expect(load).toHaveBeenCalledWith("/api/community/channels/c1/read", expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ lastReadMessageId: "m42" }),
        }))
        expect(owner.scope().inFlight?.phase).toBe("mutation")
        if (boundary !== "before PUT confirmation") {
          await act(async () => owner.put.resolve({ changed: true, revision: 5, targetSeq: 42 }))
          expect(load.mock.calls.some(([url]) => url === "/api/community/users/me/read-state")).toBe(true)
          expect(owner.scope().inFlight?.phase).toBe("reconciling")
          expect(owner.scope().confirmedSeq).toBe(42)
          if (boundary === "after ACK and failed canonical readback") {
            await act(async () => owner.canonical.reject(new Error("canonical readback unavailable")))
            expect(owner.scope().inFlight).toBeNull()
            expect(owner.scope().accepted).toBeNull()
            expect(owner.scope().dirty).toBeNull()
          }
        } else {
          expect(owner.scope().confirmedSeq).toBe(30)
          expect(load.mock.calls.some(([url]) => url === "/api/community/users/me/read-state")).toBe(false)
        }
        const expectedSeq = boundary === "before PUT confirmation" ? 30 : 42
        expect(currentConversationReadState(owner.client, "c1")?.lastReadSeq).toBe(expectedSeq)
        const returned = mountReadingEntry(owner)
        onCleanup(() => returned.view.unmount())
        expect(returned.latest.feed.messages).toHaveLength(42)
        expect(returned.latest.feed.readSnapshot?.lastReadSeq).toBe(expectedSeq)
        expect(returned.latest.newDividerBefore).toBe(boundary === "before PUT confirmation" ? "m31" : undefined)
        expect(returned.latest.controller.readPositionReady).toBe(true)
        expect(returned.visible("m42")).toBe(true)
        const offset = returned.root.scrollTop
        const captured = returned.latest.feed.readSnapshot
        await act(async () => ingestReadStateSnapshot(owner.registry, { revision: 6, readStates: [owner.read42] }))
        resize()
        expect(returned.latest.feed.readSnapshot).toBe(captured)
        expect(returned.root.scrollTop).toBe(offset)
      })
    },
  )

  it("reads a qualified covering window when the accepted target survives only as a canonical entity", async () => {
    await withReadingOwner(async owner => {
      const originalKey = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "m30" })
      const expectedRequest = "/api/community/channels/c1/messages?entry=1&window=tail&newAfterSeq=30&includeRefs=1"
      const { entryRead, entryUrls } = interceptEntryRead(expectedRequest)
      submitReadIntent(owner, 42)
      updateFirstWindowPage(owner.client, originalKey, page => ({
        ...page,
        messages: page.messages.filter(message => message.id !== "m42"),
        hasMoreNewer: true,
      }))
      owner.client.removeQueries({ queryKey: communityKeys.channelMessagesWindow("c1", { mode: "newest" }), exact: true })
      const retainedWindow = owner.client.getQueryData(originalKey)
      expect(owner.registry.collections.messages.get("m42")?.seq).toBe(42)
      const view = owner.mount()
      expectPendingReadingHold(view)
      expect(view.latest.controller.paginationEnabled).toBe(false)
      expect(entryUrls()).toContain(expectedRequest)
      const fresh = makeTail({
        range: [20, 23],
        readSeq: 30,
        boundary: [30, 31],
        page: { hasMoreOlder: true, hasMoreNewer: false, latestSeq: 42 },
      })
      await act(async () => entryRead.resolve(fresh))
      expect(view.latest.feed.error).toBeNull()
      resize()
      expectRevealedTail(view, "m42", 30)
      expect(owner.client.getQueryData(originalKey)).toBe(retainedWindow)
      expect(view.latest.feed.historyStartKnown).toBe(false)
    })
  })

  async function evictOrdinaryEntryWithAlternateCoverage(owner: Awaited<ReturnType<typeof readingOwner>>) {
    const alternateTarget = { ...target, anchorMessageId: "m42" }
    const alternate = makeTail({
      seqs: [42],
      count: 42,
      readSeq: 30,
      page: { hasMoreOlder: true, hasMoreNewer: false, latestSeq: 42 },
    })
    alternate.selection = { reason: "explicit_anchor", anchorMessageId: "m42" }
    const alternateResource = await owner.publish(alternate, alternateTarget)
    const alternateKey = conversationEntryOptions(owner.client, alternateTarget).queryKey
    const retainedWindow = owner.client.getQueryData(alternateResource.windowKey)
    expect(retainedWindow).toBeDefined()
    const ordinaryKey = conversationEntryOptions(owner.client, target).queryKey
    owner.client.removeQueries({ queryKey: ordinaryKey, exact: true })
    owner.client.removeQueries({ queryKey: communityKeys.channelMessagesWindow("c1", { mode: "newest" }), exact: true })
    return { alternate, alternateResource, alternateKey, retainedWindow, ordinaryKey }
  }

  it.each([true, false])("uses qualified canonical coverage after ordinary entry eviction with alternate entry retained=%s", async qualified => {
    await withReadingOwner(async (owner, onCleanup) => {
      const { alternate, alternateResource, alternateKey, retainedWindow, ordinaryKey } =
        await evictOrdinaryEntryWithAlternateCoverage(owner)
      if (!qualified) owner.client.removeQueries({ queryKey: alternateKey, exact: true })
      expect(owner.client.getQueryData(ordinaryKey)).toBeUndefined()
      expect(owner.client.getQueryData(alternateKey)).toBe(qualified ? alternateResource : undefined)
      expect(owner.registry.collections.messages.get("m42")?.seq).toBe(42)
      const response = {
        ...alternate,
        selection: { reason: "tail" as const, anchorMessageId: null },
        newBoundary: newTarget(30, 31),
      }
      const expectedRequest = "/api/community/channels/c1/messages?entry=1&window=tail&newAfterSeq=30&includeRefs=1"
      const { entryRead, entryUrls } = interceptEntryRead(expectedRequest)
      onCleanup(() => entryRead.resolve(response))
      submitReadIntent(owner, 42)
      const view = owner.mount()
      expectPendingReadingHold(view)
      const retainedAnchor = owner.client.getQueryData(alternateResource.windowKey)
      expect(entryUrls()).toEqual([expectedRequest])
      await act(async () => entryRead.resolve(response))
      resize()
      expect(view.latest.feed.error).toBeNull()
      expectRevealedTail(view, "m42", 30)
      expect(view.latest.feed.messages.map(message => message.id)).toEqual(["m42"])
      expect(currentConversationReadState(owner.client, "c1")?.lastReadSeq).toBe(30)
      expect(owner.client.getQueryData(alternateResource.windowKey)).toBe(retainedWindow)
      expect(view.latest.feed.historyStartKnown).toBe(false)
      expect(entryUrls()).toEqual([expectedRequest])
      expect(owner.client.getQueryData(alternateResource.windowKey)).toBe(retainedAnchor)
      if (qualified) {
        const capturedSnapshot = view.latest.feed.readSnapshot
        const capturedOffset = view.root.scrollTop
        await act(async () => ingestReadStateSnapshot(owner.registry, { revision: 5, readStates: [owner.read42] }))
        resize()
        expect(view.latest.feed.readSnapshot).toBe(capturedSnapshot)
        expect(view.root.scrollTop).toBe(capturedOffset)
        expect(view.visible("m42")).toBe(true)
      }
    })
  })

  it.each([42, 100])("uses the higher canonical target %i with qualified cached coverage or its actual read", async seq => {
    await withReadingOwner(async (owner, onCleanup) => {
      const { alternate, alternateResource, retainedWindow } = await evictOrdinaryEntryWithAlternateCoverage(owner)
      const read = readPtr(seq)
      const response = {
        ...alternate,
        readState: read,
        readStateRevision: 5,
        selection: { reason: "tail" as const, anchorMessageId: null },
        newBoundary: newTarget(seq, null),
        messages: [makeMsg(alternate.messages[0], seq)],
        page: { ...alternate.page, latestSeq: seq },
      }
      const expectedRequest = `/api/community/channels/c1/messages?entry=1&window=tail&newAfterSeq=${seq}&includeRefs=1`
      const { entryRead, entryUrls } = interceptEntryRead(expectedRequest)
      onCleanup(() => entryRead.resolve(response))
      submitReadIntent(owner, 42)
      await act(async () => ingestReadStateSnapshot(owner.registry, { revision: 5, readStates: [read] }))
      const view = owner.mount()
      expectPendingReadingHold(view)
      expect(currentConversationReadState(owner.client, "c1")?.lastReadSeq).toBe(seq)
      expect(entryUrls()).toEqual([expectedRequest])
      await act(async () => entryRead.resolve(response))
      resize()
      expectRevealedTail(view, read.lastReadMessageId, seq)
      expect(owner.client.getQueryData(alternateResource.windowKey)).toBe(retainedWindow)
      expect(entryUrls()).toEqual([expectedRequest])
    })
  })

  it("keeps canonical NEW when no reading was accepted, then leaves that active entry frozen after canonical publication", async () => {
    await withReadingOwner(async (owner) => {
      const first = owner.mount()
      act(() => first.latest.controller.pillOnClick())
      resize()
      expect(first.visible("m42")).toBe(true)
      expect(owner.scope().accepted).toBeNull()
      first.view.unmount()
      releaseReadSurface(owner.lease)
      await act(async () => vi.advanceTimersByTimeAsync(0))
      const returned = owner.mount()
      expect(returned.latest.feed.readSnapshot?.lastReadSeq).toBe(30)
      expect(returned.latest.newDividerBefore).toBe("m31")
      expect(returned.visible("m31")).toBe(false)
      expect(returned.visible("m42")).toBe(true)
      expect(load).not.toHaveBeenCalled()
      const captured = returned.latest.feed.readSnapshot
      const offset = returned.root.scrollTop
      await act(async () => ingestReadStateSnapshot(owner.registry, { revision: 5, readStates: [owner.read42] }))
      resize()
      expect(currentConversationReadState(owner.client, "c1")?.lastReadSeq).toBe(42)
      expect(returned.latest.feed.readSnapshot).toBe(captured)
      expect(returned.latest.newDividerBefore).toBe("m31")
      expect(returned.root.scrollTop).toBe(offset)
    })
  })

  it.each(["covering response", "canonical publication before the covering response"] as const)("takes higher progress from %s through its own qualified latest window", async boundary => {
    await withReadingOwner(async (owner) => {
      const previousKey = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "m30" })
      const previous = owner.client.getQueryData(previousKey)
      submitReadIntent(owner, 42)
      owner.client.removeQueries({ queryKey: communityKeys.channelMessagesWindow("c1", { mode: "newest" }), exact: true })
      const pending = holdLoad()
      const view = owner.mount()
      const higher = readPtr(100)
      const response = makeTail({
        seqs: [100],
        readSeq: boundary === "covering response" ? 100 : 30,
        rev: boundary === "covering response" ? 5 : 4,
        boundary: [30, 31],
        page: { hasMoreOlder: true, hasMoreNewer: false, latestSeq: 100 },
      })
      expect(view.latest.feed.initialPositionKnown).toBe(false)
      expect(load.mock.calls.map(([url]) => url)).toEqual([
        "/api/community/channels/c1/messages?entry=1&window=tail&newAfterSeq=30&includeRefs=1",
      ])
      await act(async () => {
        if (boundary !== "covering response") ingestReadStateSnapshot(owner.registry, { revision: 5, readStates: [higher] })
        pending.resolve(response)
      })
      resize()
      expectRevealedTail(view, "m100", 100)
      expect(currentConversationReadState(owner.client, "c1")?.lastReadSeq).toBe(100)
      expect(view.latest.newDividerBefore).toBe("m31")
      expect(owner.client.getQueryData(previousKey)).toBe(previous)
    })
  })

  it("allows an explicit older viewport target without lowering accepted or confirmed reading", async () => {
    await withReadingOwner(async (owner) => {
      submitReadIntent(owner, 42)
      confirmReadSurface(owner.lease, 29)
      expect(owner.scope().confirmedSeq).toBe(30)
      const entry = owner.mount("m12")
      expect(entry.visible("m12")).toBe(true)
      expect(owner.scope().dirty?.intent.seq).toBe(42)
      confirmReadSurface(owner.lease, 42)
      confirmReadSurface(owner.lease, 31)
      expect(owner.scope().confirmedSeq).toBe(42)
      submitReadIntent(owner, 31, false)
      expect(entry.visible("m12")).toBe(true)
    })
  })

  it("uses higher canonical reading for a fresh entry instead of an older local target", async () => {
    await withReadingOwner(async (owner) => {
      submitReadIntent(owner, 31)
      await act(async () => ingestReadStateSnapshot(owner.registry, { revision: 5, readStates: [owner.read42] }))
      const current = makeTail({ seqs: [42], readSeq: 42, rev: 5, boundary: [42, null], page: { latestSeq: 42 } })
      load.mockResolvedValue(current)
      const view = owner.mount()
      expect(view.latest.feed.initialPositionMessageId).toBeNull()
      expect(view.latest.feed.readSnapshot?.lastReadSeq).toBe(42)
      await act(async () => {})
      resize()
      expect(view.latest.newDividerBefore).toBeUndefined()
      expect(view.visible("m42")).toBe(true)
      expect(load).toHaveBeenCalledOnce()
    })
  })

  it.each(["seq=12", "msg=m12"])("leaves explicit route %s ahead of the local landing", async search => {
    await withReadingOwner(async (owner, onCleanup) => {
      const { navigation, Wrapper } = makeNavWrapper(owner.wrapper, `/c/channels/s1/c1?${search}`)
      const view = renderHook(() => useMessages("c1", { serverId: "s1" }), { wrapper: Wrapper })
      onCleanup(() => view.unmount())
      submitReadIntent(owner, 42)
      navigation.entryIntent = { href: `/c/channels/s1/c1?${search}` }
      view.rerender()
      expect(view.result.current.initialPositionMessageId).toBeNull()
      expect(view.result.current.readSnapshot?.lastReadSeq).toBe(30)
      expect(owner.scope().dirty?.intent.seq).toBe(42)
      expect(load).not.toHaveBeenCalled()
    })
  })

  it("preserves the actual cached reader and history boundary while a newer tail reconciles", async () => {
    await withReadingOwner(async (owner, onCleanup) => {
      const entryRead = deferred<EntryPacket>()
      const previousKey = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "m30" })
      const previousWindow = owner.client.getQueryData(previousKey)
      expect(previousWindow).toBeDefined()
      const fresh = makeTail({
        range: [59, 22],
        readSeq: 60,
        rev: 5,
        boundary: [60, 61],
        count: 80,
        latestSeq: 80,
        page: { olderCursor: "older", hasMoreOlder: true },
      })
      await act(async () => {
        ingestRead(owner.registry, 5, 60)
        dispatchWsMessages(owner, { kind: "channel", id: "c1", serverId: "s1" }, [fresh.messages.at(-1)!])
      })
      load.mockImplementation((url: string) => {
        if (url.includes("/messages?entry=1")) return entryRead.promise
        if (url.includes("/messages?since=")) {
          return Promise.resolve({
            ...fresh.page,
            hasMoreOlder: false,
            olderCursor: null,
            messages: makeSeqMessages(fresh.messages[0], 43, 38),
            profiles: fresh.profiles,
          })
        }
        throw new Error(`Unexpected history transport ${url}`)
      })
      onCleanup(() => entryRead.resolve(fresh))
      const view = owner.mount()
      act(() => {
        view.root.dispatchEvent(new WheelEvent("wheel", { deltaY: 1000, bubbles: true }))
        view.root.scrollTo({ top: 1000 })
      })
      resize()
      const viewport = view.root.getBoundingClientRect()
      const reader = [...view.root.querySelectorAll<HTMLElement>("[data-msg-id]")].find(
        row => row.getBoundingClientRect().bottom > viewport.top + 1,
      )!
      const readerOffset = reader.getBoundingClientRect().top - viewport.top
      expect(view.latest.feed.messages.map(message => message.id)).toEqual([
        ...Array.from({ length: 42 }, (_, index) => `m${index + 1}`),
        "m80",
      ])
      expect(view.latest.feed.initialPositionKnown).toBe(false)
      expect(owner.client.getQueryData(previousKey)).toBe(previousWindow)
      expect(view.latest.feed.readSnapshot?.lastReadSeq).toBe(60)
      expect(view.latest.feed.isLoading).toBe(false)
      expect(view.latest.feed.initialDisplayReady).toBe(true)
      expect(view.latest.controller.initialPosition.contentVisible).toBe(true)
      expect(view.latest.controller.initialPosition.showSkeleton).toBe(false)
      expect(view.latest.controller.readPositionReady).toBe(false)
      expect(view.latest.feed.hasMoreOlder).toBe(false)
      expect(view.latest.feed.historyStartKnown).toBe(true)
      expect(view.latest.controller.items.some(item => item.kind === "leading")).toBe(true)
      await act(async () => entryRead.resolve(fresh))
      resize()
      expect(view.latest.feed.initialPositionKnown).toBe(true)
      expect(view.latest.feed.hasMoreOlder).toBe(false)
      expect(view.latest.feed.historyStartKnown).toBe(true)
      expect(owner.client.getQueryData(previousKey)).toBe(previousWindow)
      expect(view.latest.feed.messages.map(message => message.id)).toEqual(
        Array.from({ length: 80 }, (_, index) => `m${index + 1}`),
      )
      expect(
        Math.abs(reader.getBoundingClientRect().top - view.root.getBoundingClientRect().top - readerOffset),
      ).toBeLessThanOrEqual(1)
    })
  })
})


describe("native entry freshness with authoritative newer attention", () => {
  it.each([["channel", false, false], ["channel", true, false], ["dm", false, false], ["dm", true, false], ["channel", true, true], ["dm", true, true]] as const)("keeps cached %s content while respecting newer=%s, explicit anchor=%s", async (kind, newer, explicitAnchor) => {
    const { client, registry, wrapper } = await setup()
    const packet = kind === "dm" ? dmConversationEntryFixture() : fixture()
    const selectedTarget = { channelId: packet.channelId, serverId: packet.channel.serverId, ...(explicitAnchor ? { anchorMessageId: "m1" } : {}) }
    if (explicitAnchor) packet.selection = { reason: "explicit_anchor", anchorMessageId: "m1" }
    load.mockResolvedValueOnce(packet)
    const original = await client.query(conversationEntryOptions(client, selectedTarget))
    expect(client.getQueryCache().find({ queryKey: original.windowKey, exact: true })?.isActive()).toBe(false)
    load.mockClear()
    await publishUnreadAttentionScope(client, newer ? 2 : 1, {
      channelId: packet.channelId,
      serverId: packet.channel.serverId,
      ordinaryUnread: newer,
    })
    const held = deferred<ReturnType<typeof fixture>>()
    load.mockReturnValue(held.promise)
    const hook = renderHook(() => useConversationEntry(selectedTarget), { wrapper })
    const selected = hook.result.current.window
    expect(selected).not.toBeNull()
    expect(hook.result.current.isPending).toBe(false)
    expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1")
    expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(original.windowKey)?.pages[0].messages.map(row => row.id)).toEqual(["m1"])
    if (!newer || explicitAnchor) {
      await act(async () => { await Promise.resolve() })
      expect(load).not.toHaveBeenCalled()
    } else {
      await waitFor(() => expect(load).toHaveBeenCalledOnce())
      expect(load.mock.calls[0][0]).toBe("/api/community/channels/c1/messages?entry=1&window=tail&newAfterSeq=1&includeRefs=1")
      expect(hook.result.current.window).toBe(selected)
      const fresh = { ...packet, channel: { ...packet.channel, messageCount: 2 }, messages: [...packet.messages, { ...packet.messages[0], id: "m2", seq: 2, content: "New message" }], page: { ...packet.page, latestSeq: 2 },
        newBoundary: { afterSeq: 1, target: { id: "m2", channelId: "c1", seq: 2, authorId: "peer" } } }
      await act(async () => { held.resolve(fresh) })
      await waitFor(() => expect(client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(original.windowKey)?.pages.flatMap(page => page.messages.map(row => row.id))).toContain("m2"))
      expect(hook.result.current.window).toBe(selected)
      expect(hook.result.current.snapshot?.lastReadMessageId).toBe("m1")
      expect(load.mock.calls.every(([, options]) => !options?.method || options.method === "GET")).toBe(true)
    }
    expect(registry.collections.readStates.get(packet.channelId)?.lastReadSeq).toBe(1)
    hook.unmount()
  })

  it.each(["cancel", "replacement", "account", "access"] as const)("retires an entry-owned repair before a message observer exists on %s", async (reason) => {
    const { client, registry } = await setup()
    const options = conversationEntryOptions(client, target)
    load.mockResolvedValueOnce(fixture())
    const original = await client.query(options)
    const window = client.getQueryCache().find({ queryKey: original.windowKey, exact: true })!
    expect(window.isActive()).toBe(false)
    const before = client.getQueryData(original.windowKey)
    const newer = fixture()
    newer.page.latestSeq = 2
    newer.page.hasMoreNewer = true
    newer.page.newerCursor = "next"
    const held = deferred<unknown>()
    let signal: AbortSignal | undefined
    load.mockImplementation((url: string, request: { signal: AbortSignal }) => {
      if (url.includes("entry=1")) return Promise.resolve(newer)
      signal = request.signal
      return held.promise
    })
    const result = client.query({ ...options, staleTime: 0 }).catch((error: unknown) => error)
    await waitFor(() => expect(signal).toBeDefined())
    expect(window.isActive()).toBe(false)
    await act(async () => {
      if (reason === "cancel") await client.cancelQueries({ queryKey: [...original.windowKey, "reconcile"], exact: true })
      else if (reason === "replacement") client.removeQueries({ queryKey: options.queryKey, exact: true })
      else if (reason === "account") registry.runtime.ws.actions.activateProfileAccount("other")
      else registry.runtime.ws.actions.revokeChannelAccess("s1", "c1")
    })
    if (reason === "cancel" || reason === "replacement") expect(signal?.aborted).toBe(true)
    await act(async () => {
      held.resolve({ messages: [{ ...newer.messages[0], id: "m2", seq: 2 }], latestSeq: 2, hasMoreNewer: false })
      await result
    })
    expect(client.getQueryData(original.windowKey)).toBe(before)
    expect(registry.collections.messages.has("m2")).toBe(false)
  })
})

describe("first body frame after actual disk save and a fresh owner", () => {
  it.each(["preview-only", "single", "empty", "complete"] as const)("keeps %s membership through a held entry, failure and reconciliation", async kind => {
    const account = `body-frame-${crypto.randomUUID()}`
    const source = await createCommunityQueryOwner(account)
    const forum = channelResourceFixture({ id: "forum", serverId: "s1", type: "forum", creatorId: account })
    const post = channelResourceFixture({ id: "post", serverId: "s1", type: "thread", parentChannelId: "forum", parentMessageId: "title", creatorId: account })
    const title = messageResourceFixture({ id: "title", channelId: "forum", authorId: "peer", content: "Saved title" })
    const body = messageResourceFixture({ id: "preview-body", channelId: "post", authorId: "peer", content: "Saved preview body" })
    await publishCommunityResourceBundle(source.client, fullResourceBundleFixture(account,
      [serverResourceFixture({ id: "s1", ownerId: account })], [forum, post], [title, body], [profileResourceFixture({ id: account }), profileResourceFixture({ id: "peer" })]), { token: captureCommunityLiveSnapshotToken(source.client) })
    const forumKey = communityKeys.forumFeed("forum", null)
    const page = normalizeThreadResources("forum", forumFeedScenarioFixture("forum", { serverId: "s1", parentType: "forum", hasMore: false,
      threads: [{ id: "post", creatorId: account, parentMessageId: "title" }], included: { parentMessages: [title], firstMessages: [body] } }))
    await publishCommunityForumFeed(source.client, "forum", page, { token: captureCommunityLiveSnapshotToken(source.client) })
    source.client.setQueryData(forumKey, { pages: [forumFeedWindow(page)], pageParams: [null] })
    const packet = conversationEntryFromChannel(CommunityChannelResourceSchema.strip().parse(source.registry.collections.channels.get("post")), account)
    packet.profiles = [...source.registry.collections.profiles.values()].map(row => CommunityResourceProfileSchema.strip().parse(row))
    const count = kind === "empty" ? 0 : kind === "single" ? 1 : 3
    packet.messages = Array.from({ length: count }, (_, i) => messageResourceFixture({ id: `actual-${i + 1}`, channelId: "post", authorId: "peer", seq: i + 2, content: `Actual body ${i + 1}` }))
    packet.page.latestSeq = count ? count + 1 : 0
    packet.channel.messageCount = count
    if (kind !== "preview-only") await seedConversationEntry(source.client, packet)
    const writer = createIdbPersister(account), reader = createIdbPersister(account)
    let view: ReturnType<typeof render> | undefined
    let installed = false
    try {
      const next = await persistAndColdRestoreOwner(account, source, writer, reader)
      expect(next.registry.collections.messages.get("preview-body")?.content).toBe("Saved preview body")
      expect(next.client.getQueryData(forumKey)).toBeDefined()
      expect(next.registry).not.toBe(source.registry)
      const held = deferred<typeof packet>()
      load.mockImplementation((_url, options?: { signal?: AbortSignal }) => { options?.signal?.addEventListener("abort", () => held.reject(new DOMException("Aborted", "AbortError")), { once: true }); return held.promise })
      let feed!: ReturnType<typeof useMessages>
      function Body() {
        feed = useMessages("post", { serverId: "s1" })
        return <MessageList channel="Post" variant="channel" messages={feed.messages} loading={feed.isLoading}
          initialLoadError={feed.initialLoadError} targetLoadError={feed.targetLoadError} initialScrollReady={feed.initialDisplayReady}
          preserveInitialPresentation={feed.preserveInitialPresentation} positionScope={feed.positionScope} positionEntry={feed.positionEntry}
          positionDataState={feed.positionDataState} targetPositionDataState={feed.targetPositionDataState} messageWindow={feed.messageWindow}
          messageNeighborhood={feed.messageNeighborhood} onReadingMessage={feed.onReadingMessage}
          hasMore={feed.hasMoreOlder} hasMoreNewer={feed.hasMoreNewer} historyStartKnown={feed.historyStartKnown} onUserTakeover={feed.onUserTakeover}
          onRetryInitialLoad={feed.retryInitialLoad} retryingInitialLoad={feed.retryingInitialLoad} onOpenThread={() => {}} />
      }
      installMessageScrollFixture(); installed = true
      view = render(<QueryClientProvider client={next.client}><CommunityDbProvider registry={next.registry}><Body /></CommunityDbProvider></QueryClientProvider>)
      resize()
      expect(load).toHaveBeenCalled()
      const expected = kind === "preview-only" ? [] : packet.messages.map(row => row.id)
      expect(feed.messages.map(row => row.id)).toEqual(expected)
      expect(view.container.querySelector('[data-msg-id="preview-body"]')).toBeNull()
      if (kind === "preview-only") expect(view.container.querySelector("[data-message-list-skeleton]")).toBeVisible()
      else {
        expect(view.container.querySelector("[data-message-list-content]")).toHaveAttribute("data-initial-position-phase", "revealed")
        expect(view.getByTestId("community-message-scroller")).toHaveAttribute("aria-busy", "false")
      }
      for (const id of expected) expect(view.container.querySelector(`[data-msg-id="${id}"]`)).not.toBeNull()
      expect(feed.readSnapshotFetching).toBe(true)
      expect(feed.initialPositionKnown).toBe(false)
      await act(async () => { held.reject(new Error("Entry unavailable")); await vi.advanceTimersByTimeAsync(2000) })
      resize()
      expect(feed.messages.map(row => row.id)).toEqual(expected)
      expect(view.container.querySelector('[data-msg-id="preview-body"]')).toBeNull()
      if (kind === "preview-only") expect(view.getByRole("button", { name: "Retry" })).toBeVisible()
      else expect(view.getByTestId("community-message-scroller")).toHaveAttribute("aria-busy", "false")
      load.mockImplementation(() => Promise.resolve(packet))
      await act(async () => { feed.retryInitialLoad(); await vi.advanceTimersByTimeAsync(0) })
      resize()
      expect(feed.messages.map(row => row.id)).toEqual(packet.messages.map(row => row.id))
      expect(view.getByTestId("community-message-scroller")).toHaveAttribute("aria-busy", "false")
      for (const id of packet.messages.map(row => row.id)) expect(view.container.querySelector(`[data-msg-id="${id}"]`)).not.toBeNull()
      if (kind === "empty") {
        await act(async () => { await vi.waitFor(() => expect(feed.historyStartKnown).toBe(true)) })
        resize()
        expect(view.getByRole("heading", { name: /^Post$/ })).toBeVisible()
      }
    } finally {
      view?.unmount()
      if (installed) restoreMessageScrollFixture()
      writer.stopPersisting(); reader.stopPersisting()
      await clearPersistedCache(account)
    }
  })
})

describe("cache-first New boundary and jump", () => {
  it("derives entry newBoundary immediately from continuous cache and contiguous WS rows while entry=1 is held, then retires on server deletion", async () => {
    const base = makeTwoMessageEntry("channel")
    await withHeldChannelEntry(base, async ({ held, hook }) => {
      await waitFor(() => expect(load).toHaveBeenCalledOnce())
      expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1", "m2"])
      expect(hook.result.current.newBoundary).toEqual(newTarget(1, 2))
      expect(hook.result.current.entryBoundaryPending).toBe(false)
      expect(hook.result.current.retiredNewTargetId).toBeUndefined()

      await act(async () =>
        held.resolve({ ...base, messages: [base.messages[0]], newBoundary: newTarget(1, null) }),
      )
      await waitFor(() => expect(hook.result.current.retiredNewTargetId).toBe("m2"))
    })
  })

  it("keeps cross-page unread falling back to server entry=1 when afterSeq precedes the cached newest window", async () => {
    const base = makeTail({
      range: [51, 10],
      authorId: "peer",
      readSeq: 5,
      latestSeq: 60,
      page: { olderCursor: `${ts(51)}|m51`, hasMoreOlder: true },
      boundary: [5, 9],
    })
    await withHeldChannelEntry(base, async ({ held, hook }) => {
      await waitFor(() => expect(load).toHaveBeenCalledOnce())
      expect(hook.result.current.newBoundary).toBeUndefined()
      await act(async () => held.resolve(base))
      await waitFor(() => expect(hook.result.current.newBoundary).toEqual(base.newBoundary))
    })
  })

  it("derives provisional newBoundary on warm re-entry when input.newAfterSeq is null and retires it on cross-device read advance", async () => {
    const old = makeTwoMessageEntry("dm")
    await withWarmDmRoute(old, "viewer", async ({ owner, route }) => {
      const fresh = { ...old, readState: readPtr(2), readStateRevision: 5, newBoundary: newTarget(2, null) }
      const refresh = await triggerHeldEntryRefresh<typeof fresh>(owner)
      expectUnpinnedRefresh()

      route.reenter()
      expect(route.body?.messages.map(message => message.id)).toEqual(["m1", "m2"])
      expect(route.body?.newBoundary).toEqual(newTarget(1, 2))
      expect(route.body?.retiredNewTargetId).toBeUndefined()

      await refresh.resolve(fresh)
      await waitFor(() => expect(route.body?.isFetching).toBe(false))
      expect(route.body?.newBoundary).toEqual({ afterSeq: 2, target: null })
      expect(route.body?.retiredNewTargetId).toBe("m2")
    }, true)
  })

  it("keeps readSnapshotFetching false while entry=1 is held when contiguous WS liveIds cover knownConversationLatestSeq, and pending on real gap", async () => {
    const base = makeTail({
      range: [1, 16],
      authorId: "viewer",
      viewerProfile: true,
      readSeq: 16,
      latestSeq: 16,
      boundary: [16, null],
    })
    const scope = { kind: "channel" as const, id: "c1", serverId: "s1" }
    await withHeldChannelEntry(
      base,
      async ({ owner, hook }) => {
        await waitFor(() => expect(load).toHaveBeenCalledOnce())
        expect(hook.result.current.isFetching).toBe(true)
        expect(hook.result.current.messages).toHaveLength(28)
        expect(hook.result.current.latestSeq).toBe(28)
        expect(hook.result.current.readSnapshotFetching).toBe(false)
        expect(hook.result.current.positionDataState).toBe("ready")
        expect(hook.result.current.newBoundary).toEqual(newTarget(16, 17))

        await act(async () => publishUnreadAttentionScope(owner.client, 30))
        hook.rerender()
        expect(hook.result.current.latestSeq).toBe(28)
        expect(hook.result.current.readSnapshotFetching).toBe(true)
        expect(hook.result.current.positionDataState).toBe("pending")

        await act(async () => publishUnreadAttentionScope(owner.client, 28))
        hook.rerender()
        expect(hook.result.current.readSnapshotFetching).toBe(false)
        expect(hook.result.current.positionDataState).toBe("ready")

        await act(async () => {
          dispatchWsMessages(owner, scope, [makeMsg(base.messages[0], 30, { authorId: "peer" })])
        })
        await waitFor(() => expect(hook.result.current.readSnapshotFetching).toBe(true))
        expect(hook.result.current.positionDataState).toBe("pending")
      },
      async (owner) => {
        const liveBatch = makeSeqMessages(base.messages[0], 17, 12, { authorId: "peer" })
        await act(async () => {
          dispatchWsMessages(owner, scope, liveBatch)
          await publishUnreadAttentionScope(owner.client, 28)
        })
      },
    )
  })

  it("covers warm DM re-entry with input.newAfterSeq === null when read pointer and unread message are in contiguous WS liveIds", async () => {
    const base = makeTail({
      kind: "dm",
      range: [1, 16],
      authorId: "peer",
      viewerProfile: true,
      readSeq: 16,
      latestSeq: 16,
      boundary: [16, null],
    })

    await withWarmDmRoute(base, "viewer", async ({ owner, route }) => {
      await waitFor(() => expect(route.body?.messages).toHaveLength(16))
      const livePeer = makeSeqMessages(base.messages[0], 17, 2, { authorId: "peer" })
      await act(async () => {
        dispatchWsMessages(owner, { kind: "dm", id: "c1" }, livePeer)
        ingestRead(owner.registry, 5, 17)
      })
      route.leave()

      const confirmed = {
        ...base,
        messages: [...base.messages, ...livePeer],
        readState: readPtr(17),
        readStateRevision: 5,
        page: closedPage(18),
        newBoundary: newTarget(17, 18),
      }
      const refresh = await triggerHeldEntryRefresh<typeof confirmed>(owner)
      expectUnpinnedRefresh()

      route.reenter()
      expect(route.body?.isFetching).toBe(true)
      expect(route.body?.latestSeq).toBe(18)
      expect(route.body?.readSnapshotFetching).toBe(false)
      expect(route.body?.positionDataState).toBe("ready")
      expect(route.body?.newBoundary).toEqual(newTarget(17, 18))

      await refresh.resolve(confirmed)
      await waitFor(() => expect(route.body?.isFetching).toBe(false))
      expect(route.body?.newBoundary?.target?.id).toBe("m18")
      expect(route.body?.retiredNewTargetId).toBeUndefined()
    })
  })

  it("preserves confirmed New across later read-advanced refetches on unpinned entry=1", async () => {
    const old = makeTwoMessageEntry("dm", 4)
    await withWarmDmRoute(old, "viewer", async ({ owner, route }) => {
      const refresh = await triggerHeldEntryRefresh<typeof old>(owner)
      expectUnpinnedRefresh()

      route.reenter()
      expect(route.body?.readSnapshotFetching).toBe(false)
      expect(route.body?.positionDataState).toBe("ready")
      expect(route.body?.newBoundary?.target?.id).toBe("m2")

      await refresh.resolve(old)
      await waitFor(() => expect(route.body?.isFetching).toBe(false))
      expect(route.body?.newBoundary?.target?.id).toBe("m2")
      expect(route.body?.retiredNewTargetId).toBeUndefined()

      await act(async () => ingestRead(owner.registry, 5, 2))
      load.mockResolvedValueOnce({
        ...old,
        readState: readPtr(2),
        readStateRevision: 5,
        newBoundary: newTarget(2, null),
      })
      await act(async () => {
        await owner.client.invalidateQueries({ queryKey: communityKeys.conversationEntries("c1") })
      })
      await waitFor(() => expect(load).toHaveBeenCalledTimes(3))
      await waitFor(() => expect(route.body?.isFetching).toBe(false))
      expect(route.body?.newBoundary?.target?.id).toBe("m2")
      expect(route.body?.retiredNewTargetId).toBeUndefined()
    }, true)
  })

  it("reports entryBoundaryPending only while an unpinned entry=1 is fetching and clears it on error", async () => {
    const old = makeTwoMessageEntry("dm", 4)
    await withWarmDmRoute(old, "viewer", async ({ owner, route }) => {
      const refresh = await triggerHeldEntryRefresh<typeof old>(owner)
      route.reenter()
      expect(route.body?.entryBoundaryPending).toBe(true)

      await refresh.reject(new Error("offline"))
      await waitFor(() => expect(route.body?.isFetching).toBe(false))
      expect(route.body?.entryBoundaryPending).toBe(false)
    }, true)
  })
})

describe("cold-start cached tail persistence for sent and contiguous WS messages", () => {
  it.each(["channel", "dm"] as const)("persists a sent %s message through cold restore before entry=1 resolves and reconciles without duplicates", async (kind) => {
    await withColdRestoreEnv(`cold-send-tail-${kind}`, async (ctx) => {
      const { account, source } = ctx
      const base = await seedTwoMessageColdOwner(source, account, kind, (seq) => (seq === 1 ? "peer" : account))
      const sent = makeMsg(base.messages[0], 3, {
        authorId: account,
        clientNonce: "nonce-3",
        content: "Just sent before reload",
      })
      load.mockResolvedValueOnce({ message: sent, profiles: base.profiles, relatedMessages: [] })
      const sender = renderHook(
        () => (kind === "dm" ? useSendDmMessage() : useSendMessage()),
        { wrapper: makeOwnerWrapper(source) },
      )
      await act(async () => {
        if (kind === "dm") {
          await (sender.result.current as ReturnType<typeof useSendDmMessage>).mutateAsync({
            dmId: "c1",
            content: sent.content,
            nonce: "nonce-3",
          })
        } else {
          await (sender.result.current as ReturnType<typeof useSendMessage>).mutateAsync({
            serverId: "s1",
            channelId: "c1",
            content: sent.content,
            nonce: "nonce-3",
            author: { id: account, name: "Viewer", avatar: "V" },
          })
        }
      })
      sender.unmount()

      const refreshed = { ...base, messages: [...base.messages, sent], page: closedPage(3) }
      await withRestoredHook<ReturnType<typeof useMessages> | ReturnType<typeof useDmMessages>, typeof refreshed>(
        ctx,
        () =>
          kind === "dm"
            ? useDmMessages("c1", { viewerUserId: account })
            : useMessages("c1", { serverId: "s1", viewerUserId: account }),
        async ({ hook, held }) => {
          await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
          expect(hook.result.current.messages.map((message) => message.id)).toEqual(["m1", "m2", "m3"])
          expect(hook.result.current.initialDisplayReady).toBe(true)

          await act(async () => held.resolve(refreshed))
          await waitFor(() => expect(hook.result.current.hasMoreNewer).toBe(false))
          expect(hook.result.current.messages.map((message) => message.id)).toEqual(["m1", "m2", "m3"])
          expect(hook.result.current.historyStartKnown).toBe(true)
          expect(hook.result.current.latestSeq).toBe(3)
        },
      )
    })
  })

  it("persists contiguous WS message.create across cold restore while refusing non-contiguous gaps", async () => {
    await withColdRestoreEnv("cold-ws-tail", async (ctx) => {
      const { account, source } = ctx
      const base = await seedTwoMessageColdOwner(source, account, "channel", () => "peer")
      const wsContext: CommunityWsHandlerContext = {
        queryClient: source.client,
        wsStore: source.runtime.ws,
        communityStore: source.runtime.ui,
        deliveryMode: "single",
        sub: { channelId: "c1" },
        viewerUserIdRef: { current: account },
        matchesFocus: () => true,
        projection: {
          invalidate: vi.fn(),
          invalidateForumSidebar: vi.fn(),
          invalidateFriends: vi.fn(),
          invalidatePins: vi.fn(),
        } as unknown as CommunityWsHandlerContext["projection"],
        contract: base.contractVersion,
      }

      const wsOverrides = { authorId: "peer", authorName: "Peer", authorAvatarVersion: 5 }
      const contiguous = makeMsg(base.messages[0], 3, { ...wsOverrides, content: "Contiguous WS tail" })
      const gapped = makeMsg(base.messages[0], 6, { ...wsOverrides, content: "Gapped WS message" })
      for (const message of [contiguous, gapped]) {
        handleMessageCreate(
          { type: "community:message.create", serverId: "s1", channelId: "c1", message, profiles: base.profiles },
          wsContext,
        )
      }

      await withRestoredHook<ReturnType<typeof useMessages>, typeof base>(
        ctx,
        () => useMessages("c1", { serverId: "s1", viewerUserId: account }),
        async ({ hook }) => {
          await waitFor(() => expect(load).toHaveBeenCalledOnce())
          expect(hook.result.current.messages.map((message) => message.id)).toEqual(["m1", "m2", "m3"])
          expect(hook.result.current.latestSeq).toBe(3)
        },
      )
    })
  })

  it("ignores outbox-only messageStream churn and avoids rescanning queryCache windows on unrelated rerenders", async () => {
    const owner = await setup()
    const packet = fixture()
    await owner.publish(packet)
    owner.client.removeQueries({ queryKey: communityKeys.conversationEntries("c1") })
    load.mockReturnValue(new Promise(() => {}))
    const entryTarget = { channelId: "c1", serverId: "s1" }
    let renderCount = 0
    const hook = renderHook(
      ({ tick: _tick }: { tick: number }) => {
        renderCount += 1
        return useConversationEntry(entryTarget)
      },
      { initialProps: { tick: 0 }, wrapper: owner.wrapper },
    )
    try {
      await waitFor(() => expect(hook.result.current.windowReady).toBe(true))
      const settledRenders = renderCount
      const scope = { kind: "channel" as const, id: "c1", serverId: "s1" }

      act(() => {
        owner.runtime.messageStream.actions.accept(scope, {
          nonce: "n_outbox_only",
          tempId: "temp_outbox_only",
          message: { type: "chat", authorId: "viewer", authorName: "Viewer", content: "draft", createdAt: ts(60) },
          localUploads: [],
        })
        owner.runtime.messageStream.actions.dispatch(scope, { type: "postFail", nonce: "n_outbox_only" })
        owner.runtime.messageStream.actions.dispatch(scope, { type: "dismissFailed", nonce: "n_outbox_only" })
      })
      expect(renderCount).toBe(settledRenders)

      const findAllSpy = vi.spyOn(owner.client.getQueryCache(), "findAll")
      hook.rerender({ tick: 1 })
      const windowScansOnUnrelatedRerender = findAllSpy.mock.calls.filter(
        ([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(communityKeys.channelMessages("c1")),
      )
      expect(windowScansOnUnrelatedRerender).toHaveLength(0)

      act(() => dispatchWsMessages(owner, scope, [makeMsg(packet.messages[0], 2, { content: "live" })]))
      expect(renderCount).toBeGreaterThan(settledRenders)
    } finally {
      hook.unmount()
    }
  })

  it("suppresses windowCacheVersion bumps only on ready canonical tail appends and still bumps on missing data, eviction, flags, anchors, and removal", async () => {
    const owner = await setup()
    const packet = fixture()
    await owner.publish(packet)
    load.mockReturnValue(new Promise(() => {}))

    const windowKey = communityKeys.channelMessagesWindow("c1", { mode: "newest" }, null)
    const resourceTarget: ResourceTarget = { channelId: "c1", serverId: "s1" }
    const patchPage = (updater: (page: WindowCache["pages"][0]) => WindowCache["pages"][0]) =>
      act(() => updateFirstWindowPage(owner.client, windowKey, updater))

    await withTrackedResource(owner, resourceTarget, async (tracked) => {
      const waitReady = () => waitFor(() => expect(tracked.hook.result.current.displayWindowReady).toBe(true))
      const settledRenders = tracked.renders
      const settledToken = tracked.hook.result.current.windowDependencyToken

      const m2 = channelMsg("m2", 2, packet.messages[0].authorId, "canonical tail", 120)
      act(() => appendCanonicalTail(owner, m2))
      expect(tracked.renders).toBe(settledRenders)
      expect(tracked.hook.result.current.windowDependencyToken).toBe(settledToken)

      patchPage(page => ({ ...page, messages: [...page.messages, { id: "m-missing", seq: 3 }] }))
      expect(tracked.renders).toBeGreaterThan(settledRenders)
      expect(tracked.hook.result.current.windowDependencyToken).not.toBe(settledToken)

      patchPage(page => ({ ...page, messages: page.messages.filter(item => item.id !== "m-missing") }))
      await waitReady()
      const beforeMissingProfileRenders = tracked.renders
      const mMissingProfile = channelMsg("m3", 3, "unhydrated-author", "missing profile", 180)
      act(() => {
        ingestMessages(owner.registry, "c1", [mMissingProfile])
        updateFirstWindowPage(owner.client, windowKey, (page) => ({
          ...page,
          messages: [...page.messages, { id: "m3", seq: 3 }],
        }))
      })
      expect(tracked.renders).toBeGreaterThan(beforeMissingProfileRenders)

      await act(async () =>
        publishBundle(
          owner.client,
          resourceBundleFixture({
            profiles: [profileResourceFixture({ id: "unhydrated-author", name: "Unhydrated" })],
          }),
        ),
      )
      await waitReady()

      const beforeFlagRenders = tracked.renders
      patchPage(page => ({ ...page, hasMoreNewer: true }))
      expect(tracked.renders).toBeGreaterThan(beforeFlagRenders)

      patchPage(page => ({ ...page, hasMoreNewer: false }))
      await waitReady()
      const beforeEvictRenders = tracked.renders
      patchPage(page => ({ ...page, messages: page.messages.slice(1) }))
      expect(tracked.renders).toBeGreaterThan(beforeEvictRenders)

      tracked.hook.rerender({ targetProp: { ...resourceTarget, newAfterSeq: 3 } })
      await waitReady()
      const beforeAnchorAppendRenders = tracked.renders
      act(() => appendCanonicalTail(owner, channelMsg("m4", 4, packet.messages[0].authorId, "after anchor", 240)))
      expect(tracked.renders).toBeGreaterThan(beforeAnchorAppendRenders)

      tracked.hook.rerender({ targetProp: resourceTarget })
      await waitReady()
      const beforeRemoveRenders = tracked.renders
      act(() => owner.client.removeQueries({ queryKey: windowKey, exact: true }))
      expect(tracked.renders).toBeGreaterThan(beforeRemoveRenders)
    })
  })

  it("bumps windowCacheVersion once for a new speaker whose profile is already in DB so subsequent canonical channel updates keep displayWindowReady and windowReady true, then suppresses subsequent messages from that speaker", async () => {
    const owner = await setup()
    const bobProfile = profileResourceFixture({ id: "bob", name: "Bob", discriminator: "1001" })
    const aliceProfile = profileResourceFixture({ id: "alice", name: "Alice", discriminator: "1002" })
    const threadPacket = makeThreadPacket("text")
    threadPacket.messages = [channelMsg("tm1", 1, "bob", "bob first", 60)]
    threadPacket.profiles = [bobProfile]
    threadPacket.channel = { ...threadPacket.channel, messageCount: 1, lastMessageAt: ts(60) }
    await owner.publish(threadPacket)
    await act(async () => publishBundle(owner.client, resourceBundleFixture({ profiles: [aliceProfile] })))
    load.mockReturnValue(new Promise(() => {}))

    const readinessHistory: Array<{ displayWindowReady: boolean; windowReady: boolean }> = []
    await withTrackedResource(
      owner,
      { channelId: "c1", serverId: "s1" },
      async (tracked) => {
        await waitFor(() => expect(tracked.hook.result.current.windowReady).toBe(true))
        const rendersBeforeAliceFirst = tracked.renders
        const tokenBeforeAliceFirst = tracked.hook.result.current.windowDependencyToken
        readinessHistory.length = 0

        await act(async () => {
          appendCanonicalTail(owner, channelMsg("tm2", 2, "alice", "alice first in thread", 120))
          const existingChannel = owner.registry.collections.channels.get("c1")!
          await writeCommunityCollectionChanges(owner.registry, "channels", [
            { ...existingChannel, messageCount: 2, lastMessageAt: ts(120) },
          ])
        })

        expect(tracked.renders).toBeGreaterThan(rendersBeforeAliceFirst)
        expect(tracked.hook.result.current.windowDependencyToken).not.toBe(tokenBeforeAliceFirst)
        expect(tracked.hook.result.current.displayWindowReady).toBe(true)
        expect(tracked.hook.result.current.windowReady).toBe(true)
        expect(readinessHistory.every((entry) => entry.displayWindowReady && entry.windowReady)).toBe(true)

        const rendersBeforeAliceSecond = tracked.renders
        const tokenBeforeAliceSecond = tracked.hook.result.current.windowDependencyToken
        act(() => appendCanonicalTail(owner, channelMsg("tm3", 3, "alice", "alice second in thread", 180)))
        expect(tracked.renders).toBe(rendersBeforeAliceSecond)
        expect(tracked.hook.result.current.windowDependencyToken).toBe(tokenBeforeAliceSecond)
        expect(tracked.hook.result.current.displayWindowReady).toBe(true)
        expect(tracked.hook.result.current.windowReady).toBe(true)
      },
      (value) =>
        readinessHistory.push({ displayWindowReady: value.displayWindowReady, windowReady: value.windowReady }),
    )
  })

  it("does not suppress windowCacheVersion bumps when a tail-appended message contains an approval card", async () => {
    const owner = await setup()
    const packet = fixture()
    await owner.publish(packet)
    load.mockReturnValue(new Promise(() => {}))

    await withTrackedResource(owner, { channelId: "c1", serverId: "s1" }, async (tracked) => {
      const rendersBeforeApproval = tracked.renders
      const tokenBeforeApproval = tracked.hook.result.current.windowDependencyToken
      const authorId = packet.messages[0].authorId

      const approvalMsg = channelMsg("m-approval-2", 2, authorId, "approval request", 120, {
        approval: {
          friendshipId: "fr_1",
          status: "pending",
          waitingOn: "you",
          otherProfile: { id: authorId, name: "Peer", discriminator: "0001", image: null, avatarVersion: 0 },
          botProfile: { id: authorId, name: "Bot", discriminator: "0002", image: null, avatarVersion: 0 },
        },
      })
      act(() => appendCanonicalTail(owner, approvalMsg))
      expect(tracked.renders).toBeGreaterThan(rendersBeforeApproval)
      expect(tracked.hook.result.current.windowDependencyToken).not.toBe(tokenBeforeApproval)
      expect(tracked.hook.result.current.displayWindowReady).toBe(true)
    })
  })

  it("refetches entry when the cached window has evicted newer pages instead of short-circuiting recovery", async () => {
    const owner = await setup()
    const seeded = makeTail({ seqs: [50], readSeq: 50, boundary: [50, null], latestSeq: 100 })
    const msg50 = seeded.messages[0]
    const resource = await owner.publish(seeded)
    const entryOpts = conversationEntryOptions(owner.client, { ...target, newAfterSeq: 50 })
    owner.client.setQueryData(entryOpts.queryKey, resource)
    owner.client.setQueryData(resource.windowKey, {
      pages: [{
        messages: [{ id: "m50", seq: 50 }],
        hasMoreOlder: false,
        hasMoreNewer: false,
        newestCursor: `${msg50.createdAt}|m50`,
        latestSeq: 100,
      }],
      pageParams: [{ mode: "older", cursor: `${ts(51)}|m51` }],
    })
    const freshMsg100 = makeMsg(msg50, 100)
    load.mockResolvedValue({
      ...seeded,
      messages: [freshMsg100],
      page: closedPage(100, { hasMoreOlder: true, olderCursor: `${freshMsg100.createdAt}|m100` }),
    })
    const { Wrapper } = makeNavWrapper(owner.wrapper, "/c/channels/s1/c1")
    const hook = renderHook(() => useConversationEntry(target), { wrapper: Wrapper })
    try {
      await waitFor(() => expect(load).toHaveBeenCalled())
      await waitFor(() => {
        const data = owner.client.getQueryData<WindowCache>(resource.windowKey)
        expect(data?.pages[0]?.messages.some(m => m.id === "m100")).toBe(true)
      })
    } finally {
      hook.unmount()
    }
  })

  it("keeps retained user-scrolled window contiguous without pulling back or stitching a hole on >100 entry gap", async () => {
    const owner = await setup()
    const initialPacket = makeTail({ range: [1, 3], authorId: "peer", readSeq: 3, boundary: [3, null], latestSeq: 3 })
    const original = await owner.publish(initialPacket)
    removeEntries(owner.client)

    const mkMsg = (seq: number) => channelMsg(`m${seq}`, seq, "peer", `Body ${seq}`)
    const freshTail = Array.from({ length: 20 }, (_, i) => mkMsg(121 + i))
    const freshEntry = {
      ...initialPacket,
      messages: freshTail,
      readStateRevision: 6,
      page: closedPage(140, { hasMoreOlder: true, olderCursor: `${freshTail[0]!.createdAt}|${freshTail[0]!.id}` }),
    }
    const sinceMsgs = Array.from({ length: 50 }, (_, i) => mkMsg(4 + i))
    const heldEntry = deferred<typeof freshEntry>()
    load.mockImplementation((url: string) =>
      url.includes("entry=1")
        ? heldEntry.promise
        : Promise.resolve({
            profiles: initialPacket.profiles,
            messages: sinceMsgs,
            latestSeq: 140,
            hasMoreNewer: true,
            newerCursor: `${sinceMsgs.at(-1)!.createdAt}|${sinceMsgs.at(-1)!.id}`,
          }),
    )

    const hook = renderHook(() => useConversationEntry(target), { wrapper: owner.wrapper })
    try {
      act(() => hook.result.current.retainWindow())
      await act(async () => heldEntry.resolve(freshEntry))
      await waitFor(() => {
        const repair = owner.client.getQueryCache().find({ queryKey: [...original.windowKey, "reconcile"], exact: true })
        expect(repair?.state.status).toBe("success")
      })
      const data = owner.client.getQueryData<WindowCache>(original.windowKey)!
      const seqs = data.pages.flatMap((p) => p.messages.map((m) => m.seq!))
      expect(seqs).toEqual(Array.from({ length: 53 }, (_, i) => i + 1))
      expect(data.pages[0]?.hasMoreNewer).toBe(true)
      expect(data.pages[0]?.newestCursor).toBe(`${sinceMsgs.at(-1)!.createdAt}|${sinceMsgs.at(-1)!.id}`)
    } finally {
      hook.unmount()
    }
  })

  it("releases retainedWindowOwners synchronously on fast unmount or channel switch and ignores stale retainWindow calls", async () => {
    const owner = await setup()
    const original = await owner.publish()
    load.mockReturnValue(new Promise(() => {}))

    const hook = renderHook(() => useConversationEntry(target), { wrapper: owner.wrapper })
    const retain = hook.result.current.retainWindow
    act(() => {
      retain()
      expect(isMessageWindowRetained(owner.client, original.windowKey)).toBe(true)
      hook.unmount()
    })
    expect(isMessageWindowRetained(owner.client, original.windowKey)).toBe(false)

    act(() => retain())
    expect(isMessageWindowRetained(owner.client, original.windowKey)).toBe(false)
  })
})
