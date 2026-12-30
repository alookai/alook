import { seedCanonicalFocusedChannel } from "../../../test/community-ws/test-harness"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import {
  attentionSnapshotScenarioFixture,
  currentCommunityEventFixture,
  forumFeedScenarioFixture,
  channelResourceFixture,
  categoryResourceFixture,
  messageResourceFixture,
} from "@/test/community-resource-fixtures"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { act } from "@/test/react-dom-harness"
import { readCurrentCommunityChannelMeta } from "@/stores/community/runtime"
import { getCapturedRuntime, seedCanonicalStream, seedCanonicalMessages, canonicalMessage, seedCanonicalServer, canonicalRegistry, mountCanonicalHook } from "../../../test/community-ws/test-harness"
import { useServerRailProjection, useServerTreeProjection } from "@/lib/community-db/projections"
import { mapForumFeedPages } from "@/hooks/community/use-forum-feed"
import { normalizeThreadResources, forumFeedWindow } from "@/lib/community/channels/forum-feed-window"
import { publishCommunityChannelMetadata, publishCommunityForumFeed, captureCommunityLiveSnapshotToken, setCanonicalCommunityChannelMembership } from "@/lib/community-db/sync"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryObserver } from "@tanstack/react-query"
import type {
  CommunityCategoryCreate,
  CommunityChannelCreate,
  CommunityChannelDelete,
  CommunityChildChannelCreate,
  CommunityChildChannelUpdate,
  CommunityServerDelete,
  CommunityServerUpdate,
} from "@alook/shared"
import { getMessageStreamState } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import {
  capturedOnMessage,
  capturedQueryClient,
  canonicalForumSidebar,
  cleanupCommunityWsHarness,
  forumSidebarFixture,
  getCommunityApiFetchMock,
  hasCanonicalChannelAccess,
  hasCanonicalChannelNotify,
  messageCreate,
  mountHook,
  resetCommunityWsHarness,
  resetHookMemoization,
  seedCanonicalForumSidebar,
} from "../../../test/community-ws/test-harness"
import { getCanonicalCommunityChannels } from "@/lib/community-db/sync"

function forumFeedTransportFixture(rows: Array<{ id: string; opener: string; tags: string[] }>) {
  return {
    pages: [forumFeedScenarioFixture("forum_1", {
      serverId: "s1",
      parentType: "forum",
      threads: rows.map((row) => ({
        id: row.id,
        name: row.id,
        creatorId: `author_${row.id}`,
        messageCount: 1,
        parentMessageId: row.opener,
        lastMessageAt: "2026-09-05T00:00:00.000Z",
        createdAt: "2026-09-05T00:00:00.000Z",
        activityAt: "2026-09-05T00:00:00.000Z",
      })),
      included: {
        parentMessages: rows.map((row, index) => ({
          id: row.opener,
          channelId: "forum_1",
          seq: index + 1,
          content: row.id,
          authorId: `author_${row.id}`,
          authorName: row.id,
          authorImage: null,
          authorAvatarVersion: 0,
        })),
        firstMessages: rows.map((row) => ({
          channelId: row.id,
          content: `body ${row.id}`,
        })),
        tags: rows.flatMap((row) => row.tags.map((tag) => ({
          messageId: row.opener,
          tag,
        }))),
        participants: rows.map((row) => ({
          channelId: row.id,
          userId: `author_${row.id}`,
          userName: row.id,
          userImage: null,
          userAvatarVersion: 0,
        })),
      },
      hasMore: false,
    })],
    pageParams: [null],
  }
}

function forumFeedFixture(rows: Parameters<typeof forumFeedTransportFixture>[0]) {
  const transport = forumFeedTransportFixture(rows)
  return { ...transport, pages: transport.pages.map(page => forumFeedWindow(normalizeThreadResources("forum_1", page))) }
}

async function seedKnownThread(serverId: string, parentId: string, parentType: "text" | "forum", childId: string, openerId: string) {
  seedCanonicalServer({ id: serverId, channels: [{ id: parentId, type: parentType, name: "Parent" }] })
  await publishCommunityChannelMetadata(capturedQueryClient, { metadata: channelResourceFixture({ id: childId, serverId, type: "thread", parentChannelId: parentId, parentMessageId: openerId }),
    proof: { token: captureCommunityLiveSnapshotToken(capturedQueryClient, childId) } })
}

function forumFeedIds(filter: string | null) {
  const pages = capturedQueryClient.getQueryData<ReturnType<typeof forumFeedFixture>>(
    communityKeys.forumFeed("forum_1", filter),
  )?.pages ?? []
  const messages = new Map([...canonicalRegistry!.collections.messages.values()].map((message) => [message.id, message]))
  const channels = new Map([...canonicalRegistry!.collections.channels.values()].map((channel) => [channel.id, channel]))
  return mapForumFeedPages(
    pages,
    messages as unknown as Parameters<typeof mapForumFeedPages>[1],
    channels,
    new Map(),
    filter,
  ).map((thread) => thread.id)
}

async function seedForumFeed(rows: Parameters<typeof forumFeedFixture>[0]) {
  seedCanonicalServer({ id: "s1", categories: [{ id: "cat1", name: "Forum", channels: [{ id: "forum_1", name: "Forum", type: "forum", active: false, unread: false }] }] })
  const page = forumFeedTransportFixture(rows).pages[0]!
  await act(async () => { await publishCommunityForumFeed(capturedQueryClient, "forum_1", normalizeThreadResources("forum_1", page), { token: captureCommunityLiveSnapshotToken(capturedQueryClient), signal: undefined }) })
}

function emitEvent<T extends Parameters<typeof currentCommunityEventFixture>[0]>(event: T) {
  capturedOnMessage!(currentCommunityEventFixture(event))
}

async function emitEventInAct<T extends Parameters<typeof currentCommunityEventFixture>[0]>(event: T) {
  await act(async () => {
    emitEvent(event)
  })
}

function makeChildUpdateEvent(
  channelId: string,
  changes: CommunityChildChannelUpdate["changes"],
  parentChannelId = "forum_1",
): CommunityChildChannelUpdate {
  return { type: "community:channel.child_update", parentChannelId, channelId, changes }
}

function makeEmptyAttentionFixture() {
  return attentionSnapshotScenarioFixture({
    scopes: [],
    items: [],
    limit: 100,
    truncated: false,
    included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
  }, "u_me")
}

beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

describe("useCommunityWs — server.update patches server + list caches", () => {
  it("applies name and description changes to server(id) and servers()", async () => {
    await mountHook()
    seedCanonicalServer({ id: "srv_1", name: "old", description: "old description", ownerId: "u_1" })
    const view = await mountCanonicalHook(() => ({ rail: useServerRailProjection(), detail: useServerTreeProjection("srv_1") }))
    const event: CommunityServerUpdate = {
      type: "community:server.update",
      serverId: "srv_1",
      changes: { name: "new", description: "new description" },
    }
    capturedOnMessage!(currentCommunityEventFixture(event))
    expect(view.result.current.detail).toMatchObject({
      name: "new",
      description: "new description",
    })
    expect(
      view.result.current.rail?.servers[0],
    ).toMatchObject({ name: "new", description: "new description", initial: "N" })
  })
})
describe("useCommunityWs — child channel events", () => {
  it("rejects child_create without a parentMessageId before invalidations", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const event = {
      type: "community:channel.child_create" as const,
      parentChannelId: "ch_1",
      channel: {
        id: "ch_thread",
        name: "t",
        type: "thread" as const,
        createdAt: "2026-07-03T00:00:00.000Z",
      },
    }
    await act(async () => { capturedOnMessage!({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }) })
    const keys = spy.mock.calls.map((c) => c[0]?.queryKey as unknown[])
    expect(keys.some((k) => k?.includes("threads"))).toBe(false)
    expect(keys.some((k) => k?.includes("forum-threads"))).toBe(false)
    expect(keys).not.toContainEqual(communityKeys.channelMessages("ch_1"))
  })

})

