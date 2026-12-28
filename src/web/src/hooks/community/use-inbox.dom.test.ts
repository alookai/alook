import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import {
  attentionSnapshotScenarioFixture,
  channelResourceFixture,
  fullResourceBundleFixture,
  messageResourceFixture,
  profileResourceFixture,
  serverRailResponseFixture,
  serverResourceFixture,
} from "@/test/community-resource-fixtures"
import React, { useLayoutEffect } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  appendDecisionCardResponder,
  buildDecisionCardEmbed,
  COMMUNITY_INBOX_CONTEXT_HEADER,
  DecisionCardInputSchema,
  type AccountAttentionSnapshot,
} from "@alook/shared"
import type { CommunityProfile } from "@/lib/community/models/people"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  CommunityDbProvider,
  useDmProjection,
} from "@/lib/community-db/projections"
import {
  createCommunityDbRegistry,
  registerCommunityDbRegistry,
} from "@/lib/community-db/collections"
import {
  clearAttentionScopeOptimistically,
  ingestAttentionSnapshot,
  ingestReadStateSnapshot,
  captureCommunityLiveSnapshotToken,
  publishAccountAttentionSnapshot,
  projectCommunityWsEventToDb,
  applyCommunityDmBlockAccess,
  ingestServers,
  publishCommunityResourceBundle,
} from "@/lib/community-db/sync"
import { useCommunityWsStore } from "@/stores/community/ws"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { communityKeys } from "@/lib/query-keys"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { useAccountAttention } from "./use-account-attention"
import { useInboxAttention, useInboxMarked, useMessageMarked } from "./use-inbox"
import { projectForumSidebarStructure } from "@/lib/community/channels/forum-sidebar"
import { mapForumFeedPages } from "./use-forum-feed"
import { assessConversationScope } from "@/lib/community/navigation/conversation-entry"

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

function makeIncludedChannel(
  id: string,
  name: string,
  overrides: Partial<AccountAttentionSnapshot["included"]["channels"][number]> = {},
): AccountAttentionSnapshot["included"]["channels"][number] {
  return {
    id,
    serverId: "server",
    name,
    type: "text",
    parentChannelId: null,
    parentMessageId: null,
    creatorId: null,
    archived: false,
    lastMessageAt: "2026-09-28T00:00:30.000Z",
    ...overrides,
  }
}

function makeScope(
  channelId: string,
  overrides: Partial<AccountAttentionSnapshot["scopes"][number]> = {},
): AccountAttentionSnapshot["scopes"][number] {
  return {
    scopeId: channelId,
    channelId,
    serverId: "server",
    parentChannelId: null,
    ordinaryUnread: true,
    lastUnreadSeq: 1,
    lastAttentionSeq: null,
    attentionCount: 0,
    ...overrides,
  }
}

function makeDecisionEmbed(summary: string, question: string) {
  return buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary,
      questions: [{
        id: "q1",
        question,
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
      }],
    }),
    [{ userId: "viewer", handle: "viewer#0001" }],
  )
}

function makeQuestionItem(messageId: string, scopeId: string, createdAt: string) {
  return {
    id: `question:${messageId}`,
    kind: "question" as const,
    sourceId: messageId,
    scopeId,
    messageId,
    actorUserId: "peer",
    createdAt,
  }
}

function forumSnapshot(): AccountAttentionSnapshot {
  return attentionSnapshotScenarioFixture({
    scopes: [makeScope("forum", { lastUnreadSeq: 20, unreadCount: 2 })],
    items: [10, 20].map((seq) => ({
      id: `forum_post:child-${seq}`,
      kind: "forum_post" as const,
      sourceId: `child-${seq}`,
      scopeId: "forum",
      messageId: `opener-${seq}`,
      actorUserId: null,
      childChannelId: `child-${seq}`,
      openerSeq: seq,
      readTarget: { channelId: "forum", seq },
      createdAt: `2026-09-28T00:00:${seq}.000Z`,
    })),
    limit: 100,
    truncated: false,
    included: {
      servers: [{ id: "server", name: "Server", discriminator: "0001" }],
      channels: [
        makeIncludedChannel("forum", "Forum", { type: "forum" }),
        makeIncludedChannel("child-10", "Derived A", {
          type: "thread",
          parentChannelId: "forum",
          parentMessageId: "opener-10",
          lastMessageAt: "2026-09-28T00:00:10.000Z",
          openerSeq: 10,
          openerUnread: true,
        }),
        makeIncludedChannel("child-20", "Derived B", {
          type: "thread",
          parentChannelId: "forum",
          parentMessageId: "opener-20",
          lastMessageAt: "2026-09-28T00:00:20.000Z",
          openerSeq: 20,
          openerUnread: true,
        }),
      ],
      dms: [],
      profiles: [],
      messages: [10, 20].map((seq) => ({
        id: `opener-${seq}`,
        channelId: "forum",
        type: "chat" as const,
        seq,
        createdAt: `2026-09-28T00:00:${seq}.000Z`,
        content: `Post ${seq}`,
      })),
    },
  })
}

function truncatedAttentionOnlySnapshot(): AccountAttentionSnapshot {
  return attentionSnapshotScenarioFixture({
    scopes: [makeScope("channel", {
      ordinaryUnread: false,
      lastUnreadSeq: 30,
      lastAttentionSeq: 30,
      attentionCount: 3,
    })],
    items: [],
    limit: 1,
    truncated: true,
    included: {
      servers: [{ id: "server", name: "Server", discriminator: "0001" }],
      channels: [makeIncludedChannel("channel", "Attention only")],
      dms: [],
      profiles: [],
      messages: [],
    },
  })
}

function truncatedAttentionWithBoundedItemSnapshot(): AccountAttentionSnapshot {
  const snapshot = truncatedAttentionOnlySnapshot()
  return attentionSnapshotScenarioFixture({
    ...snapshot,
    items: [{
      id: "mention:mention",
      kind: "mention",
      sourceId: "mention",
      scopeId: "channel",
      messageId: "message",
      actorUserId: "author",
      createdAt: "2026-09-28T00:00:30.000Z",
    }],
    included: {
      ...snapshot.included,
      profiles: [{
        userId: "author",
        name: "Author",
        discriminator: "0002",
        avatar: "",
        avatarVersion: 0,
      }],
      messages: [{
        id: "message",
        channelId: "channel",
        type: "chat",
        authorId: "author",
        authorName: "Author",
        seq: 30,
        createdAt: "2026-09-28T00:00:30.000Z",
        content: "hello",
      }],
    },
  })
}

