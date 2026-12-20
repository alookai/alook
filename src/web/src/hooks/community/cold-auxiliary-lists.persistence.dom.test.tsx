import "fake-indexeddb/auto"
import { createElement, type PropsWithChildren } from "react"
import { dehydrate, hydrate, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import {
  channelResourceFixture,
  forumFeedScenarioFixture,
  fullResourceBundleFixture,
  messageResourceFixture,
  profileResourceFixture,
  serverResourceFixture,
} from "@/test/community-resource-fixtures"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { canonicalChannelMembershipRow, canonicalChannelRow, canonicalServerRow, channelMembershipSchema, messageSchema, profileSchema } from "@/lib/community-db/schema"
import { communityKeys } from "@/lib/query-keys"
import { createIdbPersister, PERSIST_BUSTER } from "@/lib/query-persister"
import { pageListWindowComplete, readPageListWindow } from "@/lib/community/page-list-persistence"
import { boundPersistedMessageWindow, readPersistedMessageWindow } from "@/lib/community/messages/message-window-persistence"
import { useForumPostCounts } from "./use-forum-post-counts"
import { useForumTags, usePins, useThreads } from "./use-channel-panels"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async original => ({
  ...await original<typeof import("@/lib/api/client")>(),
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))
vi.mock("@/contexts/view-activity", () => ({ useConversationPresentation: () => true }))
vi.mock("./community-origin", () => ({ useCommunityOnlineAccount: () => true }))

const disposers: Array<() => void | Promise<void>> = []

beforeEach(() => {
  apiFetchMock.mockReset()
})

afterEach(async () => {
  await act(async () => {
    for (const dispose of disposers.splice(0)) await dispose()
  })
})

const BASE_SERVER_RESOURCE = serverResourceFixture({ id: "s1", ownerId: "u1" })
const BASE_TEXT_CHANNEL = channelResourceFixture({ id: "c1", serverId: "s1", name: "general", type: "text", creatorId: "u1" })
const BASE_FORUM_CHANNEL = channelResourceFixture({ id: "f1", serverId: "s1", name: "forum", type: "forum", creatorId: "u1" })
const BASE_DM_CHANNEL = channelResourceFixture({ id: "dm1", serverId: null, name: null, type: "dm", creatorId: "u1" })
const BASE_PROFILE = profileResourceFixture({ id: "u1", name: "Alice", discriminator: "0001" })

async function createOwner(account: string, restored?: Awaited<ReturnType<ReturnType<typeof createIdbPersister>["restoreClient"]>>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
  if (restored) hydrate(client, restored.clientState)
  const registry = createCommunityDbRegistry(client, account)
  await registry.preload()
  const unregister = registerCommunityDbRegistry(registry)
  disposers.push(unregister, registry.cleanup.bind(registry), () => client.clear())
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client }, createElement(CommunityDbProvider, { registry }, children))
  return { client, registry, wrapper }
}

function seedCanonicalBase(client: QueryClient, account: string) {
  client.setQueryData(communityKeys.communityDbCollection(account, "servers"), [canonicalServerRow(BASE_SERVER_RESOURCE)])
  client.setQueryData(communityKeys.communityDbCollection(account, "channels"), [
    canonicalChannelRow(BASE_TEXT_CHANNEL),
    canonicalChannelRow(BASE_FORUM_CHANNEL),
    canonicalChannelRow(BASE_DM_CHANNEL),
  ])
  client.setQueryData(communityKeys.communityDbCollection(account, "profiles"), [profileSchema.parse(BASE_PROFILE)])
  client.setQueryData(communityKeys.communityDbCollection(account, "channelMemberships"), [
    channelMembershipSchema.parse(canonicalChannelMembershipRow("dm1", account, "access", { source: "explicit" })),
  ])
}

async function roundTripIdb(account: string, client: QueryClient) {
  const persister = createIdbPersister(account)
  disposers.push(async () => { await persister.removeClient() })
  await persister.persistClient({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(client) })
  return { persister, restored: await persister.restoreClient() }
}