describe("useCommunityWs — channel.* invalidates server(id)", () => {
  it("channel.create invalidates server(serverId)", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const event: CommunityChannelCreate = {
      type: "community:channel.create",
      serverId: "srv_1",
      channel: {
        ...channelResourceFixture({
          serverId: "srv_1",
          id: "ch_new",
          name: "n",
          type: "text",
          position: 0,
          createdAt: "2026-07-03T00:00:00.000Z",
        }),
        type: "text" as const,
      },
    }
    capturedOnMessage!(currentCommunityEventFixture(event))
    expect(
      spy.mock.calls.some((c) => {
        const key = c[0]?.queryKey as unknown[] | undefined
        return Array.isArray(key) && key.includes("srv_1")
      }),
    ).toBe(true)
  })
})

describe("useCommunityWs — category.* invalidates tree projections", () => {
  it("category.create invalidates the channel directory and matching server", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:category.create", serverId: "srv_1",
      category: categoryResourceFixture({ id: "cat_new", name: "Category", position: 0, private: false, serverId: "srv_1" }),
    } satisfies CommunityCategoryCreate))

    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.channelRefDirectory(),
      exact: true,
    })
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.server("srv_1"),
      exact: true,
    })
  })

})

describe("useCommunityWs — invite.create", () => {
  it("invalidates only the matching server invite query", async () => {
    await mountHook()
    const matchingKey = communityKeys.invites("srv_1")
    const otherKey = communityKeys.invites("srv_2")
    await act(() => { capturedQueryClient.setQueryData(matchingKey, { invites: [] }) })
    await act(() => { capturedQueryClient.setQueryData(otherKey, { invites: [] }) })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:invite.create",
      serverId: "srv_1",
      invite: {
        id: "invite_1",
        token: "token_1",
        createdAt: "2026-08-08T00:00:00.000Z",
      },
    }))

    expect(capturedQueryClient.getQueryState(matchingKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(otherKey)?.isInvalidated).toBe(false)
  })
})

describe("useCommunityWs — channel.delete evicts channel-scoped caches", () => {
  it("clears ephemeral channel state after scope eviction", async () => {
    await mountHook()
    await act(() => { getCapturedRuntime().ui.setState((state) => ({ ...state, ...{
      typingByScope: new Map([["ch:ch_old", new Map([["u_typing", "Typer"]])]]),
    } })) })
    emitEvent({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "ch_old",
    } satisfies CommunityChannelDelete)

    expect(getCapturedRuntime().ui.get().typingByScope.has("ch:ch_old")).toBe(false)
  })

  it("fences a deleted channel's cached raw Inbox row", async () => {
    await mountHook({ viewerUserId: "u_me" })

    seedCommunityAttentionScope(capturedQueryClient, { channelId: "ch_dead", serverId: "srv_1", seq: 1 })

    emitEvent({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "ch_dead",
    } satisfies CommunityChannelDelete)

    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("ch_dead")?.ordinaryUnread)).toBe(false)
  })

  it("removes channelMessages, pins, and threads for the deleted channel", async () => {
    await mountHook()
    // Seed every canonical cache for the target channel so we can observe eviction.
    await act(async () => { capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_dead"), {
      pages: [{ messages: [{ id: "m_1" }], hasMore: false }],
      pageParams: [null],
    }) })
    await act(async () => { capturedQueryClient.setQueryData(communityKeys.pins("ch_dead"), { pins: [{ id: "p" }] }) })
    await act(async () => { capturedQueryClient.setQueryData(communityKeys.threads("ch_dead"), { threads: [{ id: "t" }] }) })
    await act(async () => { await seedCanonicalForumSidebar("srv_1", ["ch_dead"]) })

    await emitEventInAct({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "ch_dead",
    } satisfies CommunityChannelDelete)

    expect(capturedQueryClient.getQueryData(communityKeys.channelMessages("ch_dead"))).toBeUndefined()
    expect(capturedQueryClient.getQueryData(communityKeys.pins("ch_dead"))).toBeUndefined()
    expect(capturedQueryClient.getQueryData(communityKeys.threads("ch_dead"))).toBeUndefined()
    expect(canonicalForumSidebar("srv_1").threads).toEqual([])
  })

  it("evicts the deleted row while an active server-tree refetch is pending", async () => {
    await mountHook()
    const serverKey = communityKeys.server("srv_1")
    const deletedChannel = {
      id: "ch_dead",
      name: "Deleted",
      type: "text" as const,
      position: 0,
      createdAt: "2026-07-03T00:00:00.000Z",
    }
    const freshServer = {
      id: "srv_1",
      name: "Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "u_owner",
      categories: [{ id: "cat_1", name: "Category", private: false, channels: [] }],
    }
    seedCanonicalServer({ ...freshServer, categories: [{ ...freshServer.categories[0], channels: [{ ...deletedChannel, active: false, unread: false }] }] })
    await act(() => { capturedQueryClient.setQueryData(serverKey, {
      ...freshServer,
      categories: [{
        ...freshServer.categories[0],
        channels: [deletedChannel],
      }],
    }) })
    let resolveServer!: (server: typeof freshServer) => void
    const fetchServer = vi.fn(() => new Promise<typeof freshServer>((resolve) => {
      resolveServer = resolve
    }))
    const observer = new QueryObserver(capturedQueryClient, {
      queryKey: serverKey,
      queryFn: fetchServer,
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => {})

    try {
      emitEvent({
        type: "community:channel.delete",
        serverId: "srv_1",
        channelId: "ch_dead",
      } satisfies CommunityChannelDelete)

      expect(fetchServer).toHaveBeenCalledTimes(1)
      expect(canonicalRegistry!.collections.channels.has("ch_dead")).toBe(false)
      resolveServer(freshServer)
      await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false))
    } finally {
      unsubscribe()
    }
  })

  it("projects a canonical forum-post delete as one unit and ejects the active child", async () => {
    await mountHook()
    const replacePath = vi.fn()
    await act(async () => {
      getCapturedRuntime().ui.actions.registerUiHandlers({ replacePath })
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_1")
      getCapturedRuntime().ui.actions.setCurrentChannelId("post_1")
      await seedCanonicalFocusedChannel({
        name: "Post",
        parentChannelId: "forum_1",
        parentMessageId: "opener-post_1",
      })
    })
    const feed = {
      pages: [{
        messages: [
          { id: "opener-post_1", thread: { id: "post_1" } },
          { id: "opener-post_keep", thread: { id: "post_keep" } },
        ],
        hasMore: false,
      }],
      pageParams: [null],
    }
    const forumFeed = {
      pages: [{ serverId: "srv_1", parentType: "forum", hasMore: false,
        threads: [{ id: "post_1", openerMessageId: "opener-post_1", participantIds: [] }, { id: "post_keep", openerMessageId: "opener-post_keep", participantIds: [] }],
      }], pageParams: [null],
    }
    await act(async () => {
      capturedQueryClient.setQueryData(communityKeys.channelMessages("forum_1"), feed)
      capturedQueryClient.setQueryData(communityKeys.forumFeed("forum_1", "bug"), forumFeed)
      capturedQueryClient.setQueryData(communityKeys.forumTags("forum_1"), { tags: ["bug"] })
      await seedCanonicalForumSidebar("srv_1", ["post_1", "post_keep"])
      seedCanonicalStream({
        kind: "channel",
        id: "forum_1",
        serverId: "srv_1",
      }, {
        type: "wsMessage",
        message: messageResourceFixture({
          id: "opener-post_1",
          channelId: "forum_1",
          seq: 1,
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          content: "Post",
          createdAt: "2026-08-23T00:00:00.000Z",
          thread: { id: "post_1", name: "Post", messageCount: 1 },
        }),
      })
    })

    await emitEventInAct({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "post_1",
      parentChannelId: "forum_1",
      parentMessageId: "opener-post_1",
    } satisfies CommunityChannelDelete)

    expect(capturedQueryClient.getQueryData<typeof feed>(communityKeys.channelMessages("forum_1"))
      ?.pages[0].messages.map((message) => message.id)).toEqual(["opener-post_keep"])
    expect(capturedQueryClient.getQueryData<typeof forumFeed>(communityKeys.forumFeed("forum_1", "bug"))
      ?.pages[0].threads.map((thread) => thread.id)).toEqual(["post_keep"])
    expect(canonicalForumSidebar("srv_1").threads.map((thread) => thread.id))
      .toEqual(["post_keep"])
    expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "forum_1", serverId: "srv_1" }).liveIds.includes("opener-post_1")).toBe(false)
    expect(readCurrentCommunityChannelMeta(capturedQueryClient)).toMatchObject({ id: "forum_1", type: "forum" })
    expect(replacePath).toHaveBeenCalledWith("/c/channels/srv_1/forum_1")
    expect(capturedQueryClient.getQueryState(communityKeys.forumTags("forum_1"))?.isInvalidated)
      .toBe(true)
  })

  it("drops a deleted text-channel side thread from sidebar, clears parent message thread badge, and navigates active viewer to parent channel", async () => {
    await mountHook()
    const replacePath = vi.fn()
    await act(async () => {
      getCapturedRuntime().ui.actions.registerUiHandlers({ replacePath })
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_1")
      getCapturedRuntime().ui.actions.setCurrentChannelId("th_side")
    })
    seedCanonicalServer({
      id: "srv_1",
      categories: [{ id: "cat_1", name: "General", channels: [{ id: "text_1", name: "general", type: "text", active: false, unread: false }] }],
    })
    await act(async () => { await seedCanonicalForumSidebar("srv_1", ["th_side", "th_keep"]) })
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    registry.collections.messages.utils.writeInsert({
      id: "m_root",
      channelId: "text_1",
      seq: 1,
      authorId: "u1",
      authorName: "Alice",
      type: "chat",
      content: "Root message",
      createdAt: "2026-08-24T01:00:00.000Z",
      replyToId: null,
      clientNonce: null,
      attachments: [],
      thread: { id: "th_side", name: "Side thread", messageCount: 2 },
    } as never)

    await emitEventInAct({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "th_side",
      parentChannelId: "text_1",
    } satisfies CommunityChannelDelete)

    expect(canonicalForumSidebar("srv_1").threads.map((thread) => thread.id)).toEqual(["th_keep"])
    expect(registry.collections.channels.has("th_side")).toBe(false)
    expect(registry.collections.messages.get("m_root")?.thread).toBeUndefined()
    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("text_1")
    expect(replacePath).toHaveBeenCalledWith("/c/channels/srv_1/text_1")
  })

  it("navigates active group-DM side-thread viewer back to parent group DM on community:channel.delete", async () => {
    await mountHook()
    const replacePath = vi.fn()
    await act(async () => {
      getCapturedRuntime().ui.actions.registerUiHandlers({ replacePath })
      getCapturedRuntime().ui.actions.setCurrentChannelId("th_gdm")
    })

    await emitEventInAct({
      type: "community:channel.delete",
      serverId: null,
      channelId: "th_gdm",
      parentChannelId: "gdm_1",
    } satisfies CommunityChannelDelete)

    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("gdm_1")
    expect(replacePath).toHaveBeenCalledWith("/c/me/gdm_1")
  })
})

