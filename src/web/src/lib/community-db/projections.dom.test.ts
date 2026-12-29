import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import {
  categoryResourceFixture,
  channelResourceFixture,
  messageSeedFixture,
  serverDirectoryFixture,
  serverRailResponseFixture,
  serverResourceFixture,
} from "@/test/community-resource-fixtures"
import { dehydrate, QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query"
import React, { type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"

import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { createCommunityDbRegistry } from "./collections"
import { getMessageJoinSubscriptionHub } from "./message-join-hub"
import {
  CommunityDbProvider,
  useAttentionScopes,
  useOptionalAttentionScopes,
  useCanonicalCommunityIdentity,
  useCanonicalCommunityProfile,
  useCanonicalMessagesById,
  useCanonicalProfilesByUserId,
  useCanonicalProfilesProjection,
  useServerMemberProjection,
  getMemberReadState,
  useChannelRefDirectoryProjection,
  useDmProjection,
  useMessageWindowProjection,
  useNotificationSettingsProjection,
  useRouteChannelProjection,
  useServerRailProjection,
  useServerTreeProjection,
} from "./projections"
import {
  captureCommunityLiveSnapshotToken,
  ingestMessages,
  ingestServerDetail,
  ingestServers,
  projectCommunityWsEventToDb,
  publishCommunityGroupDmCreated,
  publishCommunityLiveSnapshot,
  restoreCommunityCollections,
  setCanonicalCommunityChannelMember,
} from "./sync"
import { PERSIST_BUSTER, readCommunityRestoredCollections } from "@/lib/query-persister"
import { canonicalChannelMembershipRow, canonicalChannelRow, profileSchema, serverMembershipKey, serverMembershipSchema, type AttentionScopeRow, type ChannelRow } from "./schema"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { writeCommunityCollectionRows } from "./write"

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

function makeWrapper(
  client: QueryClient,
  registry?: ReturnType<typeof createCommunityDbRegistry>,
  strict = false,
) {
  return function ProjectionWrapper({ children }: { children: ReactNode }) {
    const content = registry ? React.createElement(CommunityDbProvider, { registry }, children) : children
    const tree = React.createElement(QueryClientProvider, { client }, content)
    return strict ? React.createElement(React.StrictMode, null, tree) : tree
  }
}

async function createProjectionHarness(options: {
  accountId?: string
  preload?: boolean
  waitForRestore?: Promise<void>
  strict?: boolean
  seed?: (client: QueryClient) => void
} = {}) {
  const accountId = options.accountId ?? "viewer"
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  options.seed?.(client)
  const registry = createCommunityDbRegistry(
    client,
    accountId,
    options.waitForRestore ? { waitForRestore: options.waitForRestore } : undefined,
  )
  cleanups.push(async () => {
    await registry.cleanup()
    client.clear()
  })
  if (options.preload !== false) {
    await registry.preload()
  }
  const wrapper = makeWrapper(client, registry, options.strict)
  return {
    client,
    registry,
    wrapper,
    renderHook<TResult, TProps = unknown>(
      callback: (props: TProps) => TResult,
      hookOptions?: { initialProps?: TProps },
    ) {
      const view = renderHook(callback, { wrapper, ...hookOptions })
      cleanups.push(() => view.unmount())
      return view
    },
    render(element: React.ReactElement) {
      const view = render(element, { wrapper })
      cleanups.push(() => view.unmount())
      return view
    },
    seedServers(servers: Array<{ id: string; name: string; initial?: string; position?: number; ownerId?: string }>) {
      ingestServers(registry, serverRailResponseFixture({
        servers: servers.map((server) => ({
          id: server.id,
          name: server.name,
          initial: server.initial ?? server.name[0] ?? "S",
          active: false,
          unread: false,
          mentions: 0,
          ownerId: server.ownerId ?? accountId,
          ...(server.position !== undefined ? { position: server.position } : {}),
        })),
      }, accountId))
    },
    seedMessages(channelId: string, rows: Parameters<typeof messageSeedFixture>[1]) {
      return ingestMessages(registry, channelId, messageSeedFixture(channelId, rows))
    },
  }
}

describe("community DB projections", () => {
  it("updates attention without rebuilding rail order or unrelated tree categories", async () => {
    const h = await createProjectionHarness()
    h.seedServers([{ id: "s1", name: "Server" }])
    ingestServerDetail(h.registry, serverDirectoryFixture({ id: "s1", name: "Server", categories: [
      { id: "a", name: "A", channels: [{ id: "c1", name: "One", active: false, unread: false }] },
      { id: "b", name: "B", channels: [{ id: "c2", name: "Two", active: false, unread: false }] },
    ] }))
    const view = h.renderHook(() => ({ rail: useServerRailProjection(), tree: useServerTreeProjection("s1") }))
    await waitFor(() => expect(view.result.current.tree?.categories).toHaveLength(2))
    const order = view.result.current.rail!.topOrder, folders = view.result.current.rail!.folders
    const unrelated = view.result.current.tree!.categories.find(row => row.id === "b")
    await act(async () => { await writeCommunityCollectionRows(h.registry, "attentionScopes", [{ scopeId: "c1", channelId: "c1", serverId: "s1", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 1, lastAttentionSeq: 1, attentionCount: 2 }], row => row.scopeId) })
    await waitFor(() => expect(view.result.current.rail?.servers[0]).toMatchObject({ unread: true, mentions: 2 }))
    expect(view.result.current.tree?.categories[0].channels[0].unread).toBe(true)
    expect(view.result.current.rail!.topOrder).toBe(order)
    expect(view.result.current.rail!.folders).toBe(folders)
    expect(view.result.current.tree!.categories.find(row => row.id === "b")).toBe(unrelated)
  })

  it("preserves the real fetcher when a passive tree mounts after a read and the key is invalidated", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const key = communityKeys.server("srv")
    const queryFn = vi.fn().mockResolvedValue({ schemaVersion: BUSINESS_SCHEMA_VERSION, accountId: "viewer", serverId: "srv", categoryIds: [], channelIds: [] })
    const owner = new QueryObserver(client, { queryKey: key, queryFn, staleTime: Infinity })
    const release = owner.subscribe(() => {})
    cleanups.push(() => {
      release()
      client.clear()
    })
    await owner.refetch()
    const view = renderHook(() => useServerTreeProjection("srv"), { wrapper: makeWrapper(client) })
    cleanups.push(() => view.unmount())
    await act(async () => { await client.invalidateQueries({ queryKey: key, exact: true }) })
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(client.getQueryState(key)?.status).toBe("success")
  })
  it("subscribes to an empty server cache without a missing query function warning", async () => {
    const client = new QueryClient()
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    cleanups.push(() => {
      client.clear()
      error.mockRestore()
    })
    const view = renderHook(() => useServerTreeProjection(null), { wrapper: makeWrapper(client) })
    cleanups.push(() => view.unmount())
    await act(async () => {})
    expect(error.mock.calls.flat().join(" ")).not.toContain("queryFn")
    expect(view.result.current).toBeUndefined()
  })
  it("carries native preparation and failure through member reads and recovers from actual canonical data", async () => {
    let reject!: (error: Error) => void
    const h = await createProjectionHarness({
      preload: false,
      waitForRestore: new Promise<void>((_resolve, rejectPromise) => { reject = rejectPromise }),
    })
    const rendered = h.renderHook(() => {
      const profiles = useCanonicalProfilesProjection(["peer"])
      const disabled = useServerMemberProjection(null, [])
      return { profiles, disabled, state: getMemberReadState(true, { pending: false, failed: false }, [profiles], ["peer"], profiles.resourceProfiles) }
    })
    await waitFor(() => expect(rendered.result.current.profiles.isLoading).toBe(true))
    expect(rendered.result.current.state).toEqual({ loading: true, failed: false })
    expect(rendered.result.current.disabled).toMatchObject({ isEnabled: false, isReady: true })
    await act(async () => reject(new Error("controlled profile restore failure")))
    await waitFor(() => expect(rendered.result.current.profiles.isError).toBe(true))
    expect(rendered.result.current.state).toEqual({ loading: false, failed: true })
    await act(async () => writeCommunityCollectionRows(h.registry, "profiles", [profileSchema.parse({ id: "peer", name: "Peer", discriminator: "0042", avatar: "P", avatarVersion: 1 })], row => row.id))
    await waitFor(() => expect(rendered.result.current.state).toEqual({ loading: false, failed: false }))
    expect(rendered.result.current.profiles.data.get("peer")?.discriminator).toBe("0042")
  })

  it("keeps ready profile rows visible through native sync failure and clears the problem on canonical recovery", async () => {
    const h = await createProjectionHarness({ preload: false })
    const key = communityKeys.communityDbCollection(h.registry.scopeId, "profiles")
    const profile = profileSchema.parse({ id: "peer", name: "Peer", discriminator: "0042", avatar: "P", avatarVersion: 1 })
    h.client.setQueryData(key, [profile])
    const view = h.renderHook(() => {
      const profiles = useCanonicalProfilesProjection(["peer"])
      return { profiles, state: getMemberReadState(true, { pending: false, failed: false }, [profiles], ["peer"], profiles.resourceProfiles) }
    })
    await waitFor(() => expect(view.result.current.state).toEqual({ loading: false, failed: false }))
    await act(async () => {
      await expect(h.client.query({ queryKey: key, queryFn: async () => { throw new Error("controlled profile sync failure") }, staleTime: 0 })).rejects.toThrow("controlled profile sync failure")
    })
    await waitFor(() => expect(view.result.current.state).toEqual({ loading: false, failed: true }))
    expect(view.result.current.profiles).toMatchObject({ isReady: true, isSyncError: true, isLoadingError: false, isCrashed: false })
    expect(view.result.current.profiles.data.get("peer")).toMatchObject({ name: "Peer", discriminator: "0042" })
    await act(async () => h.client.setQueryData(key, [{ ...profile, name: "Recovered" }]))
    await waitFor(() => expect(view.result.current.state).toEqual({ loading: false, failed: false }))
    expect(view.result.current.profiles.data.get("peer")?.name).toBe("Recovered")
  })

  it("recovers the native message join after every required source receives canonical data", async () => {
    let reject!: (error: Error) => void
    const h = await createProjectionHarness({
      preload: false,
      waitForRestore: new Promise<void>((_resolve, fail) => { reject = fail }),
    })
    const view = h.renderHook(() => useMessageWindowProjection("c1", ["selected"], []))
    await act(async () => reject(new Error("controlled joined restore failure")))
    await waitFor(() => expect(view.result.current.status).toBe("error"))
    await act(async () => h.seedMessages("c1", [{ id: "selected", type: "chat", content: "Recovered" }]))
    expect(view.result.current.status).toBe("error")
    await act(async () => ingestServerDetail(h.registry, serverDirectoryFixture({ id: "srv", name: "Server", categories: [
      { id: "cat", name: "Category", channels: [{ id: "c1", name: "Text", active: false, unread: false }] },
    ] })))
    await waitFor(() => expect(view.result.current.status).toBe("ready"))
    expect(view.result.current.canonicalMessages).toMatchObject([{ id: "selected", content: "Recovered" }])
  })

  it("does not turn presence-only or disabled snapshots into complete member handles", async () => {
    const h = await createProjectionHarness()
    h.registry.runtime.ws.setState((state) => ({ ...state, presenceByUserId: new Map([["peer", "online"]]) }))
    const rendered = h.renderHook(() => ({ profiles: useCanonicalProfilesProjection(["peer"]), disabled: useServerMemberProjection(null, []) }))
    await waitFor(() => expect(rendered.result.current.profiles.isReady).toBe(true))
    const { profiles, disabled } = rendered.result.current
    expect(profiles.data.get("peer")).toMatchObject({ id: "peer", presence: "online" })
    expect(getMemberReadState(true, { pending: false, failed: false }, [profiles], ["peer"], profiles.resourceProfiles)).toEqual({ loading: false, failed: true })
    expect(getMemberReadState(true, { pending: false, failed: false }, [profiles], [], profiles.resourceProfiles)).toEqual({ loading: false, failed: false })
    expect(getMemberReadState(true, { pending: false, failed: false }, [disabled], [], profiles.resourceProfiles)).toEqual({ loading: true, failed: false })
    expect(getMemberReadState(false, { pending: true, failed: true }, [disabled], ["peer"], profiles.resourceProfiles)).toEqual({ loading: false, failed: false })
  })
  it("keeps disabled channel arrays unresolved and active empty selections empty while restore is pending", async () => {
    let release!: () => void
    const h = await createProjectionHarness({
      preload: false,
      waitForRestore: new Promise<void>((resolve) => { release = resolve }),
    })
    cleanups.push(() => release())
    const observations: Array<{ array: ReturnType<typeof useMessageWindowProjection>["canonicalMessages"]; map: ReturnType<typeof useCanonicalMessagesById> }> = []
    const rendered = h.renderHook(() => {
      const array = useMessageWindowProjection("c1", ["selected"], []).canonicalMessages, map = useCanonicalMessagesById(["selected"])
      observations.push({ array, map })
      return { array, map, nullScope: useMessageWindowProjection(null, [], []).canonicalMessages, emptyScope: useMessageWindowProjection("", [], []).canonicalMessages }
    })
    expect(observations[0]?.array).toEqual([])
    expect(observations[0]?.map?.size).toBe(0)
    await act(async () => { release(); await h.registry.preload() })
    await waitFor(() => expect(rendered.result.current.array).toEqual([]))
    expect(rendered.result.current.map?.size).toBe(0)
    expect(rendered.result.current.nullScope).toBeUndefined()
    expect(rendered.result.current.emptyScope).toBeUndefined()
  })
  it("projects only selected message IDs, observes their updates and selects none for an empty window", async () => {
    const h = await createProjectionHarness()
    h.seedMessages("c1", [{ id: "selected", type: "chat", content: "Before" }])
    h.seedMessages("other", [{ id: "unrelated", type: "chat", content: "Foreign" }])
    const rendered = h.renderHook(({ ids }: { ids: readonly string[] }) => useCanonicalMessagesById(ids), {
      initialProps: { ids: ["selected"] },
    })
    await waitFor(() => expect([...rendered.result.current?.keys() ?? []]).toEqual(["selected"]))
    act(() => h.seedMessages("c1", [{ id: "selected", type: "chat", content: "After" }]))
    await waitFor(() => expect(rendered.result.current?.get("selected")?.content).toBe("After"))
    expect(h.registry.collections.messages.get("unrelated")?.content).toBe("Foreign")
    rendered.rerender({ ids: [] })
    await waitFor(() => expect(rendered.result.current?.size).toBe(0))
  })
  it("keeps a surviving StrictMode consumer live and cleans derived queries before their owner facts", async () => {
    const h = await createProjectionHarness({ strict: true })
    h.seedServers([{ id: "s1", name: "Before" }])
    const first = h.renderHook(useServerRailProjection)
    const survivor = h.renderHook(useServerRailProjection)
    const errors = vi.spyOn(console, "error")
    cleanups.push(() => errors.mockRestore())
    await waitFor(() => expect(survivor.result.current?.servers[0]?.name).toBe("Before"))
    first.unmount()
    act(() => h.seedServers([{ id: "s1", name: "After" }]))
    await waitFor(() => expect(survivor.result.current?.servers[0]?.name).toBe("After"))
    survivor.unmount()
    await h.registry.cleanup()
    expect(h.registry.collections.servers.size).toBe(0)
    expect(errors.mock.calls.filter(([message]) => String(message).includes("Live Query Error"))).toEqual([])
  })
  it("does not subscribe the server rail to message bodies but still observes server changes", async () => {
    const h = await createProjectionHarness()
    h.seedServers([{ id: "s1", name: "Server" }])
    let renders = 0
    const rendered = h.renderHook(() => {
      renders += 1
      return useServerRailProjection()
    })
    await waitFor(() => expect(rendered.result.current?.servers[0]?.name).toBe("Server"))
    const before = rendered.result.current
    const beforeRenders = renders
    await act(async () => {
      h.seedMessages("unrelated-channel", [{ id: "m1", type: "chat", content: "First" }])
      h.seedMessages("unrelated-channel", [{ id: "m1", type: "chat", content: "Changed" }])
    })
    expect(h.registry.collections.messages.get("m1")?.content).toBe("Changed")
    expect(rendered.result.current).toBe(before)
    expect(renders).toBe(beforeRenders)

    await act(async () => h.seedServers([{ id: "s1", name: "Renamed" }]))
    await waitFor(() => expect(rendered.result.current?.servers[0]?.name).toBe("Renamed"))
  })

  it("keeps every projection unresolved without a registry owner", () => {
    const client = new QueryClient()
    const rendered = renderHook(() => ({
      rail: useServerRailProjection(),
      tree: useServerTreeProjection("s1"),
      dms: useDmProjection(),
      route: useRouteChannelProjection("c1"),
      messages: useMessageWindowProjection("c1", ["m1"], []).canonicalMessages,
      messagesById: useCanonicalMessagesById(),
      notifications: useNotificationSettingsProjection(),
      directory: useChannelRefDirectoryProjection(),
    }), { wrapper: makeWrapper(client) })
    cleanups.push(() => {
      rendered.unmount()
      client.clear()
    })

    expect(rendered.result.current).toEqual({
      rail: undefined,
      tree: undefined,
      dms: undefined,
      route: undefined,
      messages: undefined,
      messagesById: undefined,
      notifications: undefined,
      directory: undefined,
    })
  })

  it("uses an explicit preview profile map instead of canonical presence", () => {
    const preview = new Map([[
      "preview",
      { id: "preview", name: "Preview", discriminator: "0001", avatar: "P", avatarVersion: 1 },
    ]])
    const PreviewOwner = CommunityPreviewProfileOwner as React.ComponentType<{
      profiles: typeof preview
      children?: ReactNode
    }>
    const wrapper = ({ children }: { children: ReactNode }) => React.createElement(
      PreviewOwner,
      { profiles: preview },
      children,
    )
    const rendered = renderHook(useCanonicalProfilesByUserId, { wrapper })
    expect(rendered.result.current).toBe(preview)
    rendered.unmount()
  })

  it("requires completed detail before projecting a rail server tree", async () => {
    const h = await createProjectionHarness()
    h.seedServers([{ id: "s1", name: "Server" }])
    const rendered = h.renderHook(() => useServerTreeProjection("s1"))

    expect(rendered.result.current).toBeUndefined()
    act(() => ingestServerDetail(h.registry, serverDirectoryFixture({
      id: "s1",
      name: "Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [],
    })))
    await waitFor(() => expect(rendered.result.current).toMatchObject({
      id: "s1",
      categories: [],
    }))

    act(() => h.seedServers([{ id: "s1", name: "Server renamed" }]))
    await waitFor(() => expect(rendered.result.current?.name).toBe("Server renamed"))
  })

  it("keeps the canonical rail in server-list order instead of collection-key order", async () => {
    const legacyServers = [
      {
        id: "z-first",
        position: 0,
        name: "First",
        discriminator: "0001",
        description: "",
        ownerId: "viewer",
        icon: null,
        official: false,
        isOwner: true,
      },
      {
        id: "a-second",
        position: 1,
        name: "Second",
        discriminator: "0001",
        description: "",
        ownerId: "viewer",
        icon: null,
        official: false,
        isOwner: true,
      },
    ]
    const h = await createProjectionHarness({
      preload: false,
      seed: (client) => {
        client.setQueryData(communityKeys.communityDbCollection("viewer", "servers"), legacyServers)
        client.setQueryData(
          communityKeys.communityDbCollection("viewer", "serverMemberships"),
          legacyServers.map((server) => ({
            id: `${server.id}:viewer`,
            serverId: server.id,
            userId: "viewer",
            role: "owner",
            memberId: `member-${server.id}`,
            viewer: true,
          })),
        )
      },
    })
    const input = readCommunityRestoredCollections({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(h.client) }, "viewer")
    await restoreCommunityCollections(h.registry, input)
    h.registry.captureRestoredCollections(input)
    await h.registry.preload()
    const rendered = h.renderHook(useServerRailProjection)

    await waitFor(() => expect(rendered.result.current?.servers.map((server) => server.id))
      .toEqual(["z-first", "a-second"]))

    act(() => h.seedServers([
      { id: "z-first", position: 0, name: "First", initial: "F" },
      { id: "a-second", position: 1, name: "Second", initial: "S" },
    ]))

    await waitFor(() => expect(rendered.result.current?.servers.map((server) => server.id))
      .toEqual(["z-first", "a-second"]))
  })

  it("projects the complete canonical graph through every read model", async () => {
    const h = await createProjectionHarness({
      preload: false,
      seed: (client) => {
        const collection = (name: string, rows: unknown[]) => client.setQueryData(
          communityKeys.communityDbCollection("viewer", name),
          rows,
        )
        collection("servers", [serverResourceFixture({
          id: "s1", position: 0, name: "Server", discriminator: "0001", description: "desc",
          ownerId: "owner", icon: null, official: true, isOwner: false,
        })])
        collection("serverMemberships", [{
          id: "s1:viewer", serverId: "s1", userId: "viewer", role: "member", viewer: true, memberId: "member-s1",
        }])
        collection("categories", [
          { ...categoryResourceFixture({ id: "cat2", serverId: "s1", name: "Later", position: 2 }), pending: false },
          { ...categoryResourceFixture({ id: "cat1", serverId: "s1", name: "General", position: 1 }), pending: false },
        ])
        const channelBase = {
          ...channelResourceFixture({ serverId: "s1", position: 1 }), muted: false, tags: [], pending: false,
        }
        collection("channels", [
          { ...channelBase, id: "c2", serverId: "s1", categoryId: "cat1", name: "later", type: "text", position: 2 },
          { ...channelBase, id: "c1", serverId: "s1", categoryId: "cat1", name: "chat", type: "text", position: 1 },
          { ...channelBase, id: "forum2", serverId: "s1", categoryId: null, name: "later forum", type: "forum", position: 2 },
          { ...channelBase, id: "forum1", serverId: "s1", categoryId: null, name: "forum", type: "forum", position: 1 },
          { ...channelBase, id: "thread1", serverId: "s1", categoryId: null, name: "thread", type: "thread", parentChannelId: "forum1" },
          { ...channelBase, id: "dm1", serverId: null, categoryId: null, name: "Peer", type: "dm", preview: "hello", lastMessageAt: "2026-09-25T00:00:00.000Z" },
          { ...channelBase, id: "dm-no-read-state", serverId: null, categoryId: null, name: "Quiet", type: "dm", lastMessageAt: "2026-09-25T00:00:01.000Z" },
          { ...channelBase, id: "dm-no-member", serverId: null, categoryId: null, name: "Missing", type: "dm" },
          { ...channelBase, id: "dm-no-profile", serverId: null, categoryId: null, name: "Missing profile", type: "dm" },
        ])
        collection("channelMemberships", [
          { id: "dm1:viewer:access", channelId: "dm1", userId: "viewer", relation: "access", source: "added" },
          { id: "dm1:peer:access", channelId: "dm1", userId: "peer", relation: "access", source: "added" },
          { id: "dm-no-read-state:quiet:access", channelId: "dm-no-read-state", userId: "quiet", relation: "access", source: "added" },
          { id: "dm-no-profile:ghost:access", channelId: "dm-no-profile", userId: "ghost", relation: "access", source: "added" },
        ])
        collection("profiles", [
          { id: "viewer", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 1 },
          { id: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 2 },
          { id: "quiet", name: "Quiet", discriminator: "0003", avatar: "Q", avatarVersion: 1 },
        ])
        collection("messages", messageSeedFixture("c1", [
          { id: "m2", channelId: "c1", type: "chat", authorId: "peer", content: "second", seq: 2 },
          { id: "m1", channelId: "c1", type: "chat", authorId: "peer", content: "first", seq: 1 },
        ]))
        collection("readStates", [{
          channelId: "dm1", lastReadMessageId: null, lastReadAt: "2026-09-25T00:00:00.000Z",
          lastReadSeq: 7,
        }, {
          channelId: "c1", lastReadMessageId: "m1", lastReadAt: "2026-09-25T00:00:01.000Z",
          lastReadSeq: 1,
        }])
        collection("attentionScopes", [
          { scopeId: "c1", channelId: "c1", serverId: "s1", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 2, attentionCount: 2, lastAttentionSeq: 2 },
          { scopeId: "dm1", channelId: "dm1", serverId: null, parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 8, attentionCount: 0, lastAttentionSeq: null },
        ])
        collection("readStateClock", [{ id: "account", revision: 1 }])
        collection("folders", [
          { id: "f2", name: "Later" },
          { id: "f1", name: "Folder" },
        ])
        collection("folderItems", [
          { id: "f1:missing", folderId: "f1", serverId: "missing", position: 2 },
          { id: "f1:s1", folderId: "f1", serverId: "s1", position: 1 },
        ])
        collection("notificationSettings", [
          { id: "server:s1", serverId: "s1", level: "all" },
          { id: "channel:c1", channelId: "c1", level: "mentions" },
        ])
        client.setQueryData(communityKeys.server("s1"), {
          schemaVersion: BUSINESS_SCHEMA_VERSION, accountId: "viewer", serverId: "s1", categoryIds: ["cat1", "cat2"], channelIds: ["c1", "c2", "forum1", "forum2"],
        })
      },
    })
    const input = readCommunityRestoredCollections({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(h.client) }, "viewer")
    await h.registry.preload()
    h.registry.runtime.ws.setState((state) => ({ ...state, ...{ presenceByUserId: new Map([["peer", "online"]]) } }))
    h.registry.captureRestoredCollections(input)
    const rendered = h.renderHook(() => ({
      rail: useServerRailProjection(),
      tree: useServerTreeProjection("s1"),
      dms: useDmProjection(),
      route: useRouteChannelProjection("c1"),
      messages: useMessageWindowProjection("c1", ["m1", "m2"], []).canonicalMessages,
      messagesById: useCanonicalMessagesById(),
      notifications: useNotificationSettingsProjection(),
      profiles: useCanonicalProfilesByUserId(),
      profile: useCanonicalCommunityProfile("peer"),
      directory: useChannelRefDirectoryProjection(),
    }))
    expect(rendered.result.current.rail?.servers).toEqual([
      expect.objectContaining({ id: "s1", name: "Server", unread: true, mentions: 2 }),
    ])
    expect(rendered.result.current.rail?.folders).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "f1", servers: [expect.objectContaining({ id: "s1" })] }),
    ]))
    expect(rendered.result.current.tree?.categories).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "cat1", channels: expect.arrayContaining([expect.objectContaining({ id: "c1" })]) }),
      expect.objectContaining({ id: "__uncategorized__", channels: expect.arrayContaining([expect.objectContaining({ id: "forum1" })]) }),
    ]))
    expect(rendered.result.current.dms).toEqual([
      expect.objectContaining({
        id: "dm-no-read-state",
        userId: "quiet",
        activityAt: "2026-09-25T00:00:01.000Z",
      }),
      expect.objectContaining({
        id: "dm1",
        userId: "peer",
        activityAt: "2026-09-25T00:00:00.000Z",
        lastUnreadSeq: 8,
      }),
    ])
    expect(rendered.result.current.dms?.find((dm) => dm.id === "dm-no-read-state"))
      .not.toHaveProperty("lastUnreadSeq")
    expect(rendered.result.current.route?.id).toBe("c1")
    expect(rendered.result.current.messages?.map((message) => message.id)).toEqual(["m1", "m2"])
    expect(rendered.result.current.messagesById?.get("m2")?.content).toBe("second")
    expect(rendered.result.current.notifications).toMatchObject({
      server: { s1: "All Messages" },
      channel: { c1: "Only @mentions" },
    })
    expect(h.registry.collections.readStates.get("c1")).toMatchObject({
      lastReadMessageId: "m1",
      lastReadAt: "2026-09-25T00:00:01.000Z",
      lastReadSeq: 1,
    })
    expect(rendered.result.current.profiles.get("peer")?.id).toBe("peer")
    expect(rendered.result.current.profiles.get("peer")?.presence).toBe("online")
    expect(rendered.result.current.profile?.name).toBe("Peer")
    expect(rendered.result.current.directory).toEqual([
      expect.objectContaining({ id: "s1", channels: expect.arrayContaining([
        expect.objectContaining({ id: "c1" }),
        expect.objectContaining({ id: "forum1" }),
      ]) }),
    ])

    rendered.unmount()
    h.registry.runtime.ws.actions.reset()
    expect(h.registry.hasRestoredCollection("channels")).toBe(true)
  })

  it("preserves thread participants when joining a child channel onto a forum opener message", async () => {
    const h = await createProjectionHarness()
    const participants = [
      { id: "usr_alice", name: "Alice", avatar: null, avatarVersion: 1 },
      { id: "usr_bob", name: "Bob", avatar: "https://cdn.example.com/bob.png", avatarVersion: 2 },
    ]
    await writeCommunityCollectionRows(h.registry, "channels", [
      canonicalChannelRow(channelResourceFixture({ id: "forum", type: "forum", creatorId: "usr_alice" })),
      canonicalChannelRow({
        ...channelResourceFixture({
          id: "post-1",
          type: "thread",
          name: "Post Title",
          parentChannelId: "forum",
          parentMessageId: "opener-1",
          messageCount: 3,
          creatorId: "usr_alice",
        }),
        tags: ["bug"],
        firstMessageId: "reply-1",
        participantCount: 4,
      }),
    ], row => row.id)
    h.seedMessages("forum", [{
      id: "opener-1",
      seq: 1,
      type: "chat",
      authorId: "usr_alice",
      content: "Post Title",
      thread: {
        id: "post-1",
        name: "Post Title",
        messageCount: 3,
        tags: ["bug"],
        firstMessageId: "reply-1",
        participants,
        participantCount: 4,
      },
    }])
    const view = h.renderHook(() => ({
      window: useMessageWindowProjection("forum", ["opener-1"], []),
      byId: useCanonicalMessagesById(["opener-1"]),
    }))
    await waitFor(() => expect(view.result.current.window.canonicalMessages).toHaveLength(1))
    expect(view.result.current.window.canonicalMessages?.[0]?.thread).toMatchObject({
      id: "post-1",
      messageCount: 3,
      tags: ["bug"],
      firstMessageId: "reply-1",
      participantCount: 4,
      participants,
    })
    expect(view.result.current.byId?.get("opener-1")?.thread?.participants).toEqual([
      { id: "usr_alice", name: "Alice", avatar: "A", avatarVersion: 1 },
      { id: "usr_bob", name: "Bob", avatar: "https://cdn.example.com/bob.png", avatarVersion: 2 },
    ])
  })

  it("keeps DM projections stable across unrelated presence updates and server attention changes", async () => {
    const h = await createProjectionHarness()

    const profiles = [
      profileSchema.parse({ id: "viewer", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 1 }),
      ...Array.from({ length: 500 }, (_, i) =>
        profileSchema.parse({ id: `u-${i}`, name: `User${i}`, discriminator: String(i + 1).padStart(4, "0"), avatar: "U", avatarVersion: 1 }),
      ),
    ]
    const dmChannels = Array.from({ length: 300 }, (_, i) =>
      canonicalChannelRow(channelResourceFixture({
        id: `dm-${i}`,
        serverId: null,
        type: "dm",
        name: null,
        lastMessageAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      })),
    )
    const dmMemberships = dmChannels.flatMap((dm, i) => [
      canonicalChannelMembershipRow(dm.id, "viewer", "access", { source: "explicit" }),
      canonicalChannelMembershipRow(dm.id, `u-${i}`, "access", { source: "explicit" }),
    ])
    const attentionScopes: AttentionScopeRow[] = Array.from({ length: 200 }, (_, i) => ({
      scopeId: `srv-ch-${i}`,
      channelId: `srv-ch-${i}`,
      serverId: "s-other",
      parentChannelId: null,
      ordinaryUnread: false,
      lastUnreadSeq: 0,
      lastAttentionSeq: null,
      attentionCount: 0,
    }))

    await writeCommunityCollectionRows(h.registry, "profiles", profiles, (r) => r.id)
    await writeCommunityCollectionRows(h.registry, "channels", dmChannels, (r) => r.id)
    await writeCommunityCollectionRows(h.registry, "channelMemberships", dmMemberships, (r) => r.id)
    await writeCommunityCollectionRows(h.registry, "attentionScopes", attentionScopes, (r) => r.scopeId)

    const view = h.renderHook(() => useDmProjection())
    const localeCompareSpy = vi.spyOn(String.prototype, "localeCompare")
    cleanups.push(() => localeCompareSpy.mockRestore())
    await waitFor(() => expect(view.result.current?.length).toBe(300))
    const before = view.result.current
    localeCompareSpy.mockClear()

    await act(async () => {
      h.registry.runtime.ws.actions.setPresence("u-499", "online")
      await Promise.resolve()
    })
    expect(view.result.current).toBe(before)
    expect(localeCompareSpy).not.toHaveBeenCalled()

    await act(async () => {
      const nextAttention = attentionScopes.map((s, i) =>
        i === 0 ? { ...s, ordinaryUnread: true, lastUnreadSeq: 5 } : s,
      )
      await writeCommunityCollectionRows(h.registry, "attentionScopes", nextAttention, (r) => r.scopeId)
    })
    expect(view.result.current).toBe(before)
    expect(localeCompareSpy).not.toHaveBeenCalled()
  })

  it("keeps server rail and tree projections isolated from non-viewer memberships and other servers' attention", async () => {
    const h = await createProjectionHarness()
    h.seedServers(Array.from({ length: 40 }, (_, i) => ({ id: `s-${i}`, name: `Srv ${i}`, initial: "S" })))
    ingestServerDetail(
      h.registry,
      serverDirectoryFixture({
        id: "s-0",
        name: "Srv 0",
        categories: [{ id: "cat-0", name: "General", channels: [{ id: "ch-0", name: "general", active: false, unread: false }] }],
      }),
    )

    let railRenders = 0
    let treeRenders = 0
    const view = h.renderHook(() => {
      railRenders += 1
      treeRenders += 1
      return {
        rail: useServerRailProjection(),
        tree: useServerTreeProjection("s-0"),
      }
    })

    await waitFor(() => {
      expect(view.result.current.rail?.servers).toHaveLength(40)
      expect(view.result.current.tree?.id).toBe("s-0")
    })
    const railBefore = view.result.current.rail?.servers
    const railRendersBefore = railRenders
    await act(async () => {
      await writeCommunityCollectionRows(
        h.registry,
        "serverMemberships",
        [
          ...h.registry.collections.serverMemberships.values(),
          serverMembershipSchema.parse({
            id: serverMembershipKey("s-0", "other-member-999"),
            memberId: "mem-999",
            serverId: "s-0",
            userId: "other-member-999",
            role: "member",
            viewer: false,
          }),
        ],
        (r) => r.id,
      )
    })
    expect(railRenders - railRendersBefore).toBe(0)
    expect(view.result.current.rail?.servers).toBe(railBefore)
    view.unmount()

    let isolatedTreeRenders = 0
    const treeView = h.renderHook(() => {
      isolatedTreeRenders += 1
      return useServerTreeProjection("s-0")
    })
    await waitFor(() => expect(treeView.result.current?.id).toBe("s-0"))
    const isolatedBefore = isolatedTreeRenders
    await act(async () => {
      await writeCommunityCollectionRows(
        h.registry,
        "attentionScopes",
        [{
          scopeId: "other-s1-ch",
          channelId: "other-s1-ch",
          serverId: "s-1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 3,
          lastAttentionSeq: null,
          attentionCount: 1,
        }],
        (r) => r.scopeId,
      )
    })
    expect(isolatedTreeRenders - isolatedBefore).toBe(0)
    void treeRenders
  })

  it("groups channel ref directory in O(S+C) without per-server channel array filters", async () => {
    const h = await createProjectionHarness()
    h.seedServers(Array.from({ length: 100 }, (_, i) => ({ id: `ds-${i}`, name: `S${i}`, initial: "S" })))
    const dirChannels: ChannelRow[] = []
    for (let s = 0; s < 100; s += 1) {
      for (let c = 0; c < 10; c += 1) {
        dirChannels.push(canonicalChannelRow(channelResourceFixture({ id: `dc-${s}-${c}`, serverId: `ds-${s}`, type: "text", position: c })))
      }
    }
    await writeCommunityCollectionRows(h.registry, "channels", dirChannels, (r) => r.id)

    let fullChannelArrayFilterCalls = 0
    const origFilter = Array.prototype.filter
    const filterSpy = vi.spyOn(Array.prototype, "filter").mockImplementation(function (
      this: unknown[],
      predicate: (value: unknown, index: number, array: unknown[]) => unknown,
      thisArg?: unknown,
    ) {
      if (this.length === dirChannels.length && typeof this[0] === "object" && this[0] !== null && "serverId" in this[0]) {
        fullChannelArrayFilterCalls += 1
      }
      return origFilter.call(this, predicate, thisArg)
    })
    cleanups.push(() => filterSpy.mockRestore())
    const dirView = h.renderHook(() => useChannelRefDirectoryProjection())
    await waitFor(() => expect(dirView.result.current).toHaveLength(100))
    expect(fullChannelArrayFilterCalls).toBeLessThan(10)
  })

  it("dispatches useCanonicalCommunityIdentity updates only to affected userId listeners with warm-cache fallback", async () => {
    const h = await createProjectionHarness({ preload: false })
    const warmAlice = profileSchema.parse({ id: "alice", name: "Alice Warm", discriminator: "0001", avatar: null, avatarVersion: 1 })
    const warmBob = profileSchema.parse({ id: "bob", name: "Bob Warm", discriminator: "0002", avatar: null, avatarVersion: 1 })
    h.client.setQueryData(communityKeys.communityDbCollection(h.registry.scopeId, "profiles"), [warmAlice, warmBob])

    const subscribeSpy = vi.spyOn(h.registry.collections.profiles, "subscribeChanges")
    cleanups.push(() => subscribeSpy.mockRestore())

    let aliceRenders = 0
    let bobRenders = 0
    const aliceView = h.renderHook(() => {
      aliceRenders += 1
      return useCanonicalCommunityIdentity("alice")
    })
    const bobView = h.renderHook(() => {
      bobRenders += 1
      return useCanonicalCommunityIdentity("bob")
    })

    expect(subscribeSpy).toHaveBeenCalledTimes(1)
    expect(aliceView.result.current?.name).toBe("Alice Warm")
    expect(bobView.result.current?.name).toBe("Bob Warm")

    await h.registry.preload()
    const bobSnapshotBefore = bobView.result.current
    const bobRendersBefore = bobRenders

    await act(async () => {
      await writeCommunityProfilePatches(
        [{ id: "alice", identityAbout: { name: "Alice Updated" } }],
        h.registry,
      )
    })

    expect(aliceView.result.current?.name).toBe("Alice Updated")
    expect(aliceRenders).toBeGreaterThan(1)
    expect(bobView.result.current).toBe(bobSnapshotBefore)
    expect(bobRenders).toBe(bobRendersBefore)
  })

  it("keeps group_dm sidebar memberCount authoritative across creation fences, mid-flight messages, and partial channelMemberships", async () => {
    const h = await createProjectionHarness()
    const profile = (id: string, name: string, discriminator: string, kind: "human" | "bot" = "human") => ({
      id,
      name,
      discriminator,
      avatar: null,
      avatarVersion: 0,
      kind,
      ownerUserId: kind === "bot" ? "viewer" : null,
      statusEmoji: null,
      statusText: null,
      aboutMe: "",
      bannerColor: null,
    })
    const makeGroupDmItem = (memberCount: number, previewProfiles: ReturnType<typeof profile>[], lastMessageAt: string) => ({
      id: "grp-1",
      kind: "group_dm" as const,
      channel: {
        id: "grp-1",
        serverId: null,
        categoryId: null,
        parentChannelId: null,
        parentMessageId: null,
        name: "Sprint Sync",
        type: "group_dm" as const,
        position: 0,
        topic: "",
        archived: false,
        creatorId: "viewer",
        createdAt: "2026-12-03T10:00:00.000Z",
        lastMessageAt,
        messageCount: 0,
      },
      name: "Sprint Sync",
      creatorId: "viewer",
      memberCount,
      memberPreviews: previewProfiles,
      preview: "",
      activityAt: lastMessageAt,
      unread: false,
    })
    const pViewer = profile("viewer", "Gus", "0001")
    const pAlice = profile("alice", "Alice", "0002")
    const pBob = profile("bob", "Bob", "0003")
    const pNova = profile("nova", "Nova", "0004", "bot")
    const pOrion = profile("orion", "Orion", "0005", "bot")
    const view = h.renderHook(() => useDmProjection({ includePresence: false }))
    // 1. Capture an older /dms snapshot token BEFORE group creation
    const preCreateToken = captureCommunityLiveSnapshotToken(h.client)
    act(() => {
      publishCommunityGroupDmCreated(h.client, makeGroupDmItem(3, [pViewer, pAlice, pBob], "2026-12-03T10:00:00.000Z"))
    })
    await waitFor(() => expect(view.result.current?.[0]).toMatchObject({ id: "grp-1", memberCount: 3 }))

    // 2. Older in-flight /dms snapshot (missing grp-1) must NOT delete grp-1
    await act(async () => {
      await publishCommunityLiveSnapshot(h.client, {
        snapshot: { kind: "dms", data: { conversations: [] } },
        proof: { kind: "structural", token: preCreateToken, signal: undefined },
      })
    })
    expect(view.result.current?.[0]).toMatchObject({ id: "grp-1", memberCount: 3 })

    // 3. Invite bots to 5/32 while a chat message WS event bumps lastMessageAt mid-flight
    const inviteDmsToken = captureCommunityLiveSnapshotToken(h.client)
    act(() => {
      projectCommunityWsEventToDb(h.client, {
        type: "community:message.create",
        channelId: "grp-1",
        message: {
          id: "msg-chat-1",
          channelId: "grp-1",
          type: "chat",
          authorId: "viewer",
          authorName: "Gus",
          authorAvatarVersion: 0,
          content: "Welcome Nova and Orion!",
          replyToId: null,
          clientNonce: null,
          attachments: [],
          reactions: [],
          createdAt: "2026-12-03T10:05:00.000Z",
          seq: 2,
        },
        profiles: [pViewer],
      })
    })
    await act(async () => {
      await publishCommunityLiveSnapshot(h.client, {
        snapshot: {
          kind: "dms",
          data: {
            conversations: [
              makeGroupDmItem(5, [pViewer, pAlice, pBob, pNova], "2026-12-03T10:04:00.000Z"),
            ],
          },
        },
        proof: { kind: "structural", token: inviteDmsToken, signal: undefined },
      })
    })
    await waitFor(() => expect(view.result.current?.[0]).toMatchObject({ id: "grp-1", memberCount: 5 }))
    expect(h.registry.collections.channels.get("grp-1")?.lastMessageAt).toBe("2026-12-03T10:05:00.000Z")

    // 4. Simulate partial channelMemberships (viewer + Orion = 2 rows, never opened roster) when Nova leaves and /dms reports 4
    act(() => {
      setCanonicalCommunityChannelMember(h.client, "grp-1", "orion", "access", true, { event: true })
      setCanonicalCommunityChannelMember(h.client, "grp-1", "nova", "access", false, { event: true })
    })
    const postLeaveToken = captureCommunityLiveSnapshotToken(h.client)
    await act(async () => {
      await publishCommunityLiveSnapshot(h.client, {
        snapshot: {
          kind: "dms",
          data: {
            conversations: [
              makeGroupDmItem(4, [pViewer, pAlice, pBob, pOrion], "2026-12-03T10:06:00.000Z"),
            ],
          },
        },
        proof: { kind: "structural", token: postLeaveToken, signal: undefined },
      })
    })
    await waitFor(() => expect(view.result.current?.[0]).toMatchObject({ id: "grp-1", memberCount: 4 }))

    // 5. Inactive lifecycle or mismatched ws profileViewerId must not mutate collections or channelAccessScopes
    const staleItem = makeGroupDmItem(2, [pViewer], "2026-12-03T10:07:00.000Z")
    for (const mode of ["inactive", "viewer-mismatch"] as const) {
      const stale = await createProjectionHarness({ accountId: "viewer" })
      if (mode === "inactive") stale.registry.runtime.lifecycle.setState((s) => ({ ...s, active: false }))
      else stale.registry.runtime.ws.actions.activateProfileAccount("other-viewer")
      expect(publishCommunityGroupDmCreated(stale.client, staleItem)).toBe("no-registry")
      expect(stale.registry.collections.channels.get("grp-1")).toBeUndefined()
      expect(stale.registry.runtime.ws.get().channelAccessScopes.size).toBe(0)
    }
  })

  it("keeps projected canonical message and thread references stable across remounts and preserves thread fields", async () => {
    const h = await createProjectionHarness()
    const threadMeta = {
      id: "th-1",
      name: "Thread Alpha",
      messageCount: 2,
      lastReplyAt: "2026-10-08T00:05:00.000Z",
      participants: [{ id: "peer", name: "Peer", avatar: null, avatarVersion: 0 }],
    }
    await writeCommunityCollectionRows(h.registry, "channels", [
      canonicalChannelRow(channelResourceFixture({
        id: "c1",
        serverId: "s1",
        name: "general",
        type: "text",
        creatorId: "viewer",
        messageCount: 2,
        createdAt: "2026-10-08T00:00:00.000Z",
        lastMessageAt: "2026-10-08T00:05:00.000Z",
      })),
      canonicalChannelRow(channelResourceFixture({
        id: "th-1",
        serverId: "s1",
        name: "Thread Alpha",
        type: "thread",
        creatorId: "peer",
        parentChannelId: "c1",
        parentMessageId: "m1",
        messageCount: 2,
        createdAt: "2026-10-08T00:01:00.000Z",
        lastMessageAt: "2026-10-08T00:05:00.000Z",
      })),
    ], (row) => row.id)
    h.seedMessages("c1", [
      { id: "m1", seq: 1, type: "chat", authorId: "peer", content: "Opener", thread: threadMeta },
      { id: "m2", seq: 2, type: "chat", authorId: "peer", content: "Plain message" },
    ])

    const firstMount = h.renderHook(() => useMessageWindowProjection("c1", ["m1", "m2"], []))
    await waitFor(() => expect(firstMount.result.current.status).toBe("ready"))
    const firstM1 = firstMount.result.current.canonicalMessages?.[0]
    const firstM2 = firstMount.result.current.canonicalMessages?.[1]
    expect(firstM1?.thread).toMatchObject({ id: "th-1", messageCount: 2, name: "Thread Alpha" })
    expect(firstM2).toBe(h.registry.collections.messages.get("m2"))
    firstMount.unmount()

    // Remounting after returning from a thread reuses the exact projected object references.
    const secondMount = h.renderHook(() => useMessageWindowProjection("c1", ["m1", "m2"], []))
    await waitFor(() => expect(secondMount.result.current.status).toBe("ready"))
    const secondM1 = secondMount.result.current.canonicalMessages?.[0]
    const secondM2 = secondMount.result.current.canonicalMessages?.[1]
    expect(secondM1).toBe(firstM1)
    expect(secondM1?.thread).toBe(firstM1?.thread)
    expect(secondM2).toBe(firstM2)

    act(() => {
      projectCommunityWsEventToDb(h.client, {
        type: "community:channel_pin.changed",
        channelId: "th-1",
        pinnedAt: "2026-10-08T01:00:00.000Z",
      })
    })
    await waitFor(() => expect(secondMount.result.current.canonicalMessages?.[0]?.thread?.pinnedAt).toBe("2026-10-08T01:00:00.000Z"))

    act(() => {
      projectCommunityWsEventToDb(h.client, {
        type: "community:channel_pin.changed",
        channelId: "th-1",
        pinnedAt: null,
      })
    })
    await waitFor(() => expect(secondMount.result.current.canonicalMessages?.[0]?.thread?.pinnedAt).toBeNull())
  })

  it("lights channel picker and DM/group DM rows for passiveUnread (with group DM side-thread rollup) while keeping ServerRail quiet", async () => {
    const h = await createProjectionHarness()
    h.seedServers([{ id: "srv-p", name: "Quiet Server", initial: "Q" }])
    ingestServerDetail(h.registry, serverDirectoryFixture({
      id: "srv-p",
      name: "Quiet Server",
      categories: [{
        id: "cat-p",
        name: "General",
        channels: [
          { id: "ch-p", name: "muted-ch", active: false, unread: false },
          { id: "ch-mention", name: "mentions-ch", active: false, unread: false },
          { id: "ch-forum-p", name: "quiet-forum", active: false, unread: false, type: "forum" },
        ],
      }],
    }))
    await writeCommunityCollectionRows(h.registry, "profiles", [
      profileSchema.parse({ id: "viewer", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 1 }),
      profileSchema.parse({ id: "peer-1", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 1 }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(h.registry, "channels", [
      ...h.registry.collections.channels.values(),
      canonicalChannelRow(channelResourceFixture({ id: "dm-p", serverId: null, type: "dm", name: null, lastMessageAt: "2026-10-08T00:01:00.000Z" })),
      {
        ...canonicalChannelRow(channelResourceFixture({
          id: "gdm-p",
          serverId: null,
          type: "group_dm",
          name: "Quiet Crew",
          lastMessageAt: "2026-10-08T00:02:00.000Z",
        })),
        memberCount: 2,
        memberPreviewIds: ["viewer", "peer-1"],
      },
    ], (row) => row.id)
    await writeCommunityCollectionRows(h.registry, "channelMemberships", [
      ...h.registry.collections.channelMemberships.values(),
      canonicalChannelMembershipRow("dm-p", "viewer", "access", { source: "explicit" }),
      canonicalChannelMembershipRow("dm-p", "peer-1", "access", { source: "explicit" }),
      canonicalChannelMembershipRow("gdm-p", "viewer", "access", { source: "explicit" }),
      canonicalChannelMembershipRow("gdm-p", "peer-1", "access", { source: "explicit" }),
    ], (row) => row.id)
    await writeCommunityCollectionRows(h.registry, "attentionScopes", [
      { scopeId: "ch-p", channelId: "ch-p", serverId: "srv-p", parentChannelId: null, ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 3, lastAttentionSeq: null, attentionCount: 0 },
      { scopeId: "ch-mention", channelId: "ch-mention", serverId: "srv-p", parentChannelId: null, ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 4, lastAttentionSeq: 4, attentionCount: 1 },
      { scopeId: "th-forum-p", channelId: "th-forum-p", serverId: "srv-p", parentChannelId: "ch-forum-p", ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 2, lastAttentionSeq: null, attentionCount: 0 },
      { scopeId: "dm-p", channelId: "dm-p", serverId: null, parentChannelId: null, ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 2, lastAttentionSeq: null, attentionCount: 0 },
      { scopeId: "gdm-th-p", channelId: "gdm-th-p", serverId: null, parentChannelId: "gdm-p", ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 5, lastAttentionSeq: null, attentionCount: 0 },
    ], (row) => row.scopeId)

    const view = h.renderHook(() => ({
      rail: useServerRailProjection(),
      tree: useServerTreeProjection("srv-p"),
      dms: useDmProjection({ includePresence: false }),
    }))
    await waitFor(() => {
      const treeChannels = view.result.current.tree?.categories[0]?.channels
      expect(treeChannels?.[0]).toMatchObject({ id: "ch-p", unread: true, passiveUnread: true })
      expect(treeChannels?.[1]?.unread).toBe(true)
      expect(treeChannels?.[1]?.passiveUnread).toBeUndefined()
      expect(treeChannels?.[2]).toMatchObject({ id: "ch-forum-p", unread: false })
      expect(treeChannels?.[2]?.passiveUnread).toBeUndefined()
      expect(view.result.current.dms?.find((d) => d.id === "dm-p")?.unread).toBe(true)
      expect(view.result.current.dms?.find((d) => d.id === "gdm-p")?.unread).toBe(true)
    })
    expect(view.result.current.rail?.servers.find((s) => s.id === "srv-p")).toMatchObject({
      unread: false,
      mentions: 1,
    })
  })

  it("decouples parent text and forum channel unreads from child thread replies while keeping server rail unread", async () => {
    const h = await createProjectionHarness()
    h.seedServers([{ id: "srv-scope", name: "Scope Server" }])
    ingestServerDetail(h.registry, serverDirectoryFixture({
      id: "srv-scope",
      name: "Scope Server",
      categories: [{
        id: "cat-scope",
        name: "Channels",
        channels: [
          { id: "ch-text", name: "general", active: false, unread: false, type: "text" },
          { id: "ch-forum", name: "ideas", active: false, unread: false, type: "forum" },
        ],
      }],
    }))
    await writeCommunityCollectionRows(h.registry, "attentionScopes", [
      { scopeId: "th-text", channelId: "th-text", serverId: "srv-scope", parentChannelId: "ch-text", ordinaryUnread: true, lastUnreadSeq: 3, lastAttentionSeq: 3, attentionCount: 1 },
      { scopeId: "th-post", channelId: "th-post", serverId: "srv-scope", parentChannelId: "ch-forum", ordinaryUnread: true, lastUnreadSeq: 5, lastAttentionSeq: null, attentionCount: 0 },
    ], (row) => row.scopeId)

    const view = h.renderHook(() => ({
      rail: useServerRailProjection(),
      tree: useServerTreeProjection("srv-scope"),
    }))
    await waitFor(() => {
      const treeChannels = view.result.current.tree?.categories[0]?.channels
      expect(treeChannels?.[0]).toMatchObject({ id: "ch-text", unread: false })
      expect(treeChannels?.[1]).toMatchObject({ id: "ch-forum", unread: false })
      expect(view.result.current.rail?.servers.find((s) => s.id === "srv-scope")).toMatchObject({
        unread: true,
        mentions: 1,
      })
    })

    await act(async () => {
      await writeCommunityCollectionRows(h.registry, "attentionScopes", [
        { scopeId: "th-text", channelId: "th-text", serverId: "srv-scope", parentChannelId: "ch-text", ordinaryUnread: true, lastUnreadSeq: 3, lastAttentionSeq: 3, attentionCount: 1 },
        { scopeId: "th-post", channelId: "th-post", serverId: "srv-scope", parentChannelId: "ch-forum", ordinaryUnread: true, lastUnreadSeq: 5, lastAttentionSeq: null, attentionCount: 0 },
        { scopeId: "ch-forum", channelId: "ch-forum", serverId: "srv-scope", parentChannelId: null, ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 2, lastAttentionSeq: null, attentionCount: 0 },
      ], (row) => row.scopeId)
    })
    await waitFor(() => {
      const treeChannels = view.result.current.tree?.categories[0]?.channels
      expect(treeChannels?.[0]).toMatchObject({ id: "ch-text", unread: false })
      expect(treeChannels?.[1]).toMatchObject({ id: "ch-forum", unread: true, passiveUnread: true })
    })

    await act(async () => {
      await writeCommunityCollectionRows(h.registry, "attentionScopes", [
        { scopeId: "ch-text", channelId: "ch-text", serverId: "srv-scope", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 10, lastAttentionSeq: null, attentionCount: 0 },
        { scopeId: "ch-forum", channelId: "ch-forum", serverId: "srv-scope", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 4, lastAttentionSeq: null, attentionCount: 0 },
      ], (row) => row.scopeId)
    })
    await waitFor(() => {
      const treeChannels = view.result.current.tree?.categories[0]?.channels
      expect(treeChannels?.[0]).toMatchObject({ id: "ch-text", unread: true })
      expect(treeChannels?.[0]?.passiveUnread).toBeUndefined()
      expect(treeChannels?.[1]).toMatchObject({ id: "ch-forum", unread: true })
      expect(treeChannels?.[1]?.passiveUnread).toBeUndefined()
    })
  })

  it("supports ids===undefined, 0 subscriptions on empty ids, and O(|batch|) isolation in MessageJoinSubscriptionHub", async () => {
    const h = await createProjectionHarness()

    // 1. Empty window attaches 0 subscriptions on messages or channels
    const msgSubSpy = vi.spyOn(h.registry.collections.messages, "subscribeChanges")
    const chSubSpy = vi.spyOn(h.registry.collections.channels, "subscribeChanges")
    cleanups.push(() => {
      msgSubSpy.mockRestore()
      chSubSpy.mockRestore()
    })
    const emptyView = h.renderHook(() => useMessageWindowProjection("c1", [], []))
    expect(emptyView.result.current.canonicalMessages).toEqual([])
    expect(msgSubSpy).not.toHaveBeenCalled()
    expect(chSubSpy).not.toHaveBeenCalled()
    emptyView.unmount()

    // 2. ids === undefined reacts to inserts, updates, replies, and child channel attachment
    const allView = h.renderHook(() => useCanonicalMessagesById())
    let scopedRenders = 0
    const scopedView = h.renderHook(() => {
      scopedRenders += 1
      return useMessageWindowProjection("c1", ["m1"], [])
    })
    // Only 1 shared hub subscription per collection across both hooks
    expect(msgSubSpy).toHaveBeenCalledTimes(1)
    expect(chSubSpy).toHaveBeenCalledTimes(1)

    await act(async () => {
      await h.seedMessages("c1", [
        { id: "m1", seq: 1, type: "chat", content: "first" },
        { id: "m2", seq: 2, type: "chat", content: "second", replyToId: "m1" },
      ])
    })
    await waitFor(() => {
      expect(allView.result.current?.size).toBe(2)
      expect(allView.result.current?.get("m2")?.replyTo?.text).toBe("first")
      expect(scopedView.result.current.canonicalMessages?.map((m) => m.id)).toEqual(["m1"])
    })

    // Unrelated message write m3 does NOT re-render scopedView watching ["m1"]
    const rendersBeforeUnrelated = scopedRenders
    await act(async () => {
      await h.seedMessages("c1", [{ id: "m3", seq: 3, type: "chat", content: "unrelated" }])
    })
    await waitFor(() => expect(allView.result.current?.size).toBe(3))
    expect(scopedRenders).toBe(rendersBeforeUnrelated)
  })

  it("emits zero stale frames when channelId or ids switch in useJoinedMessageSubscription", async () => {
    const h = await createProjectionHarness()
    await h.seedMessages("c1", [
      { id: "c1-m1", seq: 1, type: "chat", content: "chan1-msg1" },
      { id: "c1-m2", seq: 2, type: "chat", content: "chan1-msg2" },
    ])
    await h.seedMessages("c2", [{ id: "c2-m1", seq: 1, type: "chat", content: "chan2-msg1" }])

    const frames: Array<{ channelId: string; ids: readonly string[]; gotIds: string[] }> = []
    const view = h.renderHook(
      ({ channelId, ids }: { channelId: string; ids: readonly string[] }) => {
        const res = useMessageWindowProjection(channelId, ids, [])
        frames.push({
          channelId,
          ids,
          gotIds: (res.canonicalMessages ?? []).map((m) => m.id),
        })
        return res
      },
      { initialProps: { channelId: "c1", ids: ["c1-m1"] as readonly string[] } },
    )
    expect(view.result.current.canonicalMessages?.map((m) => m.id)).toEqual(["c1-m1"])

    // Switch ids within same channel: must NEVER render stale ["c1-m1"] once ids is ["c1-m1", "c1-m2"]
    const idsNext = ["c1-m1", "c1-m2"] as const
    view.rerender({ channelId: "c1", ids: idsNext })
    expect(view.result.current.canonicalMessages?.map((m) => m.id)).toEqual(["c1-m1", "c1-m2"])

    // Switch channelId c1 -> c2: must NEVER bleed c1 rows on any render frame
    const c2Ids = ["c2-m1"] as const
    view.rerender({ channelId: "c2", ids: c2Ids })
    expect(view.result.current.canonicalMessages?.map((m) => m.id)).toEqual(["c2-m1"])

    for (const frame of frames) {
      if (frame.channelId === "c1" && frame.ids === idsNext) {
        expect(frame.gotIds).toEqual(["c1-m1", "c1-m2"])
      }
      if (frame.channelId === "c2") {
        expect(frame.gotIds).toEqual(["c2-m1"])
      }
    }
  })

  it("ignores ready QueryCache echoes on unrelated writeBatch and seeds child index on cold preload", async () => {
    // Part A: real QueryClient + createCommunityDbRegistry O(|batch|) isolation under writeBatch -> setQueryData
    const h = await createProjectionHarness()
    await h.seedMessages("c1", [{ id: "m-c1", seq: 1, type: "chat", content: "c1 message" }])
    const hub = getMessageJoinSubscriptionHub(h.registry)
    let c1Notifies = 0
    const handle = hub.subscribe("c1", ["m-c1"], () => { c1Notifies += 1 })
    const msgGetSpy = vi.spyOn(h.registry.collections.messages, "get")
    cleanups.push(() => {
      msgGetSpy.mockRestore()
      handle.unsubscribe()
    })
    expect(handle.getSnapshot().rows.map((r) => r.message.id)).toEqual(["m-c1"])
    c1Notifies = 0
    msgGetSpy.mockClear()

    // Real TanStack writeBatch on unrelated channel c2 (which triggers queryClient.setQueryData) must fire 0 notifications
    // and perform 0 buildRows("c1", ["m-c1"]) reads for m-c1
    await h.seedMessages("c2", [{ id: "m-c2", seq: 1, type: "chat", content: "unrelated channel message" }])
    await writeCommunityCollectionRows(
      h.registry,
      "channels",
      [canonicalChannelRow(channelResourceFixture({ id: "c2", serverId: "s1", type: "text", name: "other" }))],
      (r) => r.id,
    )
    expect(c1Notifies).toBe(0)
    expect(msgGetSpy.mock.calls.filter(([id]) => id === "m-c1")).toHaveLength(0)

    // Part B: cold preload from already-hydrated QueryCache populates childByParentMsgId when channels transitions to ready
    const cold = await createProjectionHarness({ accountId: "viewer-cold", preload: false })
    const parentMsg = messageSeedFixture("c1", [{ id: "m-parent", seq: 1, type: "chat", content: "forum opener" }])[0]!
    const childThread = canonicalChannelRow(channelResourceFixture({
      id: "th-child",
      serverId: "s1",
      type: "thread",
      name: "Side Thread",
      parentChannelId: "c1",
      parentMessageId: "m-parent",
    }))
    cold.client.setQueryData(communityKeys.communityDbCollection(cold.registry.scopeId, "messages"), [parentMsg])
    cold.client.setQueryData(communityKeys.communityDbCollection(cold.registry.scopeId, "channels"), [childThread])

    const coldHub = getMessageJoinSubscriptionHub(cold.registry)
    const coldHandle = coldHub.subscribe("c1", ["m-parent"], () => {})
    cleanups.push(() => coldHandle.unsubscribe())
    await cold.registry.preload()
    const snap = coldHandle.getSnapshot()
    expect(snap.status).toBe("ready")
    expect(snap.rows).toHaveLength(1)
    expect(snap.rows[0]?.child?.id).toBe("th-child")
  })

  it("preserves warm QueryCache rows when errored and recovers cleanly via write.ts, and merges warm cache on ids===undefined before ready", async () => {
    // 1. Real error -> write.ts recovery: mounting on an errored collection must NOT wipe warm QueryCache via raw reload(),
    //    and subsequent canonical writes via write.ts transition the collections back to "ready" with updated rows.
    let rejectRestore!: (error: Error) => void
    const err = await createProjectionHarness({
      accountId: "viewer-err",
      preload: false,
      waitForRestore: new Promise<void>((_resolve, fail) => { rejectRestore = fail }),
    })
    const warmMsg = messageSeedFixture("c1", [{ id: "m1", seq: 1, type: "chat", content: "warm cached" }])[0]!
    const warmCh = canonicalChannelRow(channelResourceFixture({ id: "c1", serverId: "s1", type: "text", name: "general" }))
    const messagesKey = communityKeys.communityDbCollection(err.registry.scopeId, "messages")
    const channelsKey = communityKeys.communityDbCollection(err.registry.scopeId, "channels")
    const preloadDone = err.registry.preload().catch(() => undefined)
    rejectRestore(new Error("controlled restore failure"))
    await preloadDone
    expect(err.registry.collections.messages.status).toBe("error")
    err.client.setQueryData(messagesKey, [warmMsg])
    err.client.setQueryData(channelsKey, [warmCh])
    const errView = err.renderHook(() => useMessageWindowProjection("c1", ["m1"], []))
    await waitFor(() => expect(errView.result.current.status).toBe("error"))
    // Warm QueryCache must remain intact (not wiped to undefined by raw collection.reload())
    expect(err.client.getQueryData(messagesKey)).toEqual([warmMsg])
    expect(errView.result.current.canonicalMessages).toMatchObject([{ id: "m1", content: "warm cached" }])
    // Recover through write.ts (single-sourced snapshot-protected recovery)
    const updatedMsg = messageSeedFixture("c1", [{ id: "m1", seq: 1, type: "chat", content: "recovered update" }])[0]!
    await act(async () => {
      await writeCommunityCollectionRows(err.registry, "messages", [updatedMsg], (r) => r.id)
      await writeCommunityCollectionRows(err.registry, "channels", [warmCh], (r) => r.id)
    })
    await waitFor(() => expect(errView.result.current.status).toBe("ready"))
    expect(errView.result.current.canonicalMessages).toMatchObject([{ id: "m1", content: "recovered update" }])

    // 2. ids === undefined before ready: a single pre-written row in messages must NOT mask warm QueryCache rows.
    const warm = await createProjectionHarness({ accountId: "viewer-warm-merge", preload: false })
    const warmRows = messageSeedFixture("c1", [
      { id: "m-warm-1", seq: 1, type: "chat", content: "warm one" },
      { id: "m-warm-2", seq: 2, type: "chat", content: "warm two" },
    ])
    const preWritten = messageSeedFixture("c1", [
      { id: "m-pre-3", seq: 3, type: "chat", content: "pre-written three" },
    ])[0]!
    warm.client.setQueryData(communityKeys.communityDbCollection(warm.registry.scopeId, "messages"), warmRows)
    const fakeCol = new Map([[preWritten.id, preWritten]])
    const origStatus = Object.getOwnPropertyDescriptor(warm.registry.collections.messages, "status")
    const origSize = Object.getOwnPropertyDescriptor(warm.registry.collections.messages, "size")
    const origValues = warm.registry.collections.messages.values.bind(warm.registry.collections.messages)
    Object.defineProperty(warm.registry.collections.messages, "status", { configurable: true, get: () => "loading" })
    Object.defineProperty(warm.registry.collections.messages, "size", { configurable: true, get: () => fakeCol.size })
    warm.registry.collections.messages.values = () =>
      fakeCol.values() as unknown as ReturnType<typeof origValues>
    cleanups.push(() => {
      warm.registry.collections.messages.values = origValues
      if (origStatus) Object.defineProperty(warm.registry.collections.messages, "status", origStatus)
      else delete (warm.registry.collections.messages as { status?: unknown }).status
      if (origSize) Object.defineProperty(warm.registry.collections.messages, "size", origSize)
      else delete (warm.registry.collections.messages as { size?: unknown }).size
    })
    const warmHub = getMessageJoinSubscriptionHub(warm.registry)
    const snapA = warmHub.getSnapshot("c1\0*", "c1", undefined)
    const snapB = warmHub.getSnapshot("c1\0*", "c1", undefined)
    expect(snapA.rows.map((r) => r.message.id).sort()).toEqual(["m-pre-3", "m-warm-1", "m-warm-2"])
    expect(snapB).toBe(snapA)
  })

  it("reveals a warm channel directory at first subscription without waiting for another write", async () => {
    const seed = await createProjectionHarness()
    ingestServerDetail(seed.registry, serverDirectoryFixture({ id: "s1", name: "Server", categories: [
      { id: "cat", name: "Channels", channels: [
        { id: "large", name: "Large", active: false, unread: false },
        { id: "beta", name: "Beta", active: false, unread: false },
      ] },
    ] }))
    const h = await createProjectionHarness({
      preload: false,
      seed: (client) => {
        for (const [key, value] of seed.client.getQueriesData({})) {
          if (value !== undefined) client.setQueryData(key, value)
        }
      },
    })
    const view = h.renderHook(() => useServerTreeProjection("s1"))
    await waitFor(() => expect(h.registry.collections.channels.status).toBe("ready"))
    expect(h.registry.collections.channels.base.get("beta")?.name).toBe("Beta")
    await waitFor(() => expect(view.result.current?.categories[0]?.channels.map(row => row.id)).toEqual(["large", "beta"]))
  })

  it("keeps structural text-channel projections render-silent on lastMessageAt-only patches while preserving canonical lastMessageAt and thread reactivity", async () => {
    const h = await createProjectionHarness({ accountId: "viewer-structural" })
    h.seedServers([{ id: "s1", name: "Server" }])
    ingestServerDetail(h.registry, serverDirectoryFixture({
      id: "s1",
      name: "Server",
      categories: [{ id: "cat1", name: "General", channels: [{ id: "c1", name: "general", active: false, unread: false }] }],
    }))
    await h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow(channelResourceFixture({
      id: "t1",
      serverId: "s1",
      categoryId: null,
      type: "thread",
      name: "thread-one",
      parentChannelId: "c1",
      parentMessageId: "m-root",
      lastMessageAt: "2026-12-16T00:00:00.000Z",
    })))

    let textRenders = 0
    let threadRenders = 0
    const textView = h.renderHook(() => {
      textRenders += 1
      return {
        tree: useServerTreeProjection("s1"),
        route: useRouteChannelProjection("c1"),
        dir: useChannelRefDirectoryProjection(),
      }
    })
    const threadView = h.renderHook(() => {
      threadRenders += 1
      return useRouteChannelProjection("t1")
    })

    await waitFor(() => expect(textView.result.current.tree?.id).toBe("s1"))
    const beforeTree = textView.result.current.tree
    const beforeRoute = textView.result.current.route
    const beforeDir = textView.result.current.dir
    const beforeTextRenders = textRenders
    const beforeThreadRenders = threadRenders

    await act(async () => {
      await h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow({
        ...h.registry.collections.channels.get("c1")!,
        lastMessageAt: "2026-12-16T00:01:00.000Z",
      }))
    })

    expect(h.registry.collections.channels.get("c1")?.lastMessageAt).toBe("2026-12-16T00:01:00.000Z")
    expect(textRenders).toBe(beforeTextRenders)
    expect(textView.result.current.tree).toBe(beforeTree)
    expect(textView.result.current.route).toBe(beforeRoute)
    expect(textView.result.current.dir).toBe(beforeDir)

    // Non-volatile structural edits (e.g. rename) still propagate immediately.
    await act(async () => {
      await h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow({
        ...h.registry.collections.channels.get("c1")!,
        name: "announcements",
      }))
    })
    await waitFor(() => expect(textView.result.current.route?.name).toBe("announcements"))
    expect(textView.result.current.tree?.categories[0]?.channels[0]?.name).toBe("announcements")
    expect(textView.result.current.dir?.[0]?.channels[0]?.name).toBe("announcements")

    // Thread lastMessageAt remains reactive for thread/forum activity views.
    await act(async () => {
      await h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow({
        ...h.registry.collections.channels.get("t1")!,
        lastMessageAt: "2026-12-16T00:02:00.000Z",
      }))
    })
    await waitFor(() => expect(threadView.result.current?.lastMessageAt).toBe("2026-12-16T00:02:00.000Z"))
    expect(threadRenders).toBeGreaterThan(beforeThreadRenders)
  })

  it("short-circuits text/forum lastMessageAt in ChannelStructuralHub without skipping same-batch structural updates or DM lastMessageAt", async () => {
    const h = await createProjectionHarness()
    ingestServerDetail(h.registry, serverDirectoryFixture({
      id: "s1",
      name: "Server",
      categories: [{
        id: "cat1",
        name: "General",
        channels: [
          { id: "c-text", name: "general", lastMessageAt: "2026-12-16T00:00:00.000Z" },
          { id: "c-other", name: "random", lastMessageAt: "2026-12-16T00:00:00.000Z" },
        ],
      }],
    }))
    await h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow(channelResourceFixture({
      id: "dm-1",
      serverId: null,
      categoryId: null,
      type: "dm",
      name: "Peer DM",
      lastMessageAt: "2026-12-16T00:00:00.000Z",
    })))

    const view = h.renderHook(() => ({
      tree: useServerTreeProjection("s1"),
      text: useRouteChannelProjection("c-text"),
      other: useRouteChannelProjection("c-other"),
      dm: useRouteChannelProjection("dm-1"),
    }))

    await waitFor(() => expect(view.result.current.tree?.id).toBe("s1"))
    const valuesSpy = vi.spyOn(h.registry.collections.channels, "values")
    cleanups.push(() => valuesSpy.mockRestore())
    valuesSpy.mockClear()

    // Single text channel lastMessageAt update must skip readAllChannels completely.
    await act(async () => {
      await h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow({
        ...h.registry.collections.channels.get("c-text")!,
        lastMessageAt: "2026-12-16T00:01:00.000Z",
      }))
    })
    expect(valuesSpy).not.toHaveBeenCalled()

    // Mixed batch: text lastMessageAt first + structural rename second -> must continue batch, never return early.
    await act(async () => {
      await h.registry.collections.channels.utils.writeBatch(() => {
        h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow({
          ...h.registry.collections.channels.get("c-text")!,
          lastMessageAt: "2026-12-16T00:02:00.000Z",
        }))
        h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow({
          ...h.registry.collections.channels.get("c-other")!,
          name: "renamed-in-same-batch",
        }))
      })
    })
    await waitFor(() => expect(view.result.current.other?.name).toBe("renamed-in-same-batch"))

    // DM lastMessageAt updates must still notify route projection.
    await act(async () => {
      await h.registry.collections.channels.utils.writeUpsert(canonicalChannelRow({
        ...h.registry.collections.channels.get("dm-1")!,
        lastMessageAt: "2026-12-16T00:03:00.000Z",
      }))
    })
    await waitFor(() => expect(view.result.current.dm?.lastMessageAt).toBe("2026-12-16T00:03:00.000Z"))
  })

  it("updates MessageJoinSubscriptionHub incrementally on tail append without re-reading unchanged prefix messages", async () => {
    const h = await createProjectionHarness()
    await h.seedMessages("c1", [
      { id: "m1", seq: 1, type: "chat", content: "one" },
      { id: "m2", seq: 2, type: "chat", content: "two" },
      { id: "m3", seq: 3, type: "chat", content: "three" },
    ])

    const view = h.renderHook(
      ({ ids }: { ids: readonly string[] }) => useMessageWindowProjection("c1", ids, []),
      { initialProps: { ids: ["m1", "m2", "m3"] as readonly string[] } },
    )
    expect(view.result.current.canonicalMessages?.map((m) => m.id)).toEqual(["m1", "m2", "m3"])

    await h.seedMessages("c1", [{ id: "m4", seq: 4, type: "chat", content: "four" }])
    const msgGetSpy = vi.spyOn(h.registry.collections.messages, "get")
    cleanups.push(() => msgGetSpy.mockRestore())
    msgGetSpy.mockClear()

    view.rerender({ ids: ["m1", "m2", "m3", "m4"] })
    expect(view.result.current.canonicalMessages?.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"])

    const readIds = msgGetSpy.mock.calls.map(([id]) => id)
    expect(readIds).toContain("m4")
    expect(readIds).not.toContain("m1")
    expect(readIds).not.toContain("m2")
    expect(readIds).not.toContain("m3")
  })

  it("does not drop a DB mutation that occurs between initial render and passive subscribe", async () => {
    const h = await createProjectionHarness()
    await h.seedMessages("c1", [{ id: "m1", seq: 1, type: "chat", content: "v1" }])

    const hub = getMessageJoinSubscriptionHub(h.registry)
    const managed = hub.createManagedSubscription()
    const rendered = managed.getSnapshot("c1", ["m1"])
    expect(rendered.rows.map((r) => r.message.content)).toEqual(["v1"])
    managed.sync("c1", ["m1"])

    await h.seedMessages("c1", [{ id: "m1", seq: 1, type: "chat", content: "v2-after-render" }])

    const unsubscribe = managed.subscribe(() => {})
    try {
      const afterSub = managed.getSnapshot("c1", ["m1"])
      expect(Object.is(rendered, afterSub)).toBe(false)
      expect(afterSub.rows.map((r) => r.message.content)).toEqual(["v2-after-render"])
    } finally {
      unsubscribe()
    }

    // Also prove through real React mount -> layout-phase DB mutation -> passive useSyncExternalStore subscribe.
    await h.seedMessages("c1", [{ id: "m1", seq: 1, type: "chat", content: "mount-v1" }])
    let mutatedOnMount = false
    const view = h.renderHook(() => {
      const result = useMessageWindowProjection("c1", ["m1"], [])
      React.useLayoutEffect(() => {
        if (mutatedOnMount) return
        mutatedOnMount = true
        void h.seedMessages("c1", [{ id: "m1", seq: 1, type: "chat", content: "mount-v2-after-render" }])
      }, [])
      return result
    })
    await waitFor(() => {
      expect(view.result.current.canonicalMessages?.map((m) => m.content)).toEqual(["mount-v2-after-render"])
    })
  })

  it("does not drop mutations to existing or appended messages between tail-append render and layout sync", async () => {
    const h = await createProjectionHarness()
    await h.seedMessages("c1", [
      { id: "m1", seq: 1, type: "chat", content: "m1-a" },
      { id: "m2", seq: 2, type: "chat", content: "m2-v1" },
    ])

    // Direct managed subscription sequence: active sub -> render tail-append -> mutate both -> sync.
    const hub = getMessageJoinSubscriptionHub(h.registry)
    const managed = hub.createManagedSubscription()
    managed.sync("c1", ["m1"])
    const unsubscribe = managed.subscribe(() => {})
    try {
      const renderedTail = managed.getSnapshot("c1", ["m1", "m2"])
      expect(renderedTail.rows.map((r) => r.message.content)).toEqual(["m1-a", "m2-v1"])

      await h.seedMessages("c1", [
        { id: "m1", seq: 1, type: "chat", content: "m1-b" },
        { id: "m2", seq: 2, type: "chat", content: "m2-v2" },
      ])

      managed.sync("c1", ["m1", "m2"])
      const afterSync = managed.getSnapshot("c1", ["m1", "m2"])
      expect(Object.is(renderedTail, afterSync)).toBe(false)
      expect(afterSync.rows.map((r) => r.message.content)).toEqual(["m1-b", "m2-v2"])
    } finally {
      unsubscribe()
    }

    // Real React sequence: child layout effect mutates both m1 and newly appended m2 before parent sync runs.
    await h.seedMessages("c1", [
      { id: "m1", seq: 1, type: "chat", content: "react-m1-a" },
      { id: "m2", seq: 2, type: "chat", content: "react-m2-v1" },
    ])
    let latestContents: string[] = []
    let mutatedOnTail = false
    function MutatorChild({ ids }: { ids: readonly string[] }) {
      React.useLayoutEffect(() => {
        if (ids.length === 2 && !mutatedOnTail) {
          mutatedOnTail = true
          void h.seedMessages("c1", [
            { id: "m1", seq: 1, type: "chat", content: "react-m1-b" },
            { id: "m2", seq: 2, type: "chat", content: "react-m2-v2" },
          ])
        }
      }, [ids])
      return null
    }
    function Parent({ ids }: { ids: readonly string[] }) {
      const projection = useMessageWindowProjection("c1", ids, [])
      const contents = (projection.canonicalMessages ?? []).map((m) => m.content)
      React.useLayoutEffect(() => {
        latestContents = contents
      })
      return React.createElement(MutatorChild, { ids })
    }

    const view = h.render(React.createElement(Parent, { ids: ["m1"] }))
    expect(latestContents).toEqual(["react-m1-a"])
    view.rerender(React.createElement(Parent, { ids: ["m1", "m2"] }))
    await waitFor(() => {
      expect(latestContents).toEqual(["react-m1-b", "react-m2-v2"])
    })
  })

  it("preserves preview snapshot identity across unrelated-channel mutations between render and subscribe or sync", async () => {
    const h = await createProjectionHarness()
    await h.seedMessages("c1", [
      { id: "m1", seq: 1, type: "chat", content: "c1-one" },
      { id: "m2", seq: 2, type: "chat", content: "c1-two" },
    ])
    await h.seedMessages("c2", [{ id: "u1", seq: 1, type: "chat", content: "c2-initial" }])

    const hub = getMessageJoinSubscriptionHub(h.registry)
    const managed = hub.createManagedSubscription()

    // 1. Unrelated mutation between initial getSnapshot and subscribe -> Object.is preserved.
    const renderedInitial = managed.getSnapshot("c1", ["m1"])
    managed.sync("c1", ["m1"])
    await h.seedMessages("c2", [{ id: "u1", seq: 1, type: "chat", content: "c2-before-subscribe" }])
    let notifies = 0
    const unsubscribe = managed.subscribe(() => { notifies += 1 })
    cleanups.push(() => unsubscribe())
    const afterSub = managed.getSnapshot("c1", ["m1"])
    expect(Object.is(renderedInitial, afterSub)).toBe(true)
    expect(notifies).toBe(0)

    // 2. Unrelated mutation between tail-append getSnapshot and sync -> Object.is preserved.
    const renderedTail = managed.getSnapshot("c1", ["m1", "m2"])
    await h.seedMessages("c2", [{ id: "u1", seq: 1, type: "chat", content: "c2-before-sync" }])
    managed.sync("c1", ["m1", "m2"])
    const afterSync = managed.getSnapshot("c1", ["m1", "m2"])
    expect(Object.is(renderedTail, afterSync)).toBe(true)
    expect(notifies).toBe(0)
  })

  it("filters pre-existing warm-IDB work_thread rows out of useAttentionScopes while keeping DM and server scopes", async () => {
    const h = await createProjectionHarness()
    h.registry.queryClient.setQueryData(
      communityKeys.communityDbCollection(h.registry.scopeId, "attentionScopes"),
      [
        {
          scopeId: "wt-warm-1",
          channelId: "wt-warm-1",
          kind: "work_thread",
          serverId: null,
          parentChannelId: null,
          ordinaryUnread: true,
          needsInput: true,
          lastUnreadSeq: 3,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
        {
          scopeId: "dm-warm-1",
          channelId: "dm-warm-1",
          serverId: null,
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 5,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
        {
          scopeId: "srv-ch-1",
          channelId: "srv-ch-1",
          serverId: "srv-1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 2,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
      ],
    )
    const view = h.renderHook(() => useAttentionScopes())
    await waitFor(() => {
      expect(view.result.current.map((s) => s.scopeId).sort()).toEqual(["dm-warm-1", "srv-ch-1"])
    })
  })

  it("useOptionalAttentionScopes distinguishes unhydrated undefined from hydrated empty and filtered rows", async () => {
    const h = await createProjectionHarness()
    const disabled = h.renderHook(() => useOptionalAttentionScopes(false))
    expect(disabled.result.current).toBeUndefined()

    const live = h.renderHook(() => useOptionalAttentionScopes(true))
    await waitFor(() => {
      expect(live.result.current).toEqual([])
    })

    act(() => {
      h.registry.queryClient.setQueryData(
        communityKeys.communityDbCollection(h.registry.scopeId, "attentionScopes"),
        [
          {
            scopeId: "wt-1",
            channelId: "wt-1",
            kind: "work_thread",
            serverId: null,
            parentChannelId: null,
            ordinaryUnread: true,
            lastUnreadSeq: 1,
            lastAttentionSeq: null,
            attentionCount: 0,
          },
          {
            scopeId: "dm-1",
            channelId: "dm-1",
            serverId: null,
            parentChannelId: null,
            ordinaryUnread: true,
            lastUnreadSeq: 2,
            lastAttentionSeq: null,
            attentionCount: 0,
          },
        ],
      )
    })
    await waitFor(() => {
      expect(live.result.current?.map((s) => s.scopeId)).toEqual(["dm-1"])
    })
  })

  it(
    "R6 B-P0-1: useDmProjection gates DM peerKind and Group DM preview kind on ownership or accepted friendship",
    async () => {
    const h = await createProjectionHarness({ accountId: "viewer" })
    await writeCommunityCollectionRows(
      h.registry,
      "channels",
      [
        canonicalChannelRow(channelResourceFixture({ id: "dm_stranger", serverId: null, type: "dm", name: "DM" })),
        canonicalChannelRow(channelResourceFixture({ id: "dm_friend", serverId: null, type: "dm", name: "DM" })),
        canonicalChannelRow(channelResourceFixture({ id: "dm_blocked", serverId: null, type: "dm", name: "DM" })),
        canonicalChannelRow(channelResourceFixture({ id: "dm_own", serverId: null, type: "dm", name: "DM" })),
        {
          ...canonicalChannelRow(channelResourceFixture({
            id: "gdm_mix", serverId: null, type: "group_dm", name: "Group",
          })),
          memberPreviewIds: ["bot_stranger", "bot_friend", "bot_blocked", "bot_own"],
        },
      ],
      (r) => r.id,
    )
    await writeCommunityCollectionRows(
      h.registry,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("dm_stranger", "viewer", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_stranger", "bot_stranger", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_friend", "viewer", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_friend", "bot_friend", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_blocked", "viewer", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_blocked", "bot_blocked", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_own", "viewer", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_own", "bot_own", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("gdm_mix", "viewer", "access", { source: "explicit" }),
      ],
      (r) => r.id,
    )
    await writeCommunityCollectionRows(
      h.registry,
      "profiles",
      [
        {
          id: "bot_stranger", name: "StrangerBot", discriminator: "0001", avatar: null, avatarVersion: 0,
          aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null, kind: "bot", ownerUserId: "u_other",
        },
        {
          id: "bot_friend", name: "FriendBot", discriminator: "0002", avatar: null, avatarVersion: 0,
          aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null, kind: "bot", ownerUserId: "u_other",
        },
        {
          id: "bot_blocked", name: "BlockedBot", discriminator: "0004", avatar: null, avatarVersion: 0,
          aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null, kind: "bot", ownerUserId: "u_other",
        },
        {
          id: "bot_own", name: "OwnBot", discriminator: "0003", avatar: null, avatarVersion: 0,
          aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null, kind: "bot", ownerUserId: "viewer",
        },
      ],
      (r) => r.id,
    )
    await writeCommunityCollectionRows(
      h.registry,
      "friendships",
      [
        { id: "fr_bot_friend", userId: "bot_friend", kind: "accepted" },
        { id: "fr_bot_blocked", userId: "bot_blocked", kind: "accepted" },
        { id: "blocked:bot_blocked", userId: "bot_blocked", kind: "blocked" },
      ],
      (r) => r.id,
    )
    const view = h.renderHook(() => useDmProjection())
    await waitFor(() => expect(view.result.current?.length).toBe(5))
    const byId = new Map((view.result.current ?? []).map((dm) => [dm.id, dm]))
    expect(byId.get("dm_stranger")?.peerKind).toBe("human")
    expect(byId.get("dm_friend")?.peerKind).toBe("bot")
    expect(byId.get("dm_blocked")?.peerKind).toBe("human")
    expect(byId.get("dm_own")?.peerKind).toBe("bot")
    expect(byId.get("gdm_mix")?.memberPreviews?.map((p) => [p.id, p.kind])).toEqual([
      ["bot_stranger", "human"],
      ["bot_friend", "bot"],
      ["bot_blocked", "human"],
      ["bot_own", "bot"],
    ])
  })
})