function emptyAttentionScopeSnapshot(): AccountAttentionSnapshot {
  const snapshot = truncatedAttentionOnlySnapshot()
  return attentionSnapshotScenarioFixture({
    ...snapshot,
    scopes: [{
      ...snapshot.scopes[0]!,
      lastUnreadSeq: 0,
      lastAttentionSeq: null,
      attentionCount: 0,
    }],
    limit: 100,
    truncated: false,
  })
}

function dmSnapshot({ mention = false }: { mention?: boolean } = {}): AccountAttentionSnapshot {
  return attentionSnapshotScenarioFixture({
    scopes: [makeScope("dm", {
      serverId: null,
      ordinaryUnread: !mention,
      lastUnreadSeq: 9,
      unreadCount: 3,
      lastAttentionSeq: mention ? 9 : null,
      attentionCount: mention ? 1 : 0,
    })],
    items: mention ? [{
      id: "mention:dm-mention",
      kind: "mention",
      sourceId: "dm-mention",
      scopeId: "dm",
      messageId: "dm-message",
      actorUserId: "peer",
      createdAt: "2026-09-28T00:00:09.000Z",
    }] : [],
    limit: 100,
    truncated: false,
    included: {
      servers: [],
      channels: [],
      dms: [{
        id: "dm",
        userId: "peer",
        name: "Peer",
        discriminator: "0002",
        avatar: "P",
        avatarVersion: 2,
        lastMessageAt: "2026-09-28T00:00:09.000Z",
        lastUnreadSeq: 9,
      }],
      profiles: [{
        userId: "peer",
        name: "Peer",
        discriminator: "0002",
        avatar: "P",
        avatarVersion: 2,
      }],
      messages: mention ? [{
        id: "dm-message",
        channelId: "dm",
        type: "chat",
        authorId: "peer",
        authorName: "Peer",
        seq: 9,
        createdAt: "2026-09-28T00:00:09.000Z",
        content: "hello",
      }] : [],
    },
  })
}

function childThreadSnapshot(): AccountAttentionSnapshot {
  return attentionSnapshotScenarioFixture({
    scopes: [makeScope("child", { parentChannelId: "parent", lastUnreadSeq: 7 })],
    items: [],
    limit: 100,
    truncated: false,
    included: {
      servers: [{ id: "server", name: "Server", discriminator: "0001" }],
      channels: [
        makeIncludedChannel("parent", "Parent", { lastMessageAt: "2026-09-28T00:00:06.000Z" }),
        makeIncludedChannel("child", "Child", {
          type: "thread",
          parentChannelId: "parent",
          parentMessageId: "opener",
          lastMessageAt: "2026-09-28T00:00:07.000Z",
          openerSeq: 7,
          openerUnread: false,
        }),
      ],
      dms: [],
      profiles: [],
      messages: [{
        id: "opener",
        channelId: "parent",
        type: "chat",
        seq: 7,
        createdAt: "2026-09-28T00:00:07.000Z",
        content: "Child",
      }],
    },
  })
}

function friendRequestSnapshot(): AccountAttentionSnapshot {
  return attentionSnapshotScenarioFixture({
    scopes: [],
    items: [{
      id: "friend_request:request",
      kind: "friend_request",
      sourceId: "request",
      scopeId: null,
      messageId: null,
      actorUserId: "requester",
      createdAt: "2026-09-28T00:00:05.000Z",
    }],
    limit: 100,
    truncated: false,
    included: {
      servers: [],
      channels: [],
      dms: [],
      profiles: [{
        userId: "requester",
        name: "Requester",
        discriminator: "0004",
        avatar: "R",
        avatarVersion: 4,
      }],
      messages: [],
    },
  })
}

type Harness = Awaited<ReturnType<typeof createHarness>>
type HarnessOpts = { owner?: boolean; previewProfiles?: ReadonlyMap<string, CommunityProfile> }

async function withHarness(
  optsOrFn: HarnessOpts | ((harness: Harness) => Promise<void>),
  maybeFn?: (harness: Harness) => Promise<void>,
) {
  const opts = typeof optsOrFn === "function" ? undefined : optsOrFn
  const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn!
  const harness = await createHarness(opts)
  try {
    await fn(harness)
  } finally {
    harness.dispose()
  }
}

function makeDbWrapper(client: QueryClient, registry: ReturnType<typeof createCommunityDbRegistry>) {
  return function DbWrapper({ children }: React.PropsWithChildren) {
    return React.createElement(QueryClientProvider, { client }, React.createElement(CommunityDbProvider, { registry }, children))
  }
}

async function createHarness({
  owner = false,
  previewProfiles,
}: {
  owner?: boolean
  previewProfiles?: ReadonlyMap<string, CommunityProfile>
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const registry = createCommunityDbRegistry(queryClient, "viewer")
  await registry.preload()
  const unregister = registerCommunityDbRegistry(registry)
  registry.runtime.ws.actions.reset()
  registry.runtime.ws.actions.activateProfileAccount("viewer")
  let latest: ReturnType<typeof useInboxAttention> | undefined
  const paints: Array<{ count: number; channels: string[]; children: string[] }> = []
  function Probe() {
    const attention = useInboxAttention()
    latest = attention
    useLayoutEffect(() => {
      paints.push({
        count: attention.exactAttentionCount,
        channels: attention.servers.flatMap(server => server.channels.filter(channel => channel.hasDirectUnread !== false).map(channel => channel.channelId)),
        children: attention.servers.flatMap((server) => (
          server.channels.flatMap((channel) => channel.children.map((child) => child.channelId))
        )),
      })
    })
    return null
  }
  function OwnerProbe() {
    useAccountAttention()
    return React.createElement(Probe)
  }
  const probe = React.createElement(owner ? OwnerProbe : Probe)
  const PreviewOwner = CommunityPreviewProfileOwner as React.ComponentType<{
    profiles: NonNullable<typeof previewProfiles>
    children?: React.ReactNode
  }>
  const rendered = render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(
        CommunityDbProvider,
        { registry },
        previewProfiles
          ? React.createElement(PreviewOwner, { profiles: previewProfiles }, probe)
          : probe,
      ),
    ),
  )
  return {
    queryClient,
    registry,
    paints,
    rendered,
    get latest() {
      if (!latest) throw new Error("attention hook did not mount")
      return latest
    },
    dispose() {
      rendered.unmount()
      unregister()
    },
  }
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