describe("useCommunityWs — child_create patches parent thread badge with count 0", () => {
  it("message.create then child_create patches the opener into a forum card", async () => {
    await mountHook()
    seedCanonicalServer({ id: "s1", categories: [{ id: "cat1", name: "General", channels: [{ id: "ch_parent", name: "Parent", type: "text", active: false, unread: false }] }] })
    await act(() => { getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_parent" }) })
    resetHookMemoization()
    await mountHook()
    await act(() => { capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_parent"), {
      pages: [{ messages: [], hasMore: false }],
      pageParams: [null],
    }) })
    emitEvent(messageCreate("ch_parent", "m_parent"))

    emitEvent({
      type: "community:channel.child_create",
      parentChannelId: "ch_parent",
      parentMessageId: "m_parent",
      channel: {
        ...channelResourceFixture({
          serverId: canonicalRegistry?.collections.channels.get("ch_parent")?.serverId ?? "s1",
          parentChannelId: "ch_parent",
          parentMessageId: "m_parent",
          id: "ch_thread",
          name: "New thread",
          type: "thread",
          createdAt: "2026-07-03T00:00:00.000Z",
        }),
        type: "thread" as const,
      },
    } satisfies CommunityChildChannelCreate)

    const cache = capturedQueryClient.getQueryData<{
      pages: { messages: { id: string; thread?: { id: string; name: string; messageCount: number } }[] }[]
    }>(communityKeys.channelMessages("ch_parent"))
    expect(cache?.pages[0].messages).toEqual([])
    const overlay = getMessageStreamState(capturedQueryClient, { kind: "channel", id: "ch_parent", serverId: "s1" })
    expect(overlay.liveIds).toContain("m_parent")
    expect(canonicalMessage("m_parent")?.thread).toMatchObject({
      id: "ch_thread",
      name: "New thread",
      messageCount: 0,
    })
  })

  it("child_create then message.create invalidates and preserves the enriched forum card", async () => {
    await mountHook()
    await act(() => { getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_parent" }) })
    resetHookMemoization()
    await mountHook()
    const parentMessagesKey = communityKeys.channelMessages("ch_parent")
    await act(() => { capturedQueryClient.setQueryData(parentMessagesKey, {
      pages: [{ messages: [], hasMore: false }],
      pageParams: [null],
    }) })
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    emitEvent({
      type: "community:channel.child_create",
      parentChannelId: "ch_parent",
      parentMessageId: "m_parent",
      channel: {
        ...channelResourceFixture({
          serverId: canonicalRegistry?.collections.channels.get("ch_parent")?.serverId ?? "s1",
          parentChannelId: "ch_parent",
          parentMessageId: "m_parent",
          id: "ch_thread",
          name: "New thread",
          type: "thread",
          createdAt: "2026-07-03T00:00:00.000Z",
        }),
        type: "thread" as const,
      },
    } satisfies CommunityChildChannelCreate)
    expect(invalidateSpy).toHaveBeenCalledWith(
      { queryKey: parentMessagesKey },
      { cancelRefetch: false },
    )

    await act(() => { capturedQueryClient.setQueryData(parentMessagesKey, {
      pages: [{
        messages: [{
          id: "m_parent",
          content: "hello",
          thread: { id: "ch_thread", name: "New thread", messageCount: 0 },
        }],
        hasMore: false,
      }],
      pageParams: [null],
    }) })
    emitEvent(messageCreate("ch_parent", "m_parent"))

    const cache = capturedQueryClient.getQueryData<{
      pages: { messages: { id: string; thread?: { id: string } }[] }[]
    }>(parentMessagesKey)
    expect(cache?.pages[0].messages).toHaveLength(1)
    expect(cache?.pages[0].messages[0].thread?.id).toBe("ch_thread")
  })

  it("child_update still applies the reported messageCount unchanged", async () => {
    await mountHook()
    await seedKnownThread("s1", "ch_parent", "text", "ch_thread", "m_parent")
    seedCanonicalMessages("ch_parent", [
      messageResourceFixture({
        id: "m_parent",
        channelId: "ch_parent",
        content: "hello",
        thread: { id: "ch_thread", name: "old", messageCount: 0 },
      }),
    ])
    await act(() => { capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_parent"), {
      pages: [{
        messages: [{ id: "m_parent", content: "hello", thread: { id: "ch_thread", name: "old", messageCount: 0 } }],
        hasMore: false,
      }],
      pageParams: [null],
    }) })

    emitEvent(makeChildUpdateEvent("ch_thread", { messageCount: 5 }, "ch_parent"))

    const cache = capturedQueryClient.getQueryData<{
      pages: { messages: { thread?: { messageCount: number } }[] }[]
    }>(communityKeys.channelMessages("ch_parent"))
    expect(cache?.pages[0].messages[0].thread?.messageCount).toBe(0)
    expect(canonicalMessage("m_parent")?.thread?.messageCount).toBe(5)
  })

  it("child_update tag changes invalidate every forum feed and the vocabulary", async () => {
    await mountHook()
    const allFeed = communityKeys.forumFeed("forum_1", null)
    const archivedFeed = communityKeys.forumFeed("forum_1", "archived")
    const tags = communityKeys.forumTags("forum_1")
    const messages = communityKeys.channelMessages("forum_1")
    for (const key of [allFeed, archivedFeed, tags, messages]) {
      await act(() => { capturedQueryClient.setQueryData(key, { value: "stale" }) })
    }

    emitEvent(makeChildUpdateEvent("post_1", { tags: ["archived"] }))

    await vi.waitFor(() => {
      for (const key of [allFeed, archivedFeed, tags, messages]) {
        expect(capturedQueryClient.getQueryState(key)?.isInvalidated).toBe(true)
      }
    })
  })

  it.each([
    ["Archive", [], ["archived"]],
    ["Unarchive", ["archived"], []],
  ] as const)("replaces a pending first vocabulary read after remote %s", async (_action, staleTags, tags) => {
    await mountHook()
    const key = communityKeys.forumTags("forum_1")
    let release!: (value: { tags: string[] }) => void
    const oldRead = new Promise<{ tags: string[] }>(resolve => { release = resolve })
    const read = vi.fn().mockImplementationOnce(() => oldRead).mockResolvedValue({ tags: [...tags] })
    const observer = new QueryObserver(capturedQueryClient, { queryKey: key, queryFn: read, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      await emitEventInAct(makeChildUpdateEvent("post_1", { tags: [...tags] }))
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
      await act(async () => { release({ tags: [...staleTags] }); await oldRead })
      await vi.waitFor(() => expect(capturedQueryClient.getQueryData(key)).toEqual({ tags: [...tags] }))
    } finally { unsubscribe() }
  })

  it("projects remote Archive out of warm All and ordinary feeds synchronously", async () => {
    await mountHook()
    const rows = [{ id: "post_1", opener: "opener_1", tags: ["bug"] }]
    await seedForumFeed(rows)
    await act(() => {
      capturedQueryClient.setQueryData(communityKeys.forumFeed("forum_1", null), forumFeedFixture(rows))
      capturedQueryClient.setQueryData(communityKeys.forumFeed("forum_1", "bug"), forumFeedFixture(rows))
      capturedQueryClient.setQueryData(communityKeys.forumFeed("forum_1", "archived"), forumFeedFixture([]))
    })

    emitEvent(makeChildUpdateEvent("post_1", { tags: ["bug", "archived"] }))

    expect(forumFeedIds(null)).toEqual([])
    expect(forumFeedIds("bug")).toEqual([])
    expect(forumFeedIds("archived")).toEqual([])
  })

  it("projects remote Unarchive out of Archived without inventing an All rank", async () => {
    await mountHook()
    const rows = [{ id: "post_1", opener: "opener_1", tags: ["bug", "archived"] }]
    await seedForumFeed(rows)
    await act(() => {
      capturedQueryClient.setQueryData(communityKeys.forumFeed("forum_1", "archived"), forumFeedFixture(rows))
      capturedQueryClient.setQueryData(communityKeys.forumFeed("forum_1", null), forumFeedFixture([]))
    })

    emitEvent(makeChildUpdateEvent("post_1", { tags: ["bug"] }))

    expect(forumFeedIds("archived")).toEqual([])
    expect(forumFeedIds(null)).toEqual([])
  })

  it("leaves warm feeds untouched when parent and child resolve conflicting openers", async () => {
    await mountHook()
    await seedForumFeed([{ id: "post_1", opener: "opener_one", tags: ["bug"] }])
    await act(() => {
      capturedQueryClient.setQueryData(
        communityKeys.forumFeed("forum_1", null),
        forumFeedFixture([{ id: "post_1", opener: "opener_one", tags: ["bug"] }]),
      )
      capturedQueryClient.setQueryData(
        communityKeys.forumFeed("forum_1", "bug"),
        forumFeedFixture([{ id: "post_1", opener: "opener_two", tags: ["bug"] }]),
      )
    })

    emitEvent(makeChildUpdateEvent("post_1", { tags: ["bug", "archived"] }))

    expect(forumFeedIds(null)).toEqual([])
    expect(forumFeedIds("bug")).toEqual([])
    expect(canonicalRegistry!.collections.channels.get("post_1")).toMatchObject({ parentMessageId: "opener_one", tags: ["bug", "archived"] })
    expect(capturedQueryClient.getQueryData<ReturnType<typeof forumFeedFixture>>(communityKeys.forumFeed("forum_1", null))?.pages[0].threads[0].openerMessageId).toBe("opener_one")
    expect(capturedQueryClient.getQueryData<ReturnType<typeof forumFeedFixture>>(communityKeys.forumFeed("forum_1", "bug"))?.pages[0].threads[0].openerMessageId).toBe("opener_two")
  })

  it("archive-tag updates hide the sidebar projection via canonical archived while preserving notify and the active route", async () => {
    await mountHook()
    await act(async () => {
      await seedCanonicalForumSidebar("s1", ["post_1", "post_2"])
      getCapturedRuntime().ui.actions.setCurrentChannelId("post_1")
      await seedCanonicalFocusedChannel({
        name: "Post one",
        parentChannelId: "forum_1",
        parentMessageId: "opener-post_1",
      })
    })

    await emitEventInAct(makeChildUpdateEvent("post_1", { tags: ["bug", "archived"] }))

    expect(canonicalForumSidebar("s1").threads.map(({ id }) => id)).toEqual(["post_2"])
    expect(getCanonicalCommunityChannels(capturedQueryClient)
      .find(({ id }) => id === "post_1")).toMatchObject({ archived: true })
    expect(hasCanonicalChannelAccess("post_1", "u_me")).toBe(true)
    expect(hasCanonicalChannelNotify("post_1", "u_me")).toBe(true)
    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("post_1")
    expect(readCurrentCommunityChannelMeta(capturedQueryClient)).toMatchObject({
      parentMessageId: "opener-post_1",
    })
  })

  it("does not fabricate notify on active-post tag edits or unarchive for a non-participant", async () => {
    await mountHook()
    await act(async () => {
      await seedCanonicalForumSidebar("s1", ["post_keep"])
      await publishCommunityChannelMetadata(capturedQueryClient, {
        metadata: channelResourceFixture({
          id: "post_unsubscribed",
          serverId: "s1",
          type: "thread",
          parentChannelId: "forum_1",
          parentMessageId: "opener-unsubscribed",
          archived: false,
        }),
        proof: { token: captureCommunityLiveSnapshotToken(capturedQueryClient, "post_unsubscribed") },
      })
    })
    expect(hasCanonicalChannelNotify("post_unsubscribed", "u_me")).toBe(false)

    await emitEventInAct(makeChildUpdateEvent("post_unsubscribed", { tags: ["bug"], archived: false }))

    expect(hasCanonicalChannelNotify("post_unsubscribed", "u_me")).toBe(false)
    expect(canonicalForumSidebar("s1").threads.map(({ id }) => id)).toEqual(["post_keep"])

    await emitEventInAct(makeChildUpdateEvent("post_unsubscribed", { tags: ["bug", "archived"], archived: true }))
    await emitEventInAct(makeChildUpdateEvent("post_unsubscribed", { tags: ["bug"], archived: false }))

    expect(hasCanonicalChannelNotify("post_unsubscribed", "u_me")).toBe(false)
    expect(canonicalForumSidebar("s1").threads.map(({ id }) => id)).toEqual(["post_keep"])
  })

  it.each([
    ["ordinary tags", ["bug"]],
    ["null tags", null],
  ] as const)("%s keeps the warm projection until the exact-base response", async (_label, tags) => {
    await mountHook()
    const baseKey = communityKeys.forumSidebarThreads("s1")
    await act(async () => { await seedCanonicalForumSidebar("s1", ["post_1", "post_2"]) })
    const before = canonicalForumSidebar("s1").threads
    await act(async () => {
      getCapturedRuntime().ui.actions.setCurrentChannelId("post_1")
      await seedCanonicalFocusedChannel({
        name: "Post one",
        parentChannelId: "forum_1",
        parentMessageId: "opener-post_1",
      })
    })

    emitEvent(makeChildUpdateEvent("post_1", { tags: tags ? [...tags] : tags }))

    expect(canonicalForumSidebar("s1").threads).toEqual(before)
    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("post_1")
    expect(capturedQueryClient.getQueryState(baseKey)?.isInvalidated ?? false).toBe(false)
    await act(async () => {})
  })

  it("child_update rename patches focused child metadata and its cached channel meta", async () => {
    await mountHook()
    await act(() => {
      getCapturedRuntime().ui.actions.setCurrentServerId("s1")
      getCapturedRuntime().ui.actions.setCurrentChannelId("ch_thread")
    })
    await seedCanonicalFocusedChannel({
      name: "old",
      parentChannelId: "ch_parent",
      parentMessageId: "m_parent",
    })

    emitEvent(makeChildUpdateEvent("ch_thread", { name: "new" }, "ch_parent"))

    expect(readCurrentCommunityChannelMeta(capturedQueryClient)?.name).toBe("new")
  })

  it("child_update rename immediately updates text-channel side thread title in canonical sidebar", async () => {
    await mountHook()
    await seedKnownThread("s1", "ch_text", "text", "ch_thread", "m_opener")
    await act(async () => {
      await seedCanonicalMessages("ch_text", [
        messageResourceFixture({ id: "m_opener", channelId: "ch_text", content: "Original parent message", seq: 1 }),
      ])
      setCanonicalCommunityChannelMembership(capturedQueryClient, "ch_thread", "notify", true)
    })

    expect(canonicalForumSidebar("s1").threads).toEqual([
      expect.objectContaining({ id: "ch_thread", title: "Channel" }),
    ])

    await emitEventInAct(makeChildUpdateEvent("ch_thread", { name: "renamed-side-thread" }, "ch_text"))

    expect(canonicalForumSidebar("s1").threads).toEqual([
      expect.objectContaining({ id: "ch_thread", title: "renamed-side-thread" }),
    ])
  })

  it("child_update removes archived sidebar rows and invalidates on reopen", async () => {
    await mountHook()
    await act(async () => {
      await seedCanonicalForumSidebar("s1", ["ch_thread"])
      getCapturedRuntime().ui.actions.setCurrentChannelId("ch_thread")
      await seedCanonicalFocusedChannel({
        name: "Private title",
        parentChannelId: "forum_1",
        parentMessageId: "opener-ch_thread",
      })
    })

    await emitEventInAct(makeChildUpdateEvent("ch_thread", { archived: true, tags: ["bug"] }))
    expect(canonicalForumSidebar("s1").threads).toEqual([])
    expect(readCurrentCommunityChannelMeta(capturedQueryClient)).toMatchObject({ id: "ch_thread", archived: true })

    await emitEventInAct(makeChildUpdateEvent("ch_thread", { archived: false }))
    expect(canonicalForumSidebar("s1").threads.map(({ id }) => id)).toEqual(["ch_thread"])
  })

  it("absorbs a failed unarchive ownership probe", async () => {
    await mountHook()
    await seedCanonicalForumSidebar("s1", [])
    getCommunityApiFetchMock().mockRejectedValueOnce(new Error("offline"))

    emitEvent(makeChildUpdateEvent("missing-post", { archived: false }))

    await vi.waitFor(() => expect(getCommunityApiFetchMock()).toHaveBeenCalledWith(
      expect.stringContaining("retainId=missing-post"),
      expect.anything(),
    ))
    await Promise.resolve()
  })

  it("clears active child metadata synchronously on channel.delete", async () => {
    await mountHook()
    await act(() => { getCapturedRuntime().ui.actions.setCurrentChannelId("ch_dead") })
    await seedCanonicalFocusedChannel({
      name: "Private title",
      parentChannelId: "forum_1",
    })

    emitEvent({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "ch_dead",
      parentChannelId: "forum_1",
    } satisfies CommunityChannelDelete)

    expect(readCurrentCommunityChannelMeta(capturedQueryClient)).toBeNull()
  })

  it("does not touch forum resources for ordinary text-thread updates", async () => {
    await mountHook()
    const baseKey = communityKeys.forumSidebarThreads("s1")
    const retainedKey = communityKeys.forumSidebarRetained("s1", "forum_post")
    await act(() => {
      capturedQueryClient.setQueryData(communityKeys.server("s1"), {
        id: "s1",
        categories: [{ id: "cat_1", channels: [{ id: "text_parent", type: "text" }] }],
      })
      capturedQueryClient.setQueryData(baseKey, forumSidebarFixture())
      capturedQueryClient.setQueryData(retainedKey, { id: "forum_post" })
    })
    const before = [
      capturedQueryClient.getQueryData(baseKey),
      capturedQueryClient.getQueryData(retainedKey),
    ]

    for (const changes of [
      { archived: true },
      { archived: false },
      { lastMessageAt: "2026-08-09T00:00:00.000Z" },
    ]) {
      emitEvent(makeChildUpdateEvent("text_thread", changes, "text_parent"))
    }

    expect(capturedQueryClient.getQueryState(baseKey)?.isInvalidated).toBe(false)
    expect([
      capturedQueryClient.getQueryData(baseKey),
      capturedQueryClient.getQueryData(retainedKey),
    ]).toEqual(before)
  })

  it("child_update keeps newer thread fields from the current base row when refreshing fallback", async () => {
    await mountHook()
    await seedKnownThread("s1", "ch_parent", "text", "ch_thread", "m_parent")
    const scope = { kind: "channel" as const, id: "ch_parent", serverId: "s1" }
    await act(async () => {
      getCapturedRuntime().ui.actions.setCurrentServerId("s1")
      seedCanonicalStream(scope, {
        type: "wsMessage",
        message: messageResourceFixture({
          id: "m_parent",
          channelId: "ch_parent",
          seq: 1,
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          content: "hello",
          createdAt: "2026-08-06T00:00:00.000Z",
          thread: {
            id: "ch_thread",
            name: "fallback",
            messageCount: 1,
            lastReplyAt: "2026-08-06T00:00:01.000Z",
          },
        }),
      })
      capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_parent"), {
        pages: [{
          messages: [{
            id: "m_parent",
            seq: 1,
            type: "chat",
            authorId: "u1",
            authorName: "Alice",
            content: "hello",
            createdAt: "2026-08-06T00:00:00.000Z",
            thread: {
              id: "ch_thread",
              name: "base",
              messageCount: 2,
              lastReplyAt: "2026-08-06T00:00:02.000Z",
            },
          }],
          hasMore: false,
        }],
        pageParams: [null],
      })
      seedCanonicalMessages("ch_parent", [
        messageResourceFixture({
          id: "m_parent",
          channelId: "ch_parent",
          content: "hello",
          seq: 1,
          thread: { id: "ch_thread", name: "base", messageCount: 2, lastReplyAt: "2026-08-06T00:00:02.000Z" },
        }),
      ])
    })

    await emitEventInAct(makeChildUpdateEvent("ch_thread", { messageCount: 5 }, "ch_parent"))

    expect(canonicalMessage("m_parent")?.thread).toMatchObject({
      id: "ch_thread",
      name: "base",
      messageCount: 5,
      lastReplyAt: "2026-08-06T00:00:02.000Z",
    })
  })
})