describe("cold auxiliary lists IDB persistence state machine", () => {
  it.each([false, true])("tags restores committed empty=%s state from IDB before delayed 503 failure", async (empty) => {
    const account = `aux-tags-${empty}`
    const first = await createOwner(account)
    seedCanonicalBase(first.client, account)
    apiFetchMock.mockResolvedValueOnce({ tags: empty ? [] : ["work", "catalog-only"] })

    const initial = renderHook(() => useForumTags("f1", true), { wrapper: first.wrapper })
    await waitFor(() => expect(initial.result.current.data?.tags).toEqual(empty ? [] : ["work", "catalog-only"]))
    initial.unmount()

    const { restored } = await roundTripIdb(account, first.client)
    expect(restored).toBeDefined()

    let rejectRefresh: ((err: Error) => void) | undefined
    apiFetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRefresh = reject }))
    const second = await createOwner(account, restored)
    const cold = renderHook(() => ({ ...useForumTags("f1", true) }), { wrapper: second.wrapper })
    await waitFor(() => expect(cold.result.current.data?.tags).toEqual(empty ? [] : ["work", "catalog-only"]))
    expect(cold.result.current.data?.observed).toBe(false)
    await waitFor(() => expect(rejectRefresh).toBeDefined())

    await act(async () => { rejectRefresh!(new Error("503 Auxiliary refresh unavailable")) })
    await waitFor(() => expect(cold.result.current.isError).toBe(true))
    expect(cold.result.current.data?.tags).toEqual(empty ? [] : ["work", "catalog-only"])
    cold.unmount()
  })

  it.each([false, true])("pins restores committed empty=%s state from IDB before delayed 503 failure and recovers on retry", async (empty) => {
    const account = `aux-pins-${empty}`
    const first = await createOwner(account)
    seedCanonicalBase(first.client, account)
    const msg = messageResourceFixture({ id: "m1", channelId: "c1", authorId: "u1", content: "Saved pins body" })
    const pinsPayload = {
      pins: empty ? [] : [{ id: "m1" }],
      resources: fullResourceBundleFixture(account, [BASE_SERVER_RESOURCE], [BASE_TEXT_CHANNEL], empty ? [] : [msg], [BASE_PROFILE]),
    }
    apiFetchMock.mockResolvedValueOnce(pinsPayload)

    const initial = renderHook(() => usePins("c1"), { wrapper: first.wrapper })
    await waitFor(() => expect(initial.result.current.data?.pins).toEqual(empty ? [] : [{ id: "m1" }]))
    expect(initial.result.current.pins.map(row => row.id)).toEqual(empty ? [] : ["m1"])
    initial.unmount()

    const { restored } = await roundTripIdb(account, first.client)
    let rejectRefresh!: (err: Error) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRefresh = reject }))
    const second = await createOwner(account, restored)
    const cold = renderHook(() => usePins("c1"), { wrapper: second.wrapper })
    await waitFor(() => expect(cold.result.current.pins.map(row => row.id)).toEqual(empty ? [] : ["m1"]))

    await act(async () => { rejectRefresh(new Error("503")) })
    await waitFor(() => expect(cold.result.current.isError).toBe(true))
    expect(cold.result.current.pins.map(row => row.id)).toEqual(empty ? [] : ["m1"])

    apiFetchMock.mockResolvedValueOnce(pinsPayload)
    await act(async () => { await cold.result.current.refetch() })
    await waitFor(() => expect(cold.result.current.isError).toBe(false))
    expect(cold.result.current.pins.map(row => row.id)).toEqual(empty ? [] : ["m1"])
    cold.unmount()
  })

  it.each([false, true])("threads restores committed empty=%s state from IDB before delayed 503 failure and recovers on retry", async (empty) => {
    const account = `aux-threads-${empty}`
    const first = await createOwner(account)
    seedCanonicalBase(first.client, account)
    const threadsPayload = forumFeedScenarioFixture("c1", {
      serverId: "s1",
      parentType: "text",
      threads: empty ? [] : [{
        id: "t1",
        parentMessageId: "m1",
        name: "Saved ordinary thread",
        creatorId: "u1",
        messageCount: 1,
        lastMessageAt: "2026-10-01T00:00:01.000Z",
      }],
      included: {
        parentMessages: empty ? [] : [{ id: "m1", authorId: "u1", content: "Saved threads body" }],
      },
      hasMore: false,
    })
    apiFetchMock.mockResolvedValueOnce(threadsPayload)

    const initial = renderHook(() => useThreads("c1"), { wrapper: first.wrapper })
    await waitFor(() => expect(initial.result.current.data?.threads.length).toBe(empty ? 0 : 1))
    expect(initial.result.current.threads.map(t => t.name)).toEqual(empty ? [] : ["Saved ordinary thread"])
    initial.unmount()

    const { restored } = await roundTripIdb(account, first.client)
    let rejectRefresh: ((err: Error) => void) | undefined
    apiFetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRefresh = reject }))
    const second = await createOwner(account, restored)
    const cold = renderHook(() => useThreads("c1"), { wrapper: second.wrapper })
    await waitFor(() => expect(cold.result.current.threads.map(t => t.name)).toEqual(empty ? [] : ["Saved ordinary thread"]))
    await waitFor(() => expect(rejectRefresh).toBeDefined())

    await act(async () => { rejectRefresh!(new Error("503")) })
    await waitFor(() => expect(cold.result.current.isError).toBe(true))
    expect(cold.result.current.threads.map(t => t.name)).toEqual(empty ? [] : ["Saved ordinary thread"])

    apiFetchMock.mockResolvedValueOnce(threadsPayload)
    await act(async () => { await cold.result.current.refetch() })
    await waitFor(() => expect(cold.result.current.isError).toBe(false))
    expect(cold.result.current.threads.map(t => t.name)).toEqual(empty ? [] : ["Saved ordinary thread"])
    cold.unmount()
  })

  it.each([false, true])("counts restores committed empty=%s state from IDB before delayed 503 failure and recovers on retry", async (empty) => {
    const account = `aux-counts-${empty}`
    const first = await createOwner(account)
    seedCanonicalBase(first.client, account)
    apiFetchMock.mockResolvedValueOnce({ serverId: "s1", counts: empty ? {} : { f1: 1 } })

    const initial = renderHook(() => useForumPostCounts("s1", true), { wrapper: first.wrapper })
    await waitFor(() => expect(initial.result.current.data).toEqual(empty ? {} : { f1: 1 }))
    initial.unmount()

    const { restored } = await roundTripIdb(account, first.client)
    let rejectRefresh: ((err: Error) => void) | undefined
    apiFetchMock
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRefresh = reject }))
      .mockRejectedValueOnce(new Error("503 retry"))
    const second = await createOwner(account, restored)
    const cold = renderHook(() => ({ ...useForumPostCounts("s1", true) }), { wrapper: second.wrapper })
    await waitFor(() => expect(cold.result.current.data).toEqual(empty ? {} : { f1: 1 }))

    await act(async () => { void cold.result.current.refetch() })
    await waitFor(() => expect(rejectRefresh).toBeDefined())
    await act(async () => { rejectRefresh!(new Error("503")) })
    await waitFor(() => expect(cold.result.current.isError).toBe(true))
    expect(cold.result.current.data).toEqual(empty ? {} : { f1: 1 })

    apiFetchMock.mockResolvedValueOnce({ serverId: "s1", counts: empty ? {} : { f1: 1 } })
    await act(async () => { await cold.result.current.refetch() })
    await waitFor(() => expect(cold.result.current.isError).toBe(false))
    expect(cold.result.current.data).toEqual(empty ? {} : { f1: 1 })
    cold.unmount()
  })

  it.each(["tags", "pins", "threads", "counts"] as const)("%s first read failure stays unknown without persisting fake empty state and recovers on retry", async (surface) => {
    const account = `aux-first-fail-${surface}`
    const owner = await createOwner(account)
    seedCanonicalBase(owner.client, account)
    apiFetchMock.mockRejectedValue(new Error("503 first read unavailable"))

    const hook = renderHook(() => {
      if (surface === "tags") return { ...useForumTags("f1", true) }
      if (surface === "pins") return usePins("c1")
      if (surface === "threads") return useThreads("c1")
      return { ...useForumPostCounts("s1", true) }
    }, { wrapper: owner.wrapper })

    await waitFor(() => expect(hook.result.current.isError).toBe(true), { timeout: 3_000 })
    expect(hook.result.current.data).toBeUndefined()

    const { restored } = await roundTripIdb(account, owner.client)
    const targetKey = surface === "tags" ? communityKeys.forumTags("f1")
      : surface === "pins" ? communityKeys.pins("c1")
      : surface === "threads" ? communityKeys.threads("c1")
      : communityKeys.forumPostCounts("s1")
    const persisted = restored?.clientState.queries.find(q => JSON.stringify(q.queryKey) === JSON.stringify(targetKey))
    expect(persisted).toBeUndefined()

    apiFetchMock.mockReset()
    if (surface === "tags") apiFetchMock.mockResolvedValueOnce({ tags: [] })
    else if (surface === "pins") apiFetchMock.mockResolvedValueOnce({ pins: [], resources: fullResourceBundleFixture(account, [BASE_SERVER_RESOURCE], [BASE_TEXT_CHANNEL], [], [BASE_PROFILE]) })
    else if (surface === "threads") apiFetchMock.mockResolvedValueOnce(forumFeedScenarioFixture("c1", { serverId: "s1", parentType: "text", threads: [], included: {}, hasMore: false }))
    else apiFetchMock.mockResolvedValueOnce({ serverId: "s1", counts: {} })

    await act(async () => { await hook.result.current.refetch() })
    await waitFor(() => expect(hook.result.current.isError).toBe(false))
    expect(hook.result.current.data).toBeDefined()
    hook.unmount()
  })
})

