import "fake-indexeddb/auto"
import { createElement, type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { dehydrate, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { persistQueryClientRestore } from "@tanstack/react-query-persist-client"
import { BUSINESS_SCHEMA_VERSION, CommunityForumSidebarChannelSummarySchema } from "@alook/shared"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import {
  captureCommunityLiveSnapshotToken,
  discardCommunityRestoreReplacements,
  publishCommunityForumSidebar,
  publishCommunityLiveSnapshot,
  restoreCommunityCollections,
} from "@/lib/community-db/sync"
import {
  clearAllPersistedCaches,
  createCommunityRestorePersister,
  createIdbPersister,
  PERSIST_BUSTER,
  PERSIST_MAX_AGE_MS,
  shouldDehydrateCommunityQuery,
} from "@/lib/query-persister"
import { restoreConversationDisplayWindows } from "@/lib/community/navigation/restored-conversation-window"
import { recordServerDirectoryWindow } from "@/lib/community/channels/server-directory-window"
import { conversationEntryOptions, publishConversationEntry } from "@/lib/community/navigation/conversation-entry"
import { communityKeys } from "@/lib/query-keys"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { seedCommunityReadState } from "@/test/community-query-owner"
import {
  categoryResourceFixture,
  channelResourceFixture,
  fullResourceBundleFixture,
  messageResourceFixture,
  profileResourceFixture,
  resourceBundleFixture,
  serverDirectoryFixture,
  serverRailResponseFixture,
  serverResourceFixture,
} from "@/test/community-resource-fixtures"
import { conversationEntryFixture } from "@/test/conversation-entry-fixtures"
import { useServer, useServers } from "./use-servers"
import { normalizeForumSidebarEnvelope, useForumSidebarThreads, type SidebarThreadEnvelope } from "./use-forum-sidebar-threads"
import { useChannelMetadata } from "./use-channel-metadata"
import { useConversationEntry } from "./use-conversation-entry"
import { useNotificationSettings } from "./use-notification-settings"
import { useFolders } from "./use-folders"
import { useAccountAttention } from "./use-account-attention"
import { useChannelPresence, useInvites, usePresence, useServerBans } from "./use-server-panels"
import { useServerMemberBase } from "./use-server-members"
import { usePins, useThreads } from "./use-channel-panels"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async (original) => ({
  ...await original<typeof import("@/lib/api/client")>(),
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

const activeCleanups: Array<() => Promise<void>> = []

beforeEach(async () => {
  apiFetchMock.mockReset()
  await clearAllPersistedCaches()
})

afterEach(async () => {
  for (const cleanup of activeCleanups.splice(0).reverse()) {
    await cleanup()
  }
  await clearAllPersistedCaches()
})

async function createPendingRegistry(accountId = "viewer") {
  let viewer: string | null | undefined = undefined
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  const registry = createCommunityDbRegistry(client, accountId, {
    sessionViewer: () => viewer,
  })
  registry.authenticationView.setState((state) => ({ ...state, active: true }))
  const unregister = registerCommunityDbRegistry(registry)
  await registry.preload()
  activeCleanups.push(async () => {
    await act(async () => {
      await client.cancelQueries()
      unregister()
      await registry.cleanup()
      client.clear()
    })
  })
  const confirm = () => {
    viewer = accountId
    act(() => {
      registry.confirmAuthentication()
    })
  }
  const wrapper = ({ children }: PropsWithChildren) => createElement(
    QueryClientProvider,
    { client },
    createElement(CommunityDbProvider, { registry }, children),
  )
  return { client, registry, confirm, wrapper }
}

const serverIdentity = {
  id: "srv",
  name: "Cold Entry Guild",
  discriminator: "0001",
  description: "Test server",
  icon: null,
  ownerId: "viewer",
  isOwner: true,
  memberId: "member-viewer",
  role: "owner" as const,
}

function makeSidebarEnvelope(title = "Sidebar Thread"): SidebarThreadEnvelope {
  const activityAt = new Date(Date.now() - 60_000).toISOString()
  const expiresAt = new Date(Date.parse(activityAt) + 72 * 60 * 60 * 1000).toISOString()
  const server = serverResourceFixture({ id: "srv", name: "Cold Entry Guild", ownerId: "viewer" })
  const textChannel = channelResourceFixture({ id: "c1", serverId: "srv", categoryId: "cat_1", type: "text", name: "general" })
  const forum = channelResourceFixture({ id: "f1", serverId: "srv", categoryId: "cat_1", type: "forum", name: "forum" })
  const thread = channelResourceFixture({
    id: "t1",
    serverId: "srv",
    type: "thread",
    name: title,
    parentChannelId: "f1",
    parentMessageId: "opener-t1",
    creatorId: "viewer",
    archived: false,
    lastMessageAt: activityAt,
  })
  const opener = messageResourceFixture({
    id: "opener-t1",
    channelId: "f1",
    seq: 1,
    content: title,
    type: "chat",
  })
  const summary = CommunityForumSidebarChannelSummarySchema.parse({
    id: "t1",
    serverId: "srv",
    parentChannelId: "f1",
    parentMessageId: "opener-t1",
    name: title,
    activityAt,
    expiresAt,
    unread: true,
    pinnedAt: null,
  })
  return {
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    serverId: "srv",
    channels: [summary],
    canonicalChannels: [summary],
    retainedChannel: null,
    retainedDisposition: null,
    serverNow: new Date().toISOString(),
    resources: fullResourceBundleFixture("viewer", [server], [textChannel, forum, thread], [opener]),
  }
}

function makeEntryPayload() {
  const base = conversationEntryFixture()
  return {
    ...base,
    channel: {
      ...base.channel,
      id: "c1",
      serverId: "srv",
      categoryId: "cat_1",
      name: "general",
      type: "text" as const,
    },
  }
}

function mockLiveApiResponse(path: string) {
  if (path === "/api/community/servers") {
    return serverRailResponseFixture({ servers: [serverIdentity] }, "viewer")
  }
  if (path === "/api/community/servers/srv/categories") {
    return { categories: [categoryResourceFixture({ id: "cat_1", serverId: "srv", name: "General" })] }
  }
  if (path === "/api/community/servers/srv/channels") {
    return {
      channels: [
        channelResourceFixture({ id: "c1", serverId: "srv", categoryId: "cat_1", name: "general", type: "text" }),
        channelResourceFixture({ id: "f1", serverId: "srv", categoryId: "cat_1", name: "forum", type: "forum" }),
      ],
    }
  }
  if (path.startsWith("/api/community/servers/srv/channels?")) {
    return makeSidebarEnvelope("Live Sidebar Thread")
  }
  if (path.startsWith("/api/community/channels/c1/messages")) {
    return makeEntryPayload()
  }
  if (path === "/api/community/users/me/notifications") {
    return [{ serverId: "srv", channelId: null, level: "mentions" }]
  }
  if (path === "/api/community/users/me/server-folders") {
    return {
      folders: [{ id: "folder-1", name: "Work", servers: [{ id: "srv", name: "Cold Entry Guild", icon: null }] }],
    }
  }
  if (path.startsWith("/api/community/users/me/attention")) {
    return {
      resources: resourceBundleFixture({ viewerId: "viewer" }),
      scopes: [],
      items: [],
      limit: 100,
      truncated: false,
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
    }
  }
  if (path === "/api/community/servers/srv/presence") {
    return {
      online: ["viewer"],
      offline: [],
    }
  }
  if (path === "/api/community/channels/c1/presence") {
    return {
      online: ["viewer"],
      offline: [],
    }
  }
  if (path === "/api/community/servers/srv/bans") {
    return { serverId: "srv", bans: [] }
  }
  if (path === "/api/community/servers/srv/invites") {
    return {
      serverId: "srv",
      invites: [],
      resources: resourceBundleFixture({ viewerId: "viewer" }),
    }
  }
  if (path.startsWith("/api/community/servers/srv/members")) {
    return {
      viewerId: "viewer",
      serverId: "srv",
      members: [{
        id: "member-viewer",
        userId: "viewer",
        name: "Viewer",
        discriminator: "0001",
        avatar: "V",
        avatarVersion: 0,
        status: "offline",
        sub: "",
        role: "owner",
        statusEmoji: null,
        statusText: "",
      }],
      total: 1,
      limit: 50,
      hasMore: false,
    }
  }
  if (path.startsWith("/api/community/channels/c1/threads")) {
    return {
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "c1",
      channel: channelResourceFixture({ id: "c1", serverId: "srv", categoryId: "cat_1", name: "general", type: "text" }),
      threads: [],
      page: { hasMore: false, nextCursor: null },
      included: { messages: [], previews: [], tags: [], members: [], profiles: [], participantCounts: [] },
    }
  }
  if (path === "/api/community/channels/c1/pins") {
    return {
      pins: [],
      resources: resourceBundleFixture({ viewerId: "viewer" }),
    }
  }
  throw new Error(`Unexpected apiFetch path: ${path}`)
}

describe("cold-entry online-account gate", () => {
  it("keeps uncached cold-entry hooks pending with zero fetches or AbortErrors until authentication is confirmed, then recovers automatically", async () => {
    apiFetchMock.mockImplementation(async (path: string) => mockLiveApiResponse(path))
    const owner = await createPendingRegistry("viewer")
    expect(owner.registry.isOnlineAccount()).toBe(false)

    const view = renderHook(
      () => ({
        servers: useServers(),
        server: useServer("srv"),
        forumSidebar: useForumSidebarThreads("srv", null),
        channelMeta: useChannelMetadata("srv", "c1"),
        notifications: useNotificationSettings(),
        folders: useFolders(),
        attention: useAccountAttention(),
        serverPresence: usePresence("srv"),
        channelPresence: useChannelPresence("c1"),
        bans: useServerBans("srv", true),
        invites: useInvites("srv", true),
        members: useServerMemberBase("srv"),
        threads: useThreads("c1"),
        pins: usePins("c1"),
      }),
      { wrapper: owner.wrapper },
    )

    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
      })

      expect(apiFetchMock).not.toHaveBeenCalled()
      expect(view.result.current.servers.isError).toBe(false)
      expect(view.result.current.servers.errorUpdatedAt).toBe(0)
      expect(view.result.current.server.isError).toBe(false)
      expect(view.result.current.server.errorUpdatedAt).toBe(0)
      expect(view.result.current.forumSidebar.isError).toBe(false)
      expect(view.result.current.forumSidebar.errorUpdatedAt).toBe(0)
      expect(view.result.current.channelMeta.status).toBe("pending")
      expect(view.result.current.channelMeta.isError).toBe(false)
      expect(view.result.current.channelMeta.errorUpdatedAt).toBe(0)
      expect(view.result.current.notifications.isError).toBe(false)
      expect(view.result.current.folders.isError).toBe(false)
      expect(view.result.current.attention.isError).toBe(false)
      expect(view.result.current.serverPresence.isError).toBe(false)
      expect(view.result.current.channelPresence.isError).toBe(false)
      expect(view.result.current.bans.failed).toBe(false)
      expect(view.result.current.invites.failed).toBe(false)
      expect(view.result.current.members.failed).toBe(false)
      expect(view.result.current.threads.isError).toBe(false)
      expect(view.result.current.pins.isError).toBe(false)

      // Confirm authentication -> all live queries fire automatically without manual retry.
      owner.confirm()

      await waitFor(() => {
        expect(view.result.current.servers.servers.map((s) => s.id)).toEqual(["srv"])
        expect(view.result.current.server.server?.name).toBe("Cold Entry Guild")
        expect(view.result.current.forumSidebar.threads.map((t) => t.id)).toContain("t1")
        expect(view.result.current.channelMeta.status).toBe("readable")
        expect(view.result.current.channelMeta.canRead).toBe(true)
        expect(view.result.current.folders.folders.map((f) => f.id)).toEqual(["folder-1"])
        expect(view.result.current.notifications.server.srv).toBeDefined()
        expect(view.result.current.serverPresence.online).toEqual(["viewer"])
        expect(view.result.current.channelPresence.online).toEqual(["viewer"])
        expect(view.result.current.members.members.map((m) => m.id)).toEqual(["member-viewer"])
        expect(view.result.current.threads.isSuccess).toBe(true)
        expect(view.result.current.pins.isSuccess).toBe(true)
      })

      expect(view.result.current.server.isError).toBe(false)
      expect(view.result.current.forumSidebar.isError).toBe(false)
      expect(view.result.current.channelMeta.isError).toBe(false)
    } finally {
      view.unmount()
    }
  })

  it("preserves instant cached-offline reads while session is unconfirmed with zero network requests", async () => {
    const seedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const seedRegistry = createCommunityDbRegistry(seedClient, "viewer")
    const unregisterSeed = registerCommunityDbRegistry(seedRegistry)
    await seedRegistry.preload()

    const structuralToken = captureCommunityLiveSnapshotToken(seedClient)
    await publishCommunityLiveSnapshot(seedClient, {
      snapshot: { kind: "servers", data: serverRailResponseFixture({ servers: [serverIdentity] }, "viewer") },
      proof: { kind: "structural", token: structuralToken, signal: undefined },
    })
    seedClient.setQueryData(communityKeys.servers(), ["srv"])
    await publishCommunityLiveSnapshot(seedClient, {
      snapshot: {
        kind: "server-detail",
        data: serverDirectoryFixture({
          ...serverIdentity,
          categories: [{
            id: "cat_1",
            name: "General",
            private: false,
            channels: [
              channelResourceFixture({ id: "c1", serverId: "srv", categoryId: "cat_1", name: "general", type: "text" }),
              channelResourceFixture({ id: "f1", serverId: "srv", categoryId: "cat_1", name: "forum", type: "forum" }),
            ],
          }],
        }),
      },
      proof: { kind: "structural", token: structuralToken, signal: undefined },
    })
    recordServerDirectoryWindow(seedRegistry, "srv")
    await publishCommunityLiveSnapshot(seedClient, {
      snapshot: {
        kind: "folders",
        data: { folders: [{ id: "folder-1", name: "Work", servers: [{ id: "srv", name: "Cold Entry Guild", initial: "C", icon: null }] }] },
      },
      proof: { kind: "structural", token: structuralToken, signal: undefined },
    })
    await publishCommunityLiveSnapshot(seedClient, {
      snapshot: {
        kind: "notification-settings",
        data: { raw: [{ serverId: "srv", channelId: null, level: "mentions" }], server: { srv: "mentions" }, channel: {} },
      },
      proof: { kind: "structural", token: structuralToken, signal: undefined },
    })
    const sidebarEnvelope = makeSidebarEnvelope("Cached Sidebar Thread")
    const normalizedSidebar = normalizeForumSidebarEnvelope(sidebarEnvelope, null)
    await publishCommunityForumSidebar(seedClient, {
      serverId: "srv",
      resources: normalizedSidebar.resources,
      channels: normalizedSidebar.channels,
      openers: normalizedSidebar.openers,
      proof: { token: structuralToken, signal: undefined },
    })
    seedClient.setQueryData(communityKeys.forumSidebarThreads("srv"), {
      ...normalizedSidebar.base,
      threads: [],
      window: {
        version: BUSINESS_SCHEMA_VERSION,
        accountId: "viewer",
        serverId: "srv",
        parents: ["c1", "f1"],
        base: normalizedSidebar.base.threads.map(({ id, parentChannelId, parentMessageId }) => ({
          id,
          parentChannelId,
          parentMessageId,
        })),
        retained: null,
      },
    })

    const target = { channelId: "c1", serverId: "srv" } as const
    const entryToken = captureCommunityLiveSnapshotToken(seedClient, "c1")
    const publishedEntry = await publishConversationEntry(seedClient, target, makeEntryPayload(), { token: entryToken })
    seedClient.setQueryData(conversationEntryOptions(seedClient, target).queryKey, publishedEntry)

    const writer = createIdbPersister("viewer")
    await writer.persistClient({
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: dehydrate(seedClient, { shouldDehydrateQuery: shouldDehydrateCommunityQuery }),
    })
    writer.stopPersisting()
    unregisterSeed()
    await seedRegistry.cleanup()
    seedClient.clear()

    // Cold-restore into an unconfirmed owner (`sessionViewer = () => undefined`).
    const cold = await createPendingRegistry("viewer")
    const reader = createIdbPersister("viewer")
    const restore = createCommunityRestorePersister(reader, "viewer")
    await persistQueryClientRestore({
      queryClient: cold.client,
      persister: restore.persister,
      buster: PERSIST_BUSTER,
      maxAge: PERSIST_MAX_AGE_MS,
    })
    const restoredCollections = restore.takeCollections()
    await restoreCommunityCollections(cold.registry, restoredCollections)
    cold.registry.captureRestoredCollections(restoredCollections)
    cold.registry.runtime.ws.actions.activateProfileAccount("viewer")
    discardCommunityRestoreReplacements(cold.registry)
    restoreConversationDisplayWindows(cold.registry, restoredCollections)
    reader.stopPersisting()

    const view = renderHook(
      () => ({
        servers: useServers(),
        server: useServer("srv"),
        forumSidebar: useForumSidebarThreads("srv", null),
        folders: useFolders(),
        notifications: useNotificationSettings(),
        channelMeta: useChannelMetadata("srv", "c1"),
        entry: useConversationEntry({ channelId: "c1", serverId: "srv" }),
      }),
      { wrapper: cold.wrapper },
    )

    try {
      await waitFor(() => {
        expect(view.result.current.servers.servers.map((s) => s.id)).toEqual(["srv"])
        expect(view.result.current.server.server?.id).toBe("srv")
        expect(view.result.current.folders.folders.map((f) => f.id)).toEqual(["folder-1"])
        expect(view.result.current.notifications.server.srv).toBeDefined()
        expect(view.result.current.forumSidebar.threads.map((t) => t.id)).toContain("t1")
        expect(view.result.current.channelMeta.status).toBe("readable")
        expect(view.result.current.channelMeta.canRead).toBe(true)
        expect(view.result.current.entry.canRead).toBe(true)
        expect(view.result.current.entry.window).not.toBeNull()
      })

      expect(apiFetchMock).not.toHaveBeenCalled()
      expect(view.result.current.entry.failed).toBe(false)
      expect(view.result.current.entry.errorUpdatedAt).toBe(0)
      expect(view.result.current.server.isError).toBe(false)
      expect(view.result.current.forumSidebar.isError).toBe(false)
    } finally {
      view.unmount()
    }
  })

  it("blocks use-conversation-entry client.query and reconcileWindow effects while unconfirmed, then converges after confirmation", async () => {
    apiFetchMock.mockImplementation(async (path: string) => mockLiveApiResponse(path))

    // Seed a realistic entry and persist to IndexedDB.
    const tempClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const tempRegistry = createCommunityDbRegistry(tempClient, "viewer")
    const unregisterTemp = registerCommunityDbRegistry(tempRegistry)
    await tempRegistry.preload()
    const target = { channelId: "c1", serverId: "srv" } as const
    const published = await publishConversationEntry(tempClient, target, makeEntryPayload(), {
      token: captureCommunityLiveSnapshotToken(tempClient, "c1"),
    })
    tempClient.setQueryData(conversationEntryOptions(tempClient, target).queryKey, published)

    const writer = createIdbPersister("viewer")
    await writer.persistClient({
      timestamp: Date.now(),
      buster: PERSIST_BUSTER,
      clientState: dehydrate(tempClient, { shouldDehydrateQuery: shouldDehydrateCommunityQuery }),
    })
    writer.stopPersisting()
    unregisterTemp()
    await tempRegistry.cleanup()
    tempClient.clear()

    // Part A: Cold-restore into an unconfirmed owner, remove the message window while setting an uncovered read pointer
    // (the exact condition in use-conversation-entry.ts:381 that bypassed useQuery.enabled).
    const owner = await createPendingRegistry("viewer")
    const reader = createIdbPersister("viewer")
    const restore = createCommunityRestorePersister(reader, "viewer")
    await persistQueryClientRestore({
      queryClient: owner.client,
      persister: restore.persister,
      buster: PERSIST_BUSTER,
      maxAge: PERSIST_MAX_AGE_MS,
    })
    const restoredCollections = restore.takeCollections()
    await restoreCommunityCollections(owner.registry, restoredCollections)
    owner.registry.captureRestoredCollections(restoredCollections)
    owner.registry.runtime.ws.actions.activateProfileAccount("viewer")
    discardCommunityRestoreReplacements(owner.registry)
    reader.stopPersisting()

    owner.client.removeQueries({ queryKey: published.windowKey, exact: true })
    seedCommunityReadState(owner.client, "c1", { lastReadMessageId: "m-missing", lastReadSeq: 5 })

    const querySpy = vi.spyOn(owner.client, "query")
    const navigation = { entryIntent: { href: "/c/channels/srv/c1" } }
    const routeWrapper = ({ children }: PropsWithChildren) => createElement(
      QueryClientProvider,
      { client: owner.client },
      createElement(
        CommunityDbProvider,
        { registry: owner.registry },
        createElement(CommunityRouteContext, { value: { navigation } as never }, children),
      ),
    )

    const view = renderHook(
      () => useConversationEntry({ channelId: "c1", serverId: "srv" }),
      { wrapper: routeWrapper },
    )

    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
      })

      // Trap 1 (:381): client.query MUST NOT fire while !onlineAccount; errorUpdatedAt stays 0 and failed stays false.
      expect(querySpy).not.toHaveBeenCalled()
      expect(apiFetchMock).not.toHaveBeenCalled()
      expect(view.result.current.errorUpdatedAt).toBe(0)
      expect(view.result.current.failed).toBe(false)

      // Confirm authentication -> live fetch runs and converges cleanly.
      owner.confirm()
      await waitFor(() => {
        expect(view.result.current.canRead).toBe(true)
        expect(view.result.current.window).not.toBeNull()
        expect(view.result.current.failed).toBe(false)
      })
    } finally {
      view.unmount()
    }

    // Part B: Trap 2 (:765) — reconcileWindow MUST NOT fire while !onlineAccount even when retained window.key !== resource.windowKey,
    // and fires once authentication is confirmed.
    apiFetchMock.mockClear()
    const owner2 = await createPendingRegistry("viewer")
    owner2.confirm()
    const entryTarget2 = { ...target, newAfterSeq: 1 } as const
    const published2 = await publishConversationEntry(owner2.client, entryTarget2, makeEntryPayload(), {
      token: captureCommunityLiveSnapshotToken(owner2.client, "c1"),
    })
    const entryKey2 = conversationEntryOptions(owner2.client, entryTarget2).queryKey
    owner2.client.setQueryData(entryKey2, published2)

    // Drop back to unconfirmed before mounting the entry so onlineAccount === false while proof stays current.
    act(() => {
      owner2.registry.authenticationBindings.setState((state) => ({
        ...state,
        sessionViewer: () => undefined,
        confirmed: false,
      }))
    })
    expect(owner2.registry.isOnlineAccount()).toBe(false)

    const view2 = renderHook(
      () => useConversationEntry({ channelId: "c1", serverId: "srv" }),
      { wrapper: owner2.wrapper },
    )
    try {
      await waitFor(() => {
        expect(view2.result.current.canRead).toBe(true)
        expect(view2.result.current.window).not.toBeNull()
      })
      act(() => {
        view2.result.current.retainWindow()
      })

      // Now diverge resource.windowKey from the retained window.key with a newer latestSeq so reconcileWindow would fire if unguarded.
      const altWindowKey = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "m1" })
      act(() => {
        owner2.client.setQueryData(altWindowKey, {
          pages: [{ messages: [{ id: "m1" }], latestSeq: 10, hasMoreOlder: false, hasMoreNewer: false, olderCursor: null, newerCursor: null }],
          pageParams: [{ mode: "anchor", anchor: "m1" }],
        })
        owner2.client.setQueryData(entryKey2, { ...published2, windowKey: altWindowKey })
      })

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
      })

      expect(apiFetchMock).not.toHaveBeenCalled()
      expect(view2.result.current.failed).toBe(false)
      expect(view2.result.current.errorUpdatedAt).toBe(0)

      // Confirm authentication -> reconcileWindow runs cleanly without AbortError.
      act(() => {
        owner2.registry.authenticationBindings.setState((state) => ({
          ...state,
          sessionViewer: () => "viewer",
          confirmed: true,
        }))
      })
      await waitFor(() => {
        expect(apiFetchMock).toHaveBeenCalled()
      })
      expect(view2.result.current.failed).toBe(false)
    } finally {
      view2.unmount()
    }
  })
})