describe("useCommunityWs — channel.delete refreshes the parent forum feed", () => {
  it.each(["forum", "text"] as const)("invalidates the %s parent feed while preserving ordinary thread openers", async parentType => {
    await mountHook()
    await seedKnownThread("srv_1", "forum_1", parentType, "post_1", "opener_1")
    seedCanonicalServer({ id: "srv_1", categories: [{ id: "cat1", name: "Forum", channels: [{ id: "forum_1", name: "Forum", type: parentType, active: false, unread: false }] }] })
    seedCanonicalMessages("forum_1", [
      messageResourceFixture({
        id: "opener_1",
        channelId: "forum_1",
        content: "Post",
        thread: { id: "post_1", name: "Post", messageCount: 0 },
      }),
    ])
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const allKey = communityKeys.channelMessages("forum_1")
    const bugKey = [...allKey, "tag", "bug"] as const
    const page = {
      pages: [{ messages: [{ id: "opener_1", thread: { id: "post_1" } }], hasMore: false }],
      pageParams: [null],
    }
    await act(() => {
      capturedQueryClient.setQueryData(allKey, page)
      capturedQueryClient.setQueryData(bugKey, page)
    })

    emitEvent({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "post_1",
      parentChannelId: "forum_1",
    } satisfies CommunityChannelDelete)

    const invalidatedKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey))
    expect(invalidatedKeys).toContain(JSON.stringify(communityKeys.channelMessages("forum_1")))
    expect(invalidatedKeys).toContain(JSON.stringify(communityKeys.threads("forum_1")))
    expect(capturedQueryClient.getQueryData<{ pages: { messages: unknown[] }[] }>(allKey)?.pages[0].messages).toHaveLength(parentType === "forum" ? 0 : 1)
    expect(capturedQueryClient.getQueryData<{ pages: { messages: unknown[] }[] }>(bugKey)?.pages[0].messages).toHaveLength(parentType === "forum" ? 0 : 1)
  })

  it("does not throw and still evicts own caches when the optional parentChannelId is absent", async () => {
    await mountHook()
    // Seed the deleted channel's own message cache so we can assert eviction.
    await act(() => { capturedQueryClient.setQueryData(communityKeys.channelMessages("post_1"), { pages: [], pageParams: [] }) })
    const query = capturedQueryClient.getQueryCache().find({ queryKey: communityKeys.channelMessages("post_1"), exact: true })!
    const removeSpy = vi.spyOn(capturedQueryClient, "removeQueries")

    expect(() => emitEvent({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "post_1",
    } satisfies CommunityChannelDelete)).not.toThrow()

    expect(removeSpy.mock.calls.some(([filters]) => filters?.predicate?.(query) || JSON.stringify(filters?.queryKey) === JSON.stringify(query.queryKey))).toBe(true)
    expect(capturedQueryClient.getQueryState(query.queryKey)).toBeUndefined()
  })

  it("reconciles account attention on forum post delete without READ_STATE_ADVANCED and clears parent forum unread dot", async () => {
    await mountHook({ viewerUserId: "u_me" })
    await seedKnownThread("srv_1", "forum_1", "forum", "post_1", "opener_1")
    seedCommunityAttentionScope(capturedQueryClient, { channelId: "forum_1", serverId: "srv_1", seq: 1 })
    const emptyAttention = makeEmptyAttentionFixture()
    getCommunityApiFetchMock().mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.startsWith("/api/community/users/me/attention")) return emptyAttention
      if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      return { messages: [], hasMore: false }
    })
    const tree = await mountCanonicalHook(() => useServerTreeProjection("srv_1"))
    await vi.waitFor(() => {
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(true)
    })
    getCommunityApiFetchMock().mockClear()

    await emitEventInAct({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "post_1",
      parentChannelId: "forum_1",
      parentMessageId: "opener_1",
    } satisfies CommunityChannelDelete)

    await vi.waitFor(() => {
      expect(
        getCommunityApiFetchMock().mock.calls.filter(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/attention")),
      ).toHaveLength(1)
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(false)
    })
  })
})