describe("useInboxAttention", () => {
  it.each(["dm", "thread"] as const)("publishes current validated attention %s presentation through the HTTP owner", async (kind) => {
    const snapshot = kind === "dm" ? dmSnapshot() : childThreadSnapshot()
    apiFetchMock.mockResolvedValue(snapshot)
    await withHarness({ owner: true }, async (harness) => {
      await waitFor(() => {
        if (kind === "dm") {
          expect(harness.latest.dms).toEqual([expect.objectContaining({ channelId: "dm", otherUserName: "Peer", lastUnreadSeq: 9 })])
          expect(harness.registry.collections.channelMemberships.get("dm:peer:access")).toMatchObject({ channelId: "dm", userId: "peer", relation: "access" })
        } else {
          expect(harness.latest.servers[0]?.channels[0]?.children[0]).toMatchObject({ channelId: "child", openerSeq: 7, openerUnread: false })
          expect(harness.registry.collections.channels.get("child")).toMatchObject({ openerSeq: 7, openerUnread: false })
        }
      })
      expect(harness.latest.isSuccess).toBe(true)
    })
  })

  it("rejects a raw current attention DM descriptor before any collection changes", async () => {
    await withHarness(async (harness) => {
      const snapshot = dmSnapshot()
      snapshot.included.dms[0].userId = "missing-full-peer"
      const snapCollections = () => Object.fromEntries(
        Object.entries(harness.registry.collections).map(([name, col]) => [name, [...col.values()]]),
      )
      const before = snapCollections()
      expect(() => ingestAttentionSnapshot(harness.registry, snapshot)).toThrow()
      expect(snapCollections()).toEqual(before)
    })
  })

  it("keeps newer canonical opener facts through a held attention query", async () => {
    await withHarness(async (harness) => {
      const snapshot = childThreadSnapshot()
      ingestAttentionSnapshot(harness.registry, snapshot)
      const token = captureCommunityLiveSnapshotToken(harness.queryClient)
      const child = harness.registry.collections.channels.get("child")!
      await writeCommunityCollectionRows(harness.registry, "channels", [{ ...child, openerSeq: 9, openerUnread: true }], row => row.id)
      projectCommunityWsEventToDb(harness.queryClient, { type: "community:channel.update", channelId: "child", serverId: "server", changes: { name: "Newer child" } })
      await publishAccountAttentionSnapshot(harness.queryClient, { snapshot, proof: { token, signal: undefined } })
      expect(harness.registry.collections.channels.get("child")).toMatchObject({ name: "Newer child", openerSeq: 9, openerUnread: true })
    })
  })

  it("rejects held attention after a current DM block retires its access", async () => {
    await withHarness(async (harness) => {
      const snapshot = dmSnapshot()
      ingestAttentionSnapshot(harness.registry, snapshot)
      const token = captureCommunityLiveSnapshotToken(harness.queryClient)
      applyCommunityDmBlockAccess(harness.registry, "peer", true)
      expect(harness.registry.runtime.ws.actions.isChannelAccessRevoked("dm", null)).toBe(true)
      expect(() => publishAccountAttentionSnapshot(harness.queryClient, { snapshot, proof: { token, signal: undefined } })).toThrow("Stale community live snapshot")
      expect(harness.registry.runtime.ws.actions.isChannelAccessRevoked("dm", null)).toBe(true)
    })
  })

  it("keeps unread server identity aligned with its canonical owner", async () => {
    await withHarness(async (harness) => {
      const server = {
        id: "server",
        name: "Server",
        discriminator: "0001",
        initial: "S",
        active: false,
        unread: true,
        mentions: 0,
        icon: "/first-server-icon.png",
      }
      act(() => {
        ingestServers(harness.registry, serverRailResponseFixture({ servers: [server] }, harness.registry.accountId))
        ingestAttentionSnapshot(harness.registry, {
          ...forumSnapshot(),
          resources: {
            ...forumSnapshot().resources,
            servers: [serverResourceFixture({
              id: server.id,
              name: server.name,
              discriminator: server.discriminator,
              icon: server.icon,
              ownerId: "viewer",
            })],
          },
        })
      })
      await waitFor(() => expect(harness.latest.servers[0]).toMatchObject({
        serverName: "Server",
        serverIcon: "/first-server-icon.png",
      }))
      act(() => ingestServers(
        harness.registry,
        serverRailResponseFixture({ servers: [{ ...server, name: "Renamed", icon: null }] }, harness.registry.accountId),
      ))
      await waitFor(() => expect(harness.latest.servers[0]).toMatchObject({
        serverName: "Renamed",
        serverIcon: null,
      }))
    })
  })

  it("rejects stale marked and message-mark responses instead of publishing empty success", async () => {
    const wrapperFor = (queryClient: QueryClient) => function Wrapper({ children }: React.PropsWithChildren) {
      return React.createElement(CommunityTestProvider, { client: queryClient, retainOwner: true }, children)
    }

    apiFetchMock.mockResolvedValueOnce({ marked: [], stale: true })
    const markedOwner = await createCommunityQueryOwner()
    const marked = renderHook(() => useInboxMarked(true), { wrapper: wrapperFor(markedOwner.client) })
    await waitFor(() => expect(marked.result.current.error).toMatchObject({ name: "StaleReadError" }))
    expect(marked.result.current.data).toBeUndefined()
    marked.unmount()

    apiFetchMock.mockResolvedValueOnce({ marked: false, stale: true })
    const messageOwner = await createCommunityQueryOwner()
    const messageMarked = renderHook(() => useMessageMarked("message", true), { wrapper: wrapperFor(messageOwner.client) })
    await waitFor(() => expect(messageMarked.result.current.error).toMatchObject({ name: "StaleReadError" }))
    expect(messageMarked.result.current.data).toBeUndefined()
    messageMarked.unmount()
  })

  it("projects a DM only while its canonical owner is present", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, dmSnapshot()))
      await waitFor(() => expect(harness.latest.dms).toEqual([expect.objectContaining({
        channelId: "dm", otherUserName: "Peer", lastUnreadSeq: 9, unreadCount: 3,
      })]))

      const profileKey = communityKeys.communityDbCollection("viewer", "profiles")
      act(() => {
        harness.registry.collections.profiles.utils.writeDelete("peer")
        harness.queryClient.setQueryData(profileKey, [])
      })
      await waitFor(() => expect(harness.latest.dms).toEqual([]))
    })
  })

  it("projects child opener fields and skips the child when its parent disappears", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, childThreadSnapshot()))
      await waitFor(() => expect(harness.latest.servers[0]?.channels[0]?.children[0]).toMatchObject({
        channelId: "child", parentChannelId: "parent", openerMessageId: "opener", openerSeq: 7, openerUnread: false,
      }))

      const channelKey = communityKeys.communityDbCollection("viewer", "channels")
      const channels = harness.queryClient.getQueryData<Array<{ id: string }>>(channelKey) ?? []
      act(() => {
        harness.registry.collections.channels.utils.writeDelete("parent")
        harness.queryClient.setQueryData(channelKey, channels.filter((channel) => channel.id !== "parent"))
      })
      await waitFor(() => expect(harness.latest.servers[0]?.channels ?? []).toEqual([]))
    })
  })

  it("keeps forum opener facts in their parent channel and sorts independent channels", async () => {
    const snapshot = forumSnapshot()
    snapshot.scopes[0] = { ...snapshot.scopes[0]!, ordinaryUnread: false }
    snapshot.scopes.push({
      scopeId: "direct", channelId: "direct", serverId: "server", parentChannelId: null,
      ordinaryUnread: true, lastUnreadSeq: 40, lastAttentionSeq: null, attentionCount: 0,
    })
    snapshot.included.channels.push(makeIncludedChannel("direct", "Direct", { lastMessageAt: "2026-09-28T00:00:40.000Z" }))
    snapshot.resources.channels.push(channelResourceFixture({ id: "direct", serverId: "server", name: "Direct", lastMessageAt: "2026-09-28T00:00:40.000Z" }))
    snapshot.resources.memberships.push({ channelId: "direct", userId: "viewer", relation: "access", source: "explicit" })
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, snapshot))
      await waitFor(() => expect(harness.latest.servers[0]?.channels.map((row) => row.channelId)).toEqual(["direct", "forum"]))
      expect(harness.latest.servers[0]?.channels[1]).toMatchObject({ channelId: "forum", hasDirectUnread: true, lastUnreadSeq: 20 })
      expect(harness.latest.servers[0]?.channels[1]?.children).toEqual([])
    })
  })

  it("falls back nullable friend identity fields and skips a missing profile", async () => {
    const nullableProfile = new Map<string, CommunityProfile>([["requester", {
      id: "requester", name: null, avatar: null, avatarVersion: null,
    } as unknown as CommunityProfile]])
    await withHarness({ previewProfiles: nullableProfile }, async (fallbackHarness) => {
      act(() => ingestAttentionSnapshot(fallbackHarness.registry, friendRequestSnapshot()))
      await waitFor(() => expect(fallbackHarness.latest.friendRequests).toEqual([{
        id: "request", userId: "requester", name: "Deleted user", avatar: "", avatarVersion: null, createdAt: "2026-09-28T00:00:05.000Z",
      }]))
    })

    await withHarness({ previewProfiles: new Map() }, async (missingHarness) => {
      act(() => ingestAttentionSnapshot(missingHarness.registry, friendRequestSnapshot()))
      await waitFor(() => expect(missingHarness.latest.friendRequests).toEqual([]))
    })
  })

  it("uses the DM owner name for a DM mention", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, dmSnapshot({ mention: true })))
      await waitFor(() => expect(harness.latest.mentions).toEqual([expect.objectContaining({
        id: "dm-mention", server: "Peer", channelId: "dm",
      })]))
    })
  })

  it.each(["nonempty", "known-empty", "unread", "missing-target"])("distinguishes %s Marked display from refresh failure", async mode => {
    const { client, registry } = await createCommunityQueryOwner()
    const message = messageResourceFixture({ id: "cached-marked", channelId: "dm", content: "Cached marked body" })
    await publishCommunityResourceBundle(client, fullResourceBundleFixture("viewer", [], [channelResourceFixture({ id: "dm", type: "dm", serverId: null })], mode === "nonempty" ? [message] : []), { token: captureCommunityLiveSnapshotToken(client) })
    if (mode !== "unread") client.setQueryData(communityKeys.inboxMarked(), { marked: mode === "known-empty" ? [] : [{ id: "mark", server: "", serverId: null, channel: "DM", channelId: "dm", m: { id: message.id } }] })
    let fail!: () => void
    apiFetchMock.mockReturnValue(new Promise<never>((_resolve, reject) => { fail = () => reject(new Error("Refresh unavailable")) }))
    const rendered = renderHook(() => useInboxMarked(true), {
      wrapper: ({ children }: React.PropsWithChildren) => React.createElement(CommunityTestProvider, { client, registry, retainOwner: true }, children),
    })
    const display = mode === "nonempty" || mode === "known-empty"
    await waitFor(() => expect(rendered.result.current.isFetching).toBe(true))
    await waitFor(() => expect(rendered.result.current.isDisplayReady).toBe(display))
    if (mode === "nonempty") expect(rendered.result.current.marked[0]?.m.content).toBe("Cached marked body")
    if (mode === "missing-target") expect(rendered.result.current.canonicalPending).toBe(true)
    await act(async () => { fail() })
    await waitFor(() => expect(rendered.result.current.isError).toBe(true))
    expect(rendered.result.current.isDisplayReady).toBe(display)
    expect(rendered.result.current.isInitialError).toBe(!display)
  })

  it("publishes a canonical marked row when the marked surface is enabled", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(queryClient, "viewer")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    apiFetchMock.mockResolvedValueOnce({
      resources: fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "server" })], [channelResourceFixture({ id: "channel", serverId: "server" })], [
        messageResourceFixture({ id: "message", channelId: "channel", seq: 5, authorId: "peer", createdAt: "2026-09-28T00:00:05.000Z", content: "keep",
          replyToId: "outside-page", replyTo: { id: "outside-page", authorId: "original", authorName: "Original" } }),
        messageResourceFixture({ id: "outside-page", channelId: "channel", seq: 1, authorId: "original", content: "Marked elsewhere, outside this page" }),
      ]),
      marked: [{
        id: "mark",
        server: "Server",
        serverId: "server",
        channel: "General",
        channelId: "channel",
        m: {
          id: "message", authorId: "peer",
          type: "chat",
          seq: 5,
          createdAt: "2026-09-28T00:00:05.000Z",
          content: "keep",
        },
      }],
    })
    const rendered = renderHook(() => useInboxMarked(true), { wrapper: makeDbWrapper(queryClient, registry) })
    try {
      await waitFor(() => expect(rendered.result.current.marked).toEqual([expect.objectContaining({
        id: "mark",
        channelId: "channel",
        m: expect.objectContaining({ id: "message", content: "keep", replyTo: expect.objectContaining({ id: "outside-page", text: "Marked elsewhere, outside this page" }) }),
      })]))
      expect(rendered.result.current.data?.marked.map(row => row.m.id)).toEqual(["message"])
      expect(registry.collections.messages.get("outside-page")?.content).toBe("Marked elsewhere, outside this page")
    } finally {
      rendered.unmount()
      unregister()
      await registry.cleanup()
      queryClient.clear()
    }
  })

  it("resolves the peer of a saved outgoing DM before the DM list is read", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const dm = channelResourceFixture({ id: "dm", type: "dm", serverId: null })
    const message = messageResourceFixture({ id: "outgoing", channelId: dm.id, authorId: "viewer", content: "Saved outgoing DM" })
    const peer = profileResourceFixture({ id: "peer", name: "Mika", discriminator: "0017", avatar: "M" })
    apiFetchMock.mockResolvedValueOnce({
      resources: {
        ...fullResourceBundleFixture("viewer", [], [dm], [message], [profileResourceFixture(), peer]),
        dmPeers: [{ channelId: dm.id, userId: peer.id }],
      },
      marked: [{
        id: "mark", server: "", serverId: null, channel: "Conversation", channelId: dm.id,
        m: { id: message.id },
      }],
    })
    const rendered = renderHook(() => ({ marked: useInboxMarked(true), dms: useDmProjection() }), {
      wrapper: makeDbWrapper(client, registry),
    })
    await waitFor(() => {
      expect(rendered.result.current.marked.marked[0]?.m.content).toBe("Saved outgoing DM")
      expect(rendered.result.current.dms).toEqual([
        expect.objectContaining({ id: dm.id, userId: peer.id, name: "Mika", avatar: "M" }),
      ])
    })
    const options = apiFetchMock.mock.calls[0]?.[1] as { headers?: HeadersInit } | undefined
    expect(new Headers(options?.headers).get(COMMUNITY_INBOX_CONTEXT_HEADER)).toBe("1")
  })

  it("counts an aggregate-only attention conversation when bounded items are absent", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, truncatedAttentionOnlySnapshot()))
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(1))
      expect(harness.latest.servers[0]?.channels[0]).toMatchObject({ channelId: "channel", mentionCount: 3, hasDirectUnread: true })
      expect(harness.latest.mentions).toEqual([])
    })
  })

  it("does not double-count the conversation when its bounded item arrives", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, truncatedAttentionOnlySnapshot()))
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(1))
      act(() => ingestAttentionSnapshot(harness.registry, truncatedAttentionWithBoundedItemSnapshot()))
      await waitFor(() => expect(harness.latest.mentions).toHaveLength(1))
      expect(harness.latest.exactAttentionCount).toBe(1)
    })
  })

  it("does not create a row or count for an empty attention-only scope", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, emptyAttentionScopeSnapshot()))
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(0))
      expect(harness.latest.servers).toEqual([])
      expect(harness.latest.hasUnread).toBe(false)
    })
  })

  it("keeps two genuinely unread children separate without an unread parent cursor", async () => {
    const snapshot = forumSnapshot()
    snapshot.scopes = [10, 20].map((seq, index) => ({
      scopeId: `child-${seq}`, channelId: `child-${seq}`, serverId: "server", parentChannelId: "forum",
      ordinaryUnread: true, lastUnreadSeq: index + 3, lastAttentionSeq: null, attentionCount: 0,
    }))
    snapshot.items = []
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, snapshot))
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(2))
      const parent = harness.latest.servers[0]?.channels[0]
      expect(parent).toMatchObject({ channelId: "forum", hasDirectUnread: false })
      expect(parent?.children).toEqual([
        expect.objectContaining({ channelId: "child-20", lastUnreadSeq: 4, openerSeq: 20 }),
        expect.objectContaining({ channelId: "child-10", lastUnreadSeq: 3, openerSeq: 10 }),
      ])
      expect(parent?.lastUnreadSeq).toBeUndefined()
    })
  })

  it("keeps two unread forum openers in one actual parent channel card", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, forumSnapshot()))
      await waitFor(() => expect(harness.latest.servers[0]?.channels[0]).toMatchObject({
        channelId: "forum", hasDirectUnread: true, lastUnreadSeq: 20, unreadCount: 2, children: [],
        forumOpeners: [
          { channelId: "child-10", openerMessageId: "opener-10", openerSeq: 10, openerUnread: true },
          { channelId: "child-20", openerMessageId: "opener-20", openerSeq: 20, openerUnread: true },
        ],
      }))
      expect(harness.latest.exactAttentionCount).toBe(1)
      expect(harness.latest.items.map(item => item.messageId)).toEqual(["opener-10", "opener-20"])
      expect(harness.latest.mentions).toEqual([])
    })
  })

  it("keeps only the newer opener fact in the same parent card after a partial read", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, forumSnapshot()))
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(1))
      act(() => { clearAttentionScopeOptimistically(harness.registry, "forum", 10) })
      await waitFor(() => expect(harness.latest.items.map(item => item.messageId)).toEqual(["opener-20"]))
      expect(harness.latest.servers[0]?.channels[0]).toMatchObject({
        channelId: "forum", hasDirectUnread: true, lastUnreadSeq: 20, children: [],
        forumOpeners: [{ channelId: "child-20", openerMessageId: "opener-20", openerSeq: 20 }],
      })
      expect(harness.latest.exactAttentionCount).toBe(1)
      act(() => { clearAttentionScopeOptimistically(harness.registry, "forum", 20) })
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(0))
      expect(harness.latest.servers).toEqual([])
    })
  })

  it("never paints a positive badge without an actual unread channel card", async () => {
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, forumSnapshot()))
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(1))
      expect(harness.paints.some(paint => paint.count > 0 && paint.channels.length + paint.children.length === 0)).toBe(false)
    })
  })

  it("ingests archived unread forum openers for Inbox while keeping them isolated from sidebar, active forum feed, and unverified entry", async () => {
    const base = forumSnapshot()
    const markArchived = <T extends { id: string }>(rows: T[]) => rows.map((ch) => (ch.id === "child-20" ? { ...ch, archived: true } : ch))
    const snapshot: AccountAttentionSnapshot = {
      ...base,
      included: { ...base.included, channels: markArchived(base.included.channels) },
      resources: { ...base.resources, channels: markArchived(base.resources.channels) },
    }
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, snapshot))
      await waitFor(() => expect(harness.latest.servers[0]?.channels[0]?.forumOpeners).toHaveLength(2))
      expect(harness.latest.servers[0]?.channels[0]).toMatchObject({
        channelId: "forum",
        children: [],
        forumOpeners: [
          { channelId: "child-10", openerMessageId: "opener-10", openerSeq: 10, openerUnread: true },
          { channelId: "child-20", openerMessageId: "opener-20", openerSeq: 20, openerUnread: true },
        ],
      })

      expect(harness.registry.collections.channels.get("child-20")?.archived).toBe(true)

      const channels = [...harness.registry.collections.channels.values()]
      const memberships = [...harness.registry.collections.channelMemberships.values()]
      const messages = [...harness.registry.collections.messages.values()]
      const sidebar = projectForumSidebarStructure(channels, memberships, messages, "viewer", "server", null, Date.parse("2026-09-28T00:01:00.000Z"))
      expect(sidebar.threads.some((thread) => thread.id === "child-20")).toBe(false)

      const channelsById = new Map(channels.map((ch) => [ch.id, ch]))
      const messagesById = new Map(messages.map((msg) => [msg.id, { ...msg, type: msg.type }]))
      const activeFeed = mapForumFeedPages(
        [{
          serverId: "server",
          parentType: "forum",
          hasMore: false,
          threads: [
            { id: "child-10", openerMessageId: "opener-10", participantIds: [] },
            { id: "child-20", openerMessageId: "opener-20", participantIds: [] },
          ],
        }],
        messagesById as never,
        channelsById,
        new Map(),
        null,
      )
      expect(activeFeed.map((post) => post.id)).toEqual(["child-10"])
      expect(assessConversationScope(harness.queryClient, { channelId: "child-20", serverId: "server" })).toEqual({ reason: "archived" })
    })
  })

  it("keeps the last complete channel state when a refresh fails", async () => {
    apiFetchMock.mockResolvedValueOnce(forumSnapshot())
    await withHarness({ owner: true }, async (harness) => {
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(1))
      apiFetchMock.mockRejectedValueOnce(new Error("offline"))
      await act(async () => { await harness.latest.refetch() })
      expect(harness.latest.exactAttentionCount).toBe(1)
      expect(harness.latest.servers[0]?.channels[0]).toMatchObject({ channelId: "forum", lastUnreadSeq: 20, children: [] })
      expect(harness.latest.isInitialError).toBe(false)
    })
  })

  it("exposes an initial error instead of an empty success", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("offline"))
    await withHarness({ owner: true }, async (harness) => {
      await waitFor(() => expect(harness.latest.isInitialError).toBe(true))
      expect(harness.latest.isLoading).toBe(false)
      expect(harness.latest.exactAttentionCount).toBe(0)
    })
  })

  it("projects unread question attention items into todos and drops them immediately when viewer responds", async () => {
    const embed = makeDecisionEmbed("Confirm rollout", "Ship tonight?")
    const dm = dmSnapshot()
    const questionMessage = {
      ...dm.resources.messages[0],
      id: "dm-q1", channelId: "dm", seq: 9, authorId: "peer", authorName: "Peer",
      authorAvatar: "P", authorAvatarVersion: 0, type: "question" as const, content: "Confirm rollout",
      createdAt: "2026-09-27T00:00:00.000Z", replyToId: null, clientNonce: null, attachments: [], embeds: [embed],
    }
    const snapshot = {
      ...dm,
      items: [makeQuestionItem("dm-q1", "dm", "2026-09-27T00:00:00.000Z")],
      included: {
        ...dm.included,
        messages: [{
          id: "dm-q1", channelId: "dm", type: "question" as const, authorId: "peer", authorName: "Peer",
          seq: 9, createdAt: "2026-09-27T00:00:00.000Z", content: "Confirm rollout",
        }],
      },
      resources: { ...dm.resources, messages: [questionMessage] },
    }

    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, snapshot))
      await waitFor(() => expect(harness.latest.todos).toHaveLength(1))
      expect(harness.latest.todos[0]).toMatchObject({ id: "question:dm-q1", messageId: "dm-q1", channelId: "dm", serverId: null })
      expect(harness.latest.todos[0]?.m.type).toBe("question")
      expect(harness.latest.todos[0]?.m.decisionCard?.summary).toBe("Confirm rollout")

      // Reading the DM or running Mark all read clears Unreads, NOT pending Todo questions.
      act(() => { clearAttentionScopeOptimistically(harness.registry, "dm", 9) })
      await waitFor(() => expect(harness.latest.dms).toEqual([]))
      expect(harness.latest.todos).toHaveLength(1)
      expect(harness.latest.exactAttentionCount).toBe(1)

      // Once canonical message embeds include viewer in respondedUserIds, Todo clears immediately.
      const existing = harness.registry.collections.messages.get("dm-q1")!
      await act(async () => {
        await writeCommunityCollectionRows(
          harness.registry,
          "messages",
          [{ ...existing, embeds: appendDecisionCardResponder(existing.embeds, "viewer") }],
          (row) => row.id,
        )
      })
      await waitFor(() => expect(harness.latest.todos).toEqual([]))
      expect(harness.latest.hasTodo).toBe(false)
    })
  })

  it("projects server-channel Todo items with server name and skips question items without a decisionCard", async () => {
    const embed = makeDecisionEmbed("Approve migration", "Apply migration?")
    const base = truncatedAttentionWithBoundedItemSnapshot()
    const validQuestion = messageResourceFixture({
      id: "srv-q1", channelId: "channel", seq: 11, authorId: "peer", authorName: "Peer",
      type: "question", content: "Approve migration", createdAt: "2026-09-27T00:05:00.000Z", embeds: [embed],
    })
    const cardlessQuestion = messageResourceFixture({
      id: "srv-q-empty", channelId: "channel", seq: 12, authorId: "peer", authorName: "Peer",
      type: "question", content: "Missing card payload", createdAt: "2026-09-27T00:06:00.000Z", embeds: [],
    })
    const snapshot = {
      ...base,
      scopes: [],
      items: [
        makeQuestionItem("srv-q1", "channel", "2026-09-27T00:05:00.000Z"),
        makeQuestionItem("srv-q-empty", "channel", "2026-09-27T00:06:00.000Z"),
      ],
      included: {
        ...base.included,
        messages: [
          {
            id: "srv-q1",
            channelId: "channel",
            type: "question" as const,
            authorId: "peer",
            authorName: "Peer",
            seq: 11,
            createdAt: "2026-09-27T00:05:00.000Z",
            content: "Approve migration",
          },
          {
            id: "srv-q-empty",
            channelId: "channel",
            type: "question" as const,
            authorId: "peer",
            authorName: "Peer",
            seq: 12,
            createdAt: "2026-09-27T00:06:00.000Z",
            content: "Missing card payload",
          },
        ],
      },
      resources: {
        ...base.resources,
        profiles: [
          ...base.resources.profiles.filter((profile) => profile.id !== "peer"),
          profileResourceFixture({ id: "peer", name: "Peer", discriminator: "0002", avatar: "P" }),
        ],
        messages: [validQuestion, cardlessQuestion],
      },
    }

    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, snapshot))
      await waitFor(() => expect(harness.latest.todos).toHaveLength(1))
      expect(harness.latest.todos[0]).toMatchObject({
        id: "question:srv-q1", messageId: "srv-q1", channelId: "channel", serverId: "server", server: "Server",
      })
      expect(harness.latest.hasTodo).toBe(true)
    })
  })

  it("keeps passiveUnread-only scopes out of Inbox Unreads, Mentions, and UserBar badge count, and clears them optimistically on read", async () => {
    const base = dmSnapshot()
    const passiveSnapshot = {
      ...base,
      scopes: [{
        scopeId: "dm", channelId: "dm", serverId: null, parentChannelId: null,
        ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 9, lastAttentionSeq: null, attentionCount: 0,
      }],
      items: [],
    }
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, passiveSnapshot))
      await waitFor(() => expect(harness.registry.collections.attentionScopes.get("dm")?.passiveUnread).toBe(true))
      expect(harness.latest.servers).toEqual([])
      expect(harness.latest.dms).toEqual([])
      expect(harness.latest.mentions).toEqual([])
      expect(harness.latest.todos).toEqual([])
      expect(harness.latest.hasUnread).toBe(false)
      expect(harness.latest.exactAttentionCount).toBe(0)

      act(() => { clearAttentionScopeOptimistically(harness.registry, "dm", 9) })
      await waitFor(() => expect(harness.registry.collections.attentionScopes.get("dm")).toBeUndefined())
    })
  })

  it("marks ordinaryUnread: false attention scopes as mentionsOnly with exact attentionCount while keeping ordinaryUnread: true scopes unfiltered", async () => {
    const at = "2026-10-08T00:00:00.000Z"
    const mMention1 = { id: "m-10", channelId: "ch-mentions", type: "chat" as const, authorId: "peer", authorName: "Peer", seq: 10, createdAt: at, content: "ping 1" }
    const mMention2 = { id: "m-12", channelId: "ch-mentions", type: "chat" as const, authorId: "peer", authorName: "Peer", seq: 12, createdAt: "2026-10-08T00:01:00.000Z", content: "ping 2" }
    const snapshot = attentionSnapshotScenarioFixture({
      scopes: [
        makeScope("ch-mentions", {
          serverId: "srv-1",
          ordinaryUnread: false,
          passiveUnread: true,
          lastUnreadSeq: 25,
          lastAttentionSeq: 12,
          attentionCount: 2,
        }),
        makeScope("ch-all", {
          serverId: "srv-1",
          ordinaryUnread: true,
          passiveUnread: true,
          lastUnreadSeq: 8,
          unreadCount: 5,
        }),
      ],
      items: [
        { id: "mention:men-12", kind: "mention" as const, sourceId: "men-12", scopeId: "ch-mentions", messageId: "m-12", actorUserId: "peer", createdAt: mMention2.createdAt },
        { id: "mention:men-10", kind: "mention" as const, sourceId: "men-10", scopeId: "ch-mentions", messageId: "m-10", actorUserId: "peer", createdAt: mMention1.createdAt },
      ],
      limit: 100,
      truncated: false,
      included: {
        servers: [{ id: "srv-1", name: "Workspace", discriminator: "0001" }],
        channels: [
          makeIncludedChannel("ch-mentions", "alerts", { serverId: "srv-1", creatorId: "peer", lastMessageAt: mMention2.createdAt }),
          makeIncludedChannel("ch-all", "general", { serverId: "srv-1", creatorId: "peer", lastMessageAt: at }),
        ],
        dms: [],
        profiles: [{ userId: "peer", name: "Peer", discriminator: "0002", avatar: "", avatarVersion: 0 }],
        messages: [mMention1, mMention2],
      },
    })
    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, snapshot))
      await waitFor(() => expect(harness.latest.servers[0]?.channels).toHaveLength(2))
      const mentionsChannel = harness.latest.servers[0]!.channels.find((ch) => ch.channelId === "ch-mentions")
      const allChannel = harness.latest.servers[0]!.channels.find((ch) => ch.channelId === "ch-all")
      expect(mentionsChannel).toMatchObject({
        channelId: "ch-mentions",
        mentionsOnly: true,
        unreadCount: 2,
        mentionCount: 2,
        lastUnreadSeq: 25,
      })
      expect(allChannel).toMatchObject({
        channelId: "ch-all",
        unreadCount: 5,
        mentionCount: 0,
        lastUnreadSeq: 8,
      })
      expect(allChannel?.mentionsOnly).toBeUndefined()
    })
  })

  it("skips marked list recomputation on unrelated websocket seen-message events when disabled", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const registry = createCommunityDbRegistry(client, "viewer")
    await registry.preload()
    const markedItems = Array.from({ length: 200 }, (_, i) => ({ channelId: "ch-1", serverId: "s-1", m: { id: `m-${i}` } }))
    client.setQueryData(communityKeys.inboxMarked(), { marked: markedItems })
    const view = renderHook(() => useInboxMarked(false), { wrapper: makeDbWrapper(client, registry) })
    let markedFilterCalls = 0
    const origFilter = Array.prototype.filter
    const filterSpy = vi.spyOn(Array.prototype, "filter").mockImplementation(function (
      this: unknown[],
      predicate: (value: unknown, index: number, array: unknown[]) => unknown,
      thisArg?: unknown,
    ) {
      if (this === markedItems || this.length === markedItems.length) markedFilterCalls += 1
      return origFilter.call(this, predicate, thisArg)
    })
    try {
      await act(async () => { registry.runtime.ws.actions.markSeenMessage("unrelated-seen-message") })
      expect(markedFilterCalls).toBe(0)
    } finally {
      filterSpy.mockRestore()
      view.unmount()
      await registry.cleanup()
      client.clear()
    }
  })

  it("opens Inbox display-ready at 0ms from restored readStateClock (not empty offline collections) and ignores AbortError", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const registry = createCommunityDbRegistry(client, "viewer")
    await registry.preload()
    const view = renderHook(() => useInboxAttention(), { wrapper: makeDbWrapper(client, registry) })
    try {
      // Cold empty account without restored readStateClock stays in initial loading
      expect(view.result.current.isLoading).toBe(true)
      expect(view.result.current.isInitialError).toBe(false)

      // Empty [] offline persistence without a real readStateClock row must NOT falsely show "All caught up"
      act(() => {
        registry.captureRestoredCollections({
          attentionScopes: { rows: [], updatedAt: Date.now() },
          readStateClock: { rows: [], updatedAt: Date.now() },
        })
      })
      expect(view.result.current.isLoading).toBe(true)

      // Restoring a real readStateClock row (even revision: 0 for an empty account) makes Inbox display-ready at 0ms
      act(() => { ingestReadStateSnapshot(registry, { revision: 0, readStates: [] }) })
      expect(view.result.current.isLoading).toBe(false)
      expect(view.result.current.isInitialError).toBe(false)

      // AbortError on the attention query must never surface as isInitialError
      const abortErr = new DOMException("aborted", "AbortError")
      act(() => {
        client.getQueryCache().build(client, { queryKey: communityKeys.accountAttention() }).setState({
          status: "error", error: abortErr, fetchStatus: "idle",
        })
      })
      expect(view.result.current.isInitialError).toBe(false)
    } finally {
      view.unmount()
      await registry.cleanup()
      client.clear()
    }
  })

  it("ignores work_thread scopes in useInboxAttention while preserving distinct-channel exactAttentionCount deduplication", async () => {
    const embed = makeDecisionEmbed("Confirm action", "Continue?")
    const dmWithMention = dmSnapshot({ mention: true })
    const serverBase = truncatedAttentionWithBoundedItemSnapshot()
    const todoMsg = messageResourceFixture({
      id: "todo-srv-1", channelId: "channel", seq: 12, authorId: "peer", authorName: "Peer",
      type: "question", content: "Confirm action", createdAt: "2026-09-28T00:05:00.000Z", embeds: [embed],
    })
    const snapshot: AccountAttentionSnapshot = {
      scopes: [
        ...dmWithMention.scopes,
        ...serverBase.scopes,
        {
          scopeId: "wt-ignored",
          channelId: "wt-ignored",
          kind: "work_thread",
          serverId: null,
          parentChannelId: null,
          ordinaryUnread: true,
          needsInput: true,
          lastUnreadSeq: 4,
          unreadCount: 2,
          lastAttentionSeq: null,
          attentionCount: 0,
        } as unknown as AccountAttentionSnapshot["scopes"][number],
      ],
      items: [
        ...dmWithMention.items,
        makeQuestionItem("todo-srv-1", "channel", "2026-09-28T00:05:00.000Z"),
        ...friendRequestSnapshot().items,
      ],
      limit: 100,
      truncated: false,
      included: {
        servers: serverBase.included.servers,
        channels: serverBase.included.channels,
        dms: dmWithMention.included.dms,
        profiles: [...dmWithMention.included.profiles, ...friendRequestSnapshot().included.profiles],
        messages: [...dmWithMention.included.messages],
      },
      resources: {
        viewerId: "viewer",
        servers: serverBase.resources.servers,
        serverMemberships: serverBase.resources.serverMemberships,
        channels: [...dmWithMention.resources.channels, ...serverBase.resources.channels],
        memberships: [...dmWithMention.resources.memberships, ...serverBase.resources.memberships],
        profiles: [
          ...dmWithMention.resources.profiles,
          ...friendRequestSnapshot().resources.profiles.filter((p) => p.id !== "viewer"),
        ],
        messages: [...dmWithMention.resources.messages, todoMsg],
      },
    }

    await withHarness(async (harness) => {
      act(() => ingestAttentionSnapshot(harness.registry, snapshot))
      // Distinct conversations: "dm" (unread + mention deduped to 1), "channel" (server unread + todo deduped to 1) = 2 + 1 friend request = 3.
      await waitFor(() => expect(harness.latest.exactAttentionCount).toBe(3))
      expect(harness.latest.dms).toHaveLength(1)
      expect(harness.latest.mentions).toHaveLength(1)
      expect(harness.latest.servers).toHaveLength(1)
      expect(harness.latest.todos).toHaveLength(1)
      expect(harness.latest.friendRequests).toHaveLength(1)
    })
  })

  it("R2-P1-13: useInboxMarked filters out soft-deleted messages while staying display-ready", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(queryClient, "viewer")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    try {
      await writeCommunityCollectionRows(
        registry,
        "messages",
        [
          {
            id: "m_live",
            channelId: "ch_1",
            seq: 1,
            authorId: "u_1",
            createdAt: "2026-12-28T00:00:00.000Z",
            deletedAt: null,
            type: "chat",
            content: "Keep me",
            replyToId: null,
            clientNonce: null,
            attachments: [],
          },
          {
            id: "m_deleted",
            channelId: "ch_1",
            seq: 2,
            authorId: "u_1",
            createdAt: "2026-12-28T00:00:01.000Z",
            deletedAt: "2026-12-28T00:01:00.000Z",
            type: "chat",
            content: "",
            replyToId: null,
            clientNonce: null,
            attachments: [],
          },
        ],
        (row) => row.id,
      )
      queryClient.setQueryData(communityKeys.inboxMarked(), {
        marked: [
          {
            id: "mark_live",
            serverId: "srv_1",
            channelId: "ch_1",
            server: "Studio",
            channel: "general",
            markedAt: "2026-12-28T00:00:05.000Z",
            m: { id: "m_live" },
          },
          {
            id: "mark_del",
            serverId: "srv_1",
            channelId: "ch_1",
            server: "Studio",
            channel: "general",
            markedAt: "2026-12-28T00:00:06.000Z",
            m: { id: "m_deleted" },
          },
        ],
      })
      const wrapper = makeDbWrapper(queryClient, registry)
      const hook = renderHook(() => useInboxMarked(true), { wrapper })
      try {
        expect(hook.result.current.marked.map((row) => row.m.id)).toEqual(["m_live"])
        expect(hook.result.current.isDisplayReady).toBe(true)
        expect(hook.result.current.canonicalPending).toBe(false)
      } finally {
        hook.unmount()
      }
    } finally {
      unregister()
      queryClient.clear()
    }
  })
})