describe("known-empty page-list and DM cold-history boundary persistence", () => {
  it.each(["forum", "friends", "marked"] as const)("persists and restores known-empty %s window cleanly across IDB round-trip", async (surface) => {
    const account = `known-empty-${surface}`
    const client = new QueryClient()
    seedCanonicalBase(client, account)
    const key = surface === "forum" ? ["community", "channel", "f1", "threads", "feed", null]
      : surface === "friends" ? ["community", "friends"]
      : ["community", "inbox", "marked"]
    const value = surface === "forum"
      ? { pages: [{ serverId: "s1", parentType: "forum" as const, threads: [], hasMore: false }], pageParams: [null] }
      : surface === "friends" ? { ids: [] }
      : { marked: [] }
    client.setQueryData(key, value)

    const { restored } = await roundTripIdb(account, client)
    const entry = restored?.clientState.queries.find(q => JSON.stringify(q.queryKey) === JSON.stringify(key))
    expect(entry?.state.data).toEqual(value)
    const parsed = readPageListWindow(key, entry?.state.data)
    expect(parsed).toBeDefined()
    expect(pageListWindowComplete(parsed!, {
      servers: [canonicalServerRow(BASE_SERVER_RESOURCE)],
      channels: [canonicalChannelRow(BASE_FORUM_CHANNEL)],
      messages: [],
      profiles: [],
      friendships: [],
    })).toBe(true)
    client.clear()
  })

  it.each([
    { count: 3, label: "confirmed beginning (count=3, hasMoreOlder=false)" },
    { count: 20, label: "entry reaches history start first (count=20, hasMoreOlder=false)" },
  ])("persists and restores mobile DM cold-history boundary: $label", async ({ count }) => {
    const account = `dm-boundary-${count}`
    const client = new QueryClient()
    seedCanonicalBase(client, account)
    const messages = Array.from({ length: count }, (_, idx) => messageSchema.parse(messageResourceFixture({
      id: `dm-m-${idx + 1}`,
      channelId: "dm1",
      authorId: "u1",
      content: `DM history ${idx + 1}`,
      seq: idx + 1,
      createdAt: `2026-10-01T00:00:${String(idx).padStart(2, "0")}.000Z`,
    })))
    client.setQueryData(communityKeys.communityDbCollection(account, "messages"), messages)
    const key = communityKeys.channelMessages("dm1")
    client.setQueryData(key, {
      pages: [{
        messages: messages.map(m => ({ id: m.id, seq: m.seq })),
        hasMoreOlder: false,
        hasMoreNewer: false,
      }],
      pageParams: [{ mode: "newest" }],
    })

    const { restored } = await roundTripIdb(account, client)
    const stored = restored?.clientState.queries.find(q => JSON.stringify(q.queryKey) === JSON.stringify(key))
    expect(stored).toBeDefined()
    const window = readPersistedMessageWindow(key, stored!.state.data, stored!.state.dataUpdatedAt)
    expect(window).toBeDefined()
    const messageMap = new Map(messages.map(m => [m.id, m]))
    const bounded = boundPersistedMessageWindow(window!, messageMap, 50)
    expect(bounded).toBeDefined()
    expect(bounded!.data.pages).toHaveLength(1)
    expect(bounded!.data.pages[0].messages.map(m => m.id)).toEqual(messages.map(m => m.id))
    expect(bounded!.data.pages[0].hasMoreOlder).toBe(false)
    expect(bounded!.data.pages[0].olderCursor).toBeUndefined()
    client.clear()
  })
})