describe("useCommunityWs — forum archive/unarchive attention reconcile", () => {
  it("reconciles attention on forum post archive and unarchive while skipping ordinary tag edits and read posts", async () => {
    await mountHook({ viewerUserId: "u_me" })
    await seedKnownThread("srv_1", "forum_1", "forum", "post_1", "opener_1")
    seedCommunityAttentionScope(capturedQueryClient, { channelId: "forum_1", serverId: "srv_1", seq: 1 })
    const emptyAttention = makeEmptyAttentionFixture()
    const restoredAttention = attentionSnapshotScenarioFixture({
      scopes: [{
        scopeId: "forum_1",
        channelId: "forum_1",
        serverId: "srv_1",
        parentChannelId: null,
        ordinaryUnread: true,
        passiveUnread: true,
        lastUnreadSeq: 1,
        unreadCount: 1,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
      included: {
        servers: [{ id: "srv_1", name: "Server", discriminator: "0001" }],
        channels: [{
          id: "forum_1",
          serverId: "srv_1",
          name: "Parent",
          type: "forum",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: "u_other",
          archived: false,
          lastMessageAt: "2026-10-27T00:00:00.000Z",
        }],
        dms: [],
        profiles: [],
        messages: [],
      },
    }, "u_me")
    let attentionResponse = emptyAttention
    getCommunityApiFetchMock().mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.startsWith("/api/community/users/me/attention")) return attentionResponse
      if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      return { messages: [], hasMore: false }
    })
    const attentionCallCount = () =>
      getCommunityApiFetchMock().mock.calls.filter(([path]) => typeof path === "string" && path.startsWith("/api/community/users/me/attention")).length
    const tree = await mountCanonicalHook(() => useServerTreeProjection("srv_1"))
    await vi.waitFor(() => {
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(true)
    })
    getCommunityApiFetchMock().mockClear()

    // Ordinary non-archive tag edit on an unarchived post must NOT fire attention reconcile.
    await emitEventInAct(makeChildUpdateEvent("post_1", { tags: ["bug"], archived: false }))
    await Promise.resolve()
    expect(attentionCallCount()).toBe(0)

    // Archiving the unread forum post reconciles attention and clears the parent forum unread dot.
    await emitEventInAct(makeChildUpdateEvent("post_1", { tags: ["bug", "archived"], archived: true }))
    await vi.waitFor(() => {
      expect(attentionCallCount()).toBe(1)
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(false)
    })

    // Unarchiving a previously archived post reconciles attention and restores the unread dot.
    await new Promise((resolve) => setTimeout(resolve, 300))
    attentionResponse = restoredAttention
    getCommunityApiFetchMock().mockClear()
    await emitEventInAct(makeChildUpdateEvent("post_1", { tags: ["bug"], archived: false }))
    await vi.waitFor(() => {
      expect(attentionCallCount()).toBe(1)
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(true)
    })

    // Archiving via tags-only payload (no archived boolean) also reconciles when unread, then skips when already read.
    await new Promise((resolve) => setTimeout(resolve, 300))
    attentionResponse = emptyAttention
    getCommunityApiFetchMock().mockClear()
    await emitEventInAct(makeChildUpdateEvent("post_1", { tags: ["archived"] }))
    await vi.waitFor(() => {
      expect(attentionCallCount()).toBe(1)
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(false)
    })

    // Re-archiving an already-read post (0 attention scopes/items) must NOT reconcile.
    await new Promise((resolve) => setTimeout(resolve, 300))
    getCommunityApiFetchMock().mockClear()
    await emitEventInAct(makeChildUpdateEvent("post_1", { tags: ["archived"], archived: true }))
    await Promise.resolve()
    expect(attentionCallCount()).toBe(0)
  })
})

describe("useCommunityWs — server.update icon removal", () => {
  it("clears icon when changes.icon is null (does not fall back to the prior icon)", async () => {
    await mountHook()
    seedCanonicalServer({ id: "srv_1", name: "n", description: "d", icon: "https://cdn/x.png", ownerId: "u_1" })
    await act(() => { capturedQueryClient.setQueryData(communityKeys.server("srv_1"), {
      id: "srv_1",
      name: "n",
      description: "d",
      icon: "https://cdn/x.png",
      ownerId: "u_1",
      categories: [],
    }) })
    emitEvent({
      type: "community:server.update",
      serverId: "srv_1",
      changes: { icon: null },
    } satisfies CommunityServerUpdate)
    const detail = canonicalRegistry!.collections.servers.get("srv_1")
    expect(detail?.icon).toBeNull()
  })
})

describe("useCommunityWs — server.delete resets store when focused server dies", () => {
  it("fences cached raw Inbox rows from the deleted server", async () => {
    await mountHook({ viewerUserId: "u_me" })

    seedCommunityAttentionScope(capturedQueryClient, { channelId: "ch_dead", serverId: "srv_doomed", seq: 1 })

    emitEvent({
      type: "community:server.delete",
      serverId: "srv_doomed",
    } satisfies CommunityServerDelete)

    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("ch_dead")?.ordinaryUnread)).toBe(false)
  })

  it("clears currentServerId + currentChannelId if the deleted server is currently focused", async () => {
    await mountHook()
    await act(() => {
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_doomed")
      getCapturedRuntime().ui.actions.setCurrentChannelId("ch_1")
    })
    await seedCanonicalFocusedChannel({
      name: "Private title",
      parentChannelId: "private_parent",
    })

    emitEvent({
      type: "community:server.delete",
      serverId: "srv_doomed",
    } satisfies CommunityServerDelete)

    expect(getCapturedRuntime().ui.get().currentServerId).toBeNull()
    expect(getCapturedRuntime().ui.get().currentChannelId).toBeNull()
    expect(readCurrentCommunityChannelMeta(capturedQueryClient)).toBeNull()
  })

  it("does NOT touch the store when a different server is deleted", async () => {
    await mountHook()
    await act(() => {
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_active")
      getCapturedRuntime().ui.actions.setCurrentChannelId("ch_1")
    })

    emitEvent({
      type: "community:server.delete",
      serverId: "srv_other",
    } satisfies CommunityServerDelete)

    expect(getCapturedRuntime().ui.get().currentServerId).toBe("srv_active")
    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("ch_1")
  })
})

describe("useCommunityWs — R2-P2-9 child thread archive reconciles following bots and TaskDetailSheet", () => {
  it("prunes archived thread from serverFollowingBots and updates open botTaskDetail.threadArchived", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const followingKey = communityKeys.serverFollowingBots("srv_1")
    const detailKey = communityKeys.botTaskDetail("msg_task_1")
    const unrelatedDetailKey = communityKeys.botTaskDetail("msg_task_other")

    const botEntry = {
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
      avatar: null,
      lastActivityAt: "2026-12-28T00:00:00.000Z",
    }
    capturedQueryClient.setQueryData(followingKey, {
      channels: {
        th_arch: [botEntry],
        ch_keep: [botEntry],
      },
    })
    capturedQueryClient.setQueryData(communityKeys.botTasks(), { tasks: [] })
    capturedQueryClient.setQueryData(detailKey, {
      pages: [{
        task: { messageId: "msg_task_1", channelId: "ch_parent" },
        threadChannelId: "th_arch",
        replyChannelId: "th_arch",
        threadArchived: false,
        replies: [],
        events: [],
      }],
      pageParams: [null],
    })
    capturedQueryClient.setQueryData(unrelatedDetailKey, {
      pages: [{
        task: { messageId: "msg_task_other", channelId: "ch_other" },
        threadChannelId: "th_other",
        replyChannelId: "th_other",
        threadArchived: false,
        replies: [],
        events: [],
      }],
      pageParams: [null],
    })

    emitEvent({
      type: "community:channel.child_update",
      parentChannelId: "ch_parent",
      channelId: "th_arch",
      changes: { archived: true },
    })

    const nextFollowing = capturedQueryClient.getQueryData<{ channels: Record<string, unknown[]> }>(followingKey)
    expect(nextFollowing?.channels.th_arch).toBeUndefined()
    expect(nextFollowing?.channels.ch_keep).toHaveLength(1)

    const nextDetail = capturedQueryClient.getQueryData<{
      pages: Array<{ threadArchived?: boolean }>
    }>(detailKey)
    expect(nextDetail?.pages[0]?.threadArchived).toBe(true)
    const untouchedDetail = capturedQueryClient.getQueryData<{
      pages: Array<{ threadArchived?: boolean }>
    }>(unrelatedDetailKey)
    expect(untouchedDetail?.pages[0]?.threadArchived).toBe(false)

    // Unarchiving flips threadArchived back to false.
    emitEvent({
      type: "community:channel.child_update",
      parentChannelId: "ch_parent",
      channelId: "th_arch",
      changes: { archived: false },
    })
    const unarchivedDetail = capturedQueryClient.getQueryData<{
      pages: Array<{ threadArchived?: boolean }>
    }>(detailKey)
    expect(unarchivedDetail?.pages[0]?.threadArchived).toBe(false)
  })

  it(
    "R3-P1-2: channel.delete prunes channel + child following bots and server.delete removes serverFollowingBots",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      await seedKnownThread("srv_del", "ch_parent_del", "text", "th_child_del", "m_opener_del")

      const botEntry = {
        id: "bot_follow",
        name: "Helper",
        discriminator: "0001",
        avatar: null,
        lastActivityAt: "2026-12-28T00:00:00.000Z",
      }
      const srvFollowingKey = communityKeys.serverFollowingBots("srv_del")
      const dmFollowingKey = communityKeys.dmFollowingBots()
      capturedQueryClient.setQueryData(srvFollowingKey, {
        channels: {
          ch_parent_del: [botEntry],
          th_child_del: [botEntry],
          ch_cold_del: [botEntry],
          ch_survivor: [botEntry],
        },
      })
      capturedQueryClient.setQueryData(dmFollowingKey, {
        channels: {
          dm_del: [botEntry],
          dm_keep: [botEntry],
        },
      })

      // 1. Deleting parent text channel prunes BOTH parent and its child thread from serverFollowingBots.
      await emitEventInAct({
        type: "community:channel.delete",
        serverId: "srv_del",
        channelId: "ch_parent_del",
      } satisfies CommunityChannelDelete)
      expect(
        Object.keys(
          capturedQueryClient.getQueryData<{ channels: Record<string, unknown[]> }>(srvFollowingKey)?.channels ?? {},
        ),
      ).toEqual(["ch_cold_del", "ch_survivor"])

      // 2. Deleting a cold channel absent from collections.channels still prunes serverFollowingBots via handler.
      await emitEventInAct({
        type: "community:channel.delete",
        serverId: "srv_del",
        channelId: "ch_cold_del",
      } satisfies CommunityChannelDelete)
      expect(
        Object.keys(
          capturedQueryClient.getQueryData<{ channels: Record<string, unknown[]> }>(srvFollowingKey)?.channels ?? {},
        ),
      ).toEqual(["ch_survivor"])

      // 3. Deleting a DM/sidechat channel prunes dmFollowingBots without touching surviving DMs.
      await emitEventInAct({
        type: "community:channel.delete",
        serverId: null,
        channelId: "dm_del",
      } satisfies CommunityChannelDelete)
      expect(
        Object.keys(
          capturedQueryClient.getQueryData<{ channels: Record<string, unknown[]> }>(dmFollowingKey)?.channels ?? {},
        ),
      ).toEqual(["dm_keep"])

      // 4. Deleting the server cancels & removes communityKeys.serverFollowingBots(serverId) completely.
      await emitEventInAct({
        type: "community:server.delete",
        serverId: "srv_del",
      } satisfies CommunityServerDelete)
      expect(capturedQueryClient.getQueryState(srvFollowingKey)).toBeUndefined()
    },
  )

  it(
    "R4-P1-4: channel.delete and server.delete prune cached botTasks and remove deleted open botTaskDetail",
    async () => {
      await mountHook({ viewerUserId: "u_me" })
      await seedKnownThread("srv_task_del", "ch_task_del", "text", "th_task_del", "m_task_opener")

      capturedQueryClient.setQueryData(communityKeys.botTasks(), {
        tasks: [
          { id: "t_ch", messageId: "msg_ch", channelId: "ch_task_del", serverId: "srv_task_del", participants: [] },
          { id: "t_srv", messageId: "msg_srv", channelId: "ch_task_other", serverId: "srv_task_del", participants: [] },
          { id: "t_keep", messageId: "msg_keep", channelId: "ch_keep", serverId: "srv_keep", participants: [] },
        ],
      })
      capturedQueryClient.setQueryData(communityKeys.botTaskDetail("msg_ch"), {
        pages: [{ task: { messageId: "msg_ch", channelId: "ch_task_del", serverId: "srv_task_del" } }],
        pageParams: [null],
      })
      capturedQueryClient.setQueryData(communityKeys.botTaskDetail("msg_srv"), {
        pages: [{ task: { messageId: "msg_srv", channelId: "ch_task_other", serverId: "srv_task_del" } }],
        pageParams: [null],
      })
      capturedQueryClient.setQueryData(communityKeys.botTaskDetail("msg_keep"), {
        pages: [{ task: { messageId: "msg_keep", channelId: "ch_keep", serverId: "srv_keep" } }],
        pageParams: [null],
      })

      await emitEventInAct({
        type: "community:channel.delete",
        serverId: "srv_task_del",
        channelId: "ch_task_del",
      } satisfies CommunityChannelDelete)
      expect(
        capturedQueryClient
          .getQueryData<{ tasks: Array<{ messageId: string }> }>(communityKeys.botTasks())
          ?.tasks.map((t) => t.messageId),
      ).toEqual(["msg_srv", "msg_keep"])
      expect(capturedQueryClient.getQueryState(communityKeys.botTaskDetail("msg_ch"))).toBeUndefined()

      await emitEventInAct({
        type: "community:server.delete",
        serverId: "srv_task_del",
      } satisfies CommunityServerDelete)
      expect(
        capturedQueryClient
          .getQueryData<{ tasks: Array<{ messageId: string }> }>(communityKeys.botTasks())
          ?.tasks.map((t) => t.messageId),
      ).toEqual(["msg_keep"])
      expect(capturedQueryClient.getQueryState(communityKeys.botTaskDetail("msg_srv"))).toBeUndefined()
      expect(capturedQueryClient.getQueryState(communityKeys.botTaskDetail("msg_keep"))).toBeDefined()

      // R4-P2-1: Deleting a forum post prunes the opener message's botTask & botTaskDetail in the parent forum.
      await seedKnownThread("srv_forum", "ch_forum", "forum", "th_forum_post", "msg_forum_opener")
      capturedQueryClient.setQueryData(communityKeys.botTasks(), {
        tasks: [
          {
            id: "t_opener",
            messageId: "msg_forum_opener",
            channelId: "ch_forum",
            serverId: "srv_forum",
            participants: [],
          },
          { id: "t_keep", messageId: "msg_keep", channelId: "ch_keep", serverId: "srv_keep", participants: [] },
        ],
      })
      capturedQueryClient.setQueryData(communityKeys.botTaskDetail("msg_forum_opener"), {
        pages: [{
          task: { messageId: "msg_forum_opener", channelId: "ch_forum", serverId: "srv_forum" },
          threadChannelId: "th_forum_post",
        }],
        pageParams: [null],
      })

      await emitEventInAct({
        type: "community:channel.delete",
        serverId: "srv_forum",
        channelId: "th_forum_post",
        parentChannelId: "ch_forum",
        parentMessageId: "msg_forum_opener",
      } satisfies CommunityChannelDelete)
      expect(
        capturedQueryClient
          .getQueryData<{ tasks: Array<{ messageId: string }> }>(communityKeys.botTasks())
          ?.tasks.map((t) => t.messageId),
      ).toEqual(["msg_keep"])
      expect(capturedQueryClient.getQueryState(communityKeys.botTaskDetail("msg_forum_opener"))).toBeUndefined()
    },
  )
})
