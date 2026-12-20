import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { attentionSnapshotScenarioFixture, currentCommunityEventFixture, forumFeedScenarioFixture, channelResourceFixture, categoryResourceFixture } from "@/test/community-resource-fixtures"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { act } from "@/test/react-dom-harness"
import { readCurrentCommunityChannelMeta } from "@/stores/community/runtime"
import { seedCanonicalFocusedChannel } from "../../../test/community-ws/test-harness"
import { getCapturedRuntime, seedCanonicalStream, seedCanonicalMessages, canonicalMessage, seedCanonicalServer, canonicalRegistry, mountCanonicalHook } from "../../../test/community-ws/test-harness"
import { useServerRailProjection, useServerTreeProjection } from "@/lib/community-db/projections"
import { mapForumFeedPages } from "@/hooks/community/use-forum-feed"
import { normalizeThreadResources, forumFeedWindow } from "@/lib/community/channels/forum-feed-window"
import { publishCommunityChannelMetadata, publishCommunityForumFeed, captureCommunityLiveSnapshotToken, setCanonicalCommunityChannelMembership } from "@/lib/community-db/sync"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryObserver } from "@tanstack/react-query"
import type {
  CommunityCategoryCreate,
  CommunityCategoryDelete,
  CommunityCategoryReorder,
  CommunityCategoryUpdate,
  CommunityChannelCreate,
  CommunityChannelDelete,
  CommunityChannelReorder,
  CommunityChannelUpdate,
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
  return mapForumFeedPages(pages, messages, channels, new Map(), filter).map((thread) => thread.id)
}

async function seedForumFeed(rows: Parameters<typeof forumFeedFixture>[0]) {
  seedCanonicalServer({ id: "s1", categories: [{ id: "cat1", name: "Forum", channels: [{ id: "forum_1", name: "Forum", type: "forum", active: false, unread: false }] }] })
  const page = forumFeedTransportFixture(rows).pages[0]!
  await act(async () => { await publishCommunityForumFeed(capturedQueryClient, "forum_1", normalizeThreadResources("forum_1", page), { token: captureCommunityLiveSnapshotToken(capturedQueryClient), signal: undefined }) })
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
    const event: CommunityChildChannelCreate = {
      type: "community:channel.child_create",
      parentChannelId: "ch_1",
      channel: {
        id: "ch_thread",
        name: "t",
        type: "thread",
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
      channel: channelResourceFixture({ serverId: "srv_1", ...{
        id: "ch_new",
        name: "n",
        type: "text",
        position: 0,
        createdAt: "2026-07-03T00:00:00.000Z",
      } }),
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
    const { useCommunityStore } = await import("@/stores/community")
    await act(() => { getCapturedRuntime().ui.setState((state) => ({ ...state, ...{
      typingByScope: new Map([["ch:ch_old", new Map([["u_typing", "Typer"]])]]),
    } })) })
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "ch_old",
    } satisfies CommunityChannelDelete))

    expect(getCapturedRuntime().ui.get().typingByScope.has("ch:ch_old")).toBe(false)
  })

  it("fences a deleted channel's cached raw Inbox row", async () => {
    await mountHook({ viewerUserId: "u_me" })

    seedCommunityAttentionScope(capturedQueryClient, { channelId: "ch_dead", serverId: "srv_1", seq: 1 })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "ch_dead",
    } satisfies CommunityChannelDelete))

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
    const sidebarKey = communityKeys.forumSidebarThreads("srv_1")
    await act(async () => { await seedCanonicalForumSidebar("srv_1", ["ch_dead"]) })

    const event: CommunityChannelDelete = {
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "ch_dead",
    }
    await act(async () => { capturedOnMessage!(currentCommunityEventFixture(event)) })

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
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.delete",
        serverId: "srv_1",
        channelId: "ch_dead",
      } satisfies CommunityChannelDelete))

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
    const { useCommunityStore } = await import("@/stores/community")
    const replacePath = vi.fn()
    await act(async () => { getCapturedRuntime().ui.actions.registerUiHandlers({ replacePath }) })
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentServerId("srv_1") })
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentChannelId("post_1") })
    await act(async () => { await seedCanonicalFocusedChannel({
      name: "Post",
      parentChannelId: "forum_1",
      parentMessageId: "opener-post_1",
    }) })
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
    await act(async () => { capturedQueryClient.setQueryData(communityKeys.channelMessages("forum_1"), feed) })
    const forumFeed = {
      pages: [{ serverId: "srv_1", parentType: "forum", hasMore: false,
        threads: [{ id: "post_1", openerMessageId: "opener-post_1", participantIds: [] }, { id: "post_keep", openerMessageId: "opener-post_keep", participantIds: [] }],
      }], pageParams: [null],
    }
    await act(async () => { capturedQueryClient.setQueryData(communityKeys.forumFeed("forum_1", "bug"), forumFeed) })
    await act(async () => { capturedQueryClient.setQueryData(communityKeys.forumTags("forum_1"), { tags: ["bug"] }) })
    await act(async () => { await seedCanonicalForumSidebar("srv_1", ["post_1", "post_keep"]) })
    await act(async () => { seedCanonicalStream({
      kind: "channel",
      id: "forum_1",
      serverId: "srv_1",
    }, {
      type: "wsMessage",
      message: {
        id: "opener-post_1",
        seq: 1,
        type: "chat",
        authorId: "u1",
        authorName: "Alice",
        content: "Post",
        createdAt: "2026-08-23T00:00:00.000Z",
        thread: { id: "post_1", name: "Post", messageCount: 1 },
      },
    }) })

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "post_1",
      parentChannelId: "forum_1",
      parentMessageId: "opener-post_1",
    } satisfies CommunityChannelDelete)) })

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
    await act(async () => { getCapturedRuntime().ui.actions.registerUiHandlers({ replacePath }) })
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentServerId("srv_1") })
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentChannelId("th_side") })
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

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "th_side",
      parentChannelId: "text_1",
    } satisfies CommunityChannelDelete)) })

    expect(canonicalForumSidebar("srv_1").threads.map((thread) => thread.id)).toEqual(["th_keep"])
    expect(registry.collections.channels.has("th_side")).toBe(false)
    expect(registry.collections.messages.get("m_root")?.thread).toBeUndefined()
    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("text_1")
    expect(replacePath).toHaveBeenCalledWith("/c/channels/srv_1/text_1")
  })

  it("navigates active group-DM side-thread viewer back to parent group DM on community:channel.delete", async () => {
    await mountHook()
    const replacePath = vi.fn()
    await act(async () => { getCapturedRuntime().ui.actions.registerUiHandlers({ replacePath }) })
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentChannelId("th_gdm") })

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.delete",
      serverId: null,
      channelId: "th_gdm",
      parentChannelId: "gdm_1",
    } satisfies CommunityChannelDelete)) })

    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("gdm_1")
    expect(replacePath).toHaveBeenCalledWith("/c/me/gdm_1")
  })
})

describe("useCommunityWs — child_create patches parent thread badge with count 0", () => {
  it("message.create then child_create patches the opener into a forum card", async () => {
    await mountHook()
    seedCanonicalServer({ id: "s1", categories: [{ id: "cat1", name: "General", channels: [{ id: "ch_parent", name: "Parent", type: "text", active: false, unread: false }] }] })
    const { useCommunityStore } = await import("@/stores/community")
    await act(() => { getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_parent" }) })
    resetHookMemoization()
    await mountHook()
    await act(() => { capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_parent"), {
      pages: [{ messages: [], hasMore: false }],
      pageParams: [null],
    }) })
    capturedOnMessage!(currentCommunityEventFixture(messageCreate("ch_parent", "m_parent")))

    const event: CommunityChildChannelCreate = {
      type: "community:channel.child_create",
      parentChannelId: "ch_parent",
      parentMessageId: "m_parent",
      channel: channelResourceFixture({ serverId: canonicalRegistry?.collections.channels.get("ch_parent")?.serverId ?? "s1", parentChannelId: "ch_parent", parentMessageId: "m_parent", ...{
        id: "ch_thread",
        name: "New thread",
        type: "thread",
        createdAt: "2026-07-03T00:00:00.000Z",
      } }),
    }
    capturedOnMessage!(currentCommunityEventFixture(event))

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
    const { useCommunityStore } = await import("@/stores/community")
    await act(() => { getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_parent" }) })
    resetHookMemoization()
    await mountHook()
    const parentMessagesKey = communityKeys.channelMessages("ch_parent")
    await act(() => { capturedQueryClient.setQueryData(parentMessagesKey, {
      pages: [{ messages: [], hasMore: false }],
      pageParams: [null],
    }) })
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const event: CommunityChildChannelCreate = {
      type: "community:channel.child_create",
      parentChannelId: "ch_parent",
      parentMessageId: "m_parent",
      channel: channelResourceFixture({ serverId: canonicalRegistry?.collections.channels.get("ch_parent")?.serverId ?? "s1", parentChannelId: "ch_parent", parentMessageId: "m_parent", ...{
        id: "ch_thread",
        name: "New thread",
        type: "thread",
        createdAt: "2026-07-03T00:00:00.000Z",
      } }),
    }

    capturedOnMessage!(currentCommunityEventFixture(event))
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: parentMessagesKey })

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
    capturedOnMessage!(currentCommunityEventFixture(messageCreate("ch_parent", "m_parent")))

    const cache = capturedQueryClient.getQueryData<{
      pages: { messages: { id: string; thread?: { id: string } }[] }[]
    }>(parentMessagesKey)
    expect(cache?.pages[0].messages).toHaveLength(1)
    expect(cache?.pages[0].messages[0].thread?.id).toBe("ch_thread")
  })

  it("child_update still applies the reported messageCount unchanged", async () => {
    await mountHook()
    await seedKnownThread("s1", "ch_parent", "text", "ch_thread", "m_parent")
    seedCanonicalMessages("ch_parent", [{ id: "m_parent", content: "hello", thread: { id: "ch_thread", name: "old", messageCount: 0 } }])
    await act(() => { capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_parent"), {
      pages: [
        {
          messages: [
            {
              id: "m_parent",
              content: "hello",
              thread: { id: "ch_thread", name: "old", messageCount: 0 },
            },
          ],
          hasMore: false,
        },
      ],
      pageParams: [null],
    }) })

    const event: CommunityChildChannelUpdate = {
      type: "community:channel.child_update",
      parentChannelId: "ch_parent",
      channelId: "ch_thread",
      changes: { messageCount: 5 },
    }
    capturedOnMessage!(currentCommunityEventFixture(event))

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

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_1",
      changes: { tags: ["archived"] },
    } satisfies CommunityChildChannelUpdate))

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
      await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { tags: [...tags] },
      } satisfies CommunityChildChannelUpdate)) })
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
      await act(async () => { release({ tags: [...staleTags] }); await oldRead })
      await vi.waitFor(() => expect(capturedQueryClient.getQueryData(key)).toEqual({ tags: [...tags] }))
    } finally { unsubscribe() }
  })

  it("projects remote Archive out of warm All and ordinary feeds synchronously", async () => {
    await mountHook()
    await seedForumFeed([{ id: "post_1", opener: "opener_1", tags: ["bug"] }])
    await act(() => { capturedQueryClient.setQueryData(
      communityKeys.forumFeed("forum_1", null),
      forumFeedFixture([{ id: "post_1", opener: "opener_1", tags: ["bug"] }]),
    ) })
    await act(() => { capturedQueryClient.setQueryData(
      communityKeys.forumFeed("forum_1", "bug"),
      forumFeedFixture([{ id: "post_1", opener: "opener_1", tags: ["bug"] }]),
    ) })
    await act(() => { capturedQueryClient.setQueryData(
      communityKeys.forumFeed("forum_1", "archived"),
      forumFeedFixture([]),
    ) })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_1",
      changes: { tags: ["bug", "archived"] },
    } satisfies CommunityChildChannelUpdate))

    expect(forumFeedIds(null)).toEqual([])
    expect(forumFeedIds("bug")).toEqual([])
    expect(forumFeedIds("archived")).toEqual([])
  })

  it("projects remote Unarchive out of Archived without inventing an All rank", async () => {
    await mountHook()
    await seedForumFeed([{ id: "post_1", opener: "opener_1", tags: ["bug", "archived"] }])
    await act(() => { capturedQueryClient.setQueryData(
      communityKeys.forumFeed("forum_1", "archived"),
      forumFeedFixture([{
        id: "post_1",
        opener: "opener_1",
        tags: ["bug", "archived"],
      }]),
    ) })
    await act(() => { capturedQueryClient.setQueryData(
      communityKeys.forumFeed("forum_1", null),
      forumFeedFixture([]),
    ) })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_1",
      changes: { tags: ["bug"] },
    } satisfies CommunityChildChannelUpdate))

    expect(forumFeedIds("archived")).toEqual([])
    expect(forumFeedIds(null)).toEqual([])
  })

  it("leaves warm feeds untouched when parent and child resolve conflicting openers", async () => {
    await mountHook()
    await seedForumFeed([{ id: "post_1", opener: "opener_one", tags: ["bug"] }])
    await act(() => { capturedQueryClient.setQueryData(
      communityKeys.forumFeed("forum_1", null),
      forumFeedFixture([{ id: "post_1", opener: "opener_one", tags: ["bug"] }]),
    ) })
    await act(() => { capturedQueryClient.setQueryData(
      communityKeys.forumFeed("forum_1", "bug"),
      forumFeedFixture([{ id: "post_1", opener: "opener_two", tags: ["bug"] }]),
    ) })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_1",
      changes: { tags: ["bug", "archived"] },
    } satisfies CommunityChildChannelUpdate))

    expect(forumFeedIds(null)).toEqual([])
    expect(forumFeedIds("bug")).toEqual([])
    expect(canonicalRegistry!.collections.channels.get("post_1")).toMatchObject({ parentMessageId: "opener_one", tags: ["bug", "archived"] })
    expect(capturedQueryClient.getQueryData<ReturnType<typeof forumFeedFixture>>(communityKeys.forumFeed("forum_1", null))?.pages[0].threads[0].openerMessageId).toBe("opener_one")
    expect(capturedQueryClient.getQueryData<ReturnType<typeof forumFeedFixture>>(communityKeys.forumFeed("forum_1", "bug"))?.pages[0].threads[0].openerMessageId).toBe("opener_two")
  })

  it("archive-tag updates hide the sidebar projection via canonical archived while preserving notify and the active route", async () => {
    await mountHook()
    const { useCommunityStore } = await import("@/stores/community")
    const baseKey = communityKeys.forumSidebarThreads("s1")
    await act(async () => { await seedCanonicalForumSidebar("s1", ["post_1", "post_2"]) })
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentChannelId("post_1") })
    await act(async () => { await seedCanonicalFocusedChannel({
      name: "Post one",
      parentChannelId: "forum_1",
      parentMessageId: "opener-post_1",
    }) })

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_1",
      changes: { tags: ["bug", "archived"] },
    } satisfies CommunityChildChannelUpdate)) })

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
    await act(async () => { await seedCanonicalForumSidebar("s1", ["post_keep"]) })
    await act(async () => {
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

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_unsubscribed",
      changes: { tags: ["bug"], archived: false },
    } satisfies CommunityChildChannelUpdate)) })

    expect(hasCanonicalChannelNotify("post_unsubscribed", "u_me")).toBe(false)
    expect(canonicalForumSidebar("s1").threads.map(({ id }) => id)).toEqual(["post_keep"])

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_unsubscribed",
      changes: { tags: ["bug", "archived"], archived: true },
    } satisfies CommunityChildChannelUpdate)) })
    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_unsubscribed",
      changes: { tags: ["bug"], archived: false },
    } satisfies CommunityChildChannelUpdate)) })

    expect(hasCanonicalChannelNotify("post_unsubscribed", "u_me")).toBe(false)
    expect(canonicalForumSidebar("s1").threads.map(({ id }) => id)).toEqual(["post_keep"])
  })

  it.each([
    ["ordinary tags", ["bug"]],
    ["null tags", null],
  ] as const)("%s keeps the warm projection until the exact-base response", async (_label, tags) => {
    await mountHook()
    const { useCommunityStore } = await import("@/stores/community")
    const baseKey = communityKeys.forumSidebarThreads("s1")
    await act(async () => { await seedCanonicalForumSidebar("s1", ["post_1", "post_2"]) })
    const before = canonicalForumSidebar("s1").threads
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentChannelId("post_1") })
    await act(async () => { await seedCanonicalFocusedChannel({
      name: "Post one",
      parentChannelId: "forum_1",
      parentMessageId: "opener-post_1",
    }) })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_1",
      changes: { tags },
    } satisfies CommunityChildChannelUpdate))

    expect(canonicalForumSidebar("s1").threads).toEqual(before)
    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("post_1")
    expect(capturedQueryClient.getQueryState(baseKey)?.isInvalidated ?? false).toBe(false)
    await act(async () => {})
  })

  it("child_update rename patches focused child metadata and its cached channel meta", async () => {
    await mountHook()
    const { useCommunityStore } = await import("@/stores/community")
    await act(() => { getCapturedRuntime().ui.actions.setCurrentServerId("s1") })
    await act(() => { getCapturedRuntime().ui.actions.setCurrentChannelId("ch_thread") })
    await seedCanonicalFocusedChannel({
      name: "old",
      parentChannelId: "ch_parent",
      parentMessageId: "m_parent",
    })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "ch_parent",
      channelId: "ch_thread",
      changes: { name: "new" },
    } satisfies CommunityChildChannelUpdate))

    expect(readCurrentCommunityChannelMeta(capturedQueryClient)?.name).toBe("new")
  })

  it("child_update rename immediately updates text-channel side thread title in canonical sidebar", async () => {
    await mountHook()
    await seedKnownThread("s1", "ch_text", "text", "ch_thread", "m_opener")
    await act(async () => {
      await seedCanonicalMessages("ch_text", [{ id: "m_opener", content: "Original parent message", seq: 1 }])
      setCanonicalCommunityChannelMembership(capturedQueryClient, "ch_thread", "notify", true)
    })

    expect(canonicalForumSidebar("s1").threads).toEqual([
      expect.objectContaining({ id: "ch_thread", title: "Channel" }),
    ])

    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "ch_text",
        channelId: "ch_thread",
        changes: { name: "renamed-side-thread" },
      } satisfies CommunityChildChannelUpdate))
    })

    expect(canonicalForumSidebar("s1").threads).toEqual([
      expect.objectContaining({ id: "ch_thread", title: "renamed-side-thread" }),
    ])
  })

  it("child_update removes archived sidebar rows and invalidates on reopen", async () => {
    await mountHook()
    const { useCommunityStore } = await import("@/stores/community")
    const key = communityKeys.forumSidebarThreads("s1")
    await act(async () => { await seedCanonicalForumSidebar("s1", ["ch_thread"]) })
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentChannelId("ch_thread") })
    await act(async () => { await seedCanonicalFocusedChannel({
      name: "Private title",
      parentChannelId: "forum_1",
      parentMessageId: "opener-ch_thread",
    }) })

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "ch_thread",
      changes: { archived: true, tags: ["bug"] },
    } satisfies CommunityChildChannelUpdate)) })
    expect(canonicalForumSidebar("s1").threads).toEqual([])
    expect(readCurrentCommunityChannelMeta(capturedQueryClient)).toMatchObject({ id: "ch_thread", archived: true })

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "ch_thread",
      changes: { archived: false },
    } satisfies CommunityChildChannelUpdate)) })
    expect(canonicalForumSidebar("s1").threads.map(({ id }) => id)).toEqual(["ch_thread"])
  })

  it("absorbs a failed unarchive ownership probe", async () => {
    await mountHook()
    await seedCanonicalForumSidebar("s1", [])
    getCommunityApiFetchMock().mockRejectedValueOnce(new Error("offline"))

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "missing-post",
      changes: { archived: false },
    } satisfies CommunityChildChannelUpdate))

    await vi.waitFor(() => expect(getCommunityApiFetchMock()).toHaveBeenCalledWith(
      expect.stringContaining("retainId=missing-post"),
      expect.anything(),
    ))
    await Promise.resolve()
  })

  it("clears active child metadata synchronously on channel.delete", async () => {
    await mountHook()
    const { useCommunityStore } = await import("@/stores/community")
    await act(() => { getCapturedRuntime().ui.actions.setCurrentChannelId("ch_dead") })
    await seedCanonicalFocusedChannel({
      name: "Private title",
      parentChannelId: "forum_1",
    })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "ch_dead",
      parentChannelId: "forum_1",
    } satisfies CommunityChannelDelete))

    expect(readCurrentCommunityChannelMeta(capturedQueryClient)).toBeNull()
  })

  it("does not touch forum resources for ordinary text-thread updates", async () => {
    await mountHook()
    const baseKey = communityKeys.forumSidebarThreads("s1")
    const retainedKey = communityKeys.forumSidebarRetained("s1", "forum_post")
    await act(() => { capturedQueryClient.setQueryData(communityKeys.server("s1"), {
      id: "s1",
      categories: [{ id: "cat_1", channels: [{ id: "text_parent", type: "text" }] }],
    }) })
    await act(() => { capturedQueryClient.setQueryData(baseKey, forumSidebarFixture()) })
    await act(() => { capturedQueryClient.setQueryData(retainedKey, { id: "forum_post" }) })
    const before = [
      capturedQueryClient.getQueryData(baseKey),
      capturedQueryClient.getQueryData(retainedKey),
    ]

    for (const changes of [
      { archived: true },
      { archived: false },
      { lastMessageAt: "2026-08-09T00:00:00.000Z" },
    ]) {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "text_parent",
        channelId: "text_thread",
        changes,
      } satisfies CommunityChildChannelUpdate))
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
    const { useCommunityStore } = await import("@/stores/community")
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentServerId("s1") })
    const scope = { kind: "channel" as const, id: "ch_parent", serverId: "s1" }
    await act(async () => { seedCanonicalStream(scope, {
      type: "wsMessage",
      message: {
        id: "m_parent",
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
      },
    }) })
    await act(async () => { capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_parent"), {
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
    }) })

    await act(async () => { seedCanonicalMessages("ch_parent", [{ id: "m_parent", content: "hello", seq: 1, thread: { id: "ch_thread", name: "base", messageCount: 2, lastReplyAt: "2026-08-06T00:00:02.000Z" } }]) })

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.child_update",
      parentChannelId: "ch_parent",
      channelId: "ch_thread",
      changes: { messageCount: 5 },
    } satisfies CommunityChildChannelUpdate)) })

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
    seedCanonicalMessages("forum_1", [{ id: "opener_1", content: "Post", thread: { id: "post_1", name: "Post", messageCount: 0 } }])
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const allKey = communityKeys.channelMessages("forum_1")
    const bugKey = [...allKey, "tag", "bug"] as const
    const page = {
      pages: [{ messages: [{ id: "opener_1", thread: { id: "post_1" } }], hasMore: false }],
      pageParams: [null],
    }
    await act(() => { capturedQueryClient.setQueryData(allKey, page) })
    await act(() => { capturedQueryClient.setQueryData(bugKey, page) })

    const event: CommunityChannelDelete = {
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "post_1",
      parentChannelId: "forum_1",
    }
    capturedOnMessage!(currentCommunityEventFixture(event))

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

    const event: CommunityChannelDelete = {
      type: "community:channel.delete",
      serverId: "srv_1",
      channelId: "post_1",
    }
    expect(() => capturedOnMessage!(currentCommunityEventFixture(event))).not.toThrow()

    expect(removeSpy.mock.calls.some(([filters]) => filters?.predicate?.(query) || JSON.stringify(filters?.queryKey) === JSON.stringify(query.queryKey))).toBe(true)
    expect(capturedQueryClient.getQueryState(query.queryKey)).toBeUndefined()
  })

  it("reconciles account attention on forum post delete without READ_STATE_ADVANCED and clears parent forum unread dot", async () => {
    await mountHook({ viewerUserId: "u_me" })
    await seedKnownThread("srv_1", "forum_1", "forum", "post_1", "opener_1")
    seedCommunityAttentionScope(capturedQueryClient, { channelId: "forum_1", serverId: "srv_1", seq: 1 })
    const emptyAttention = attentionSnapshotScenarioFixture({
      scopes: [],
      items: [],
      limit: 100,
      truncated: false,
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
    }, "u_me")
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

    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.delete",
        serverId: "srv_1",
        channelId: "post_1",
        parentChannelId: "forum_1",
        parentMessageId: "opener_1",
      } satisfies CommunityChannelDelete))
    })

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
    const emptyAttention = attentionSnapshotScenarioFixture({
      scopes: [],
      items: [],
      limit: 100,
      truncated: false,
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
    }, "u_me")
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
    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { tags: ["bug"], archived: false },
      } satisfies CommunityChildChannelUpdate))
    })
    await Promise.resolve()
    expect(attentionCallCount()).toBe(0)

    // Archiving the unread forum post reconciles attention and clears the parent forum unread dot.
    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { tags: ["bug", "archived"], archived: true },
      } satisfies CommunityChildChannelUpdate))
    })
    await vi.waitFor(() => {
      expect(attentionCallCount()).toBe(1)
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(false)
    })

    // Unarchiving a previously archived post reconciles attention and restores the unread dot.
    await new Promise((resolve) => setTimeout(resolve, 300))
    attentionResponse = restoredAttention
    getCommunityApiFetchMock().mockClear()
    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { tags: ["bug"], archived: false },
      } satisfies CommunityChildChannelUpdate))
    })
    await vi.waitFor(() => {
      expect(attentionCallCount()).toBe(1)
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(true)
    })

    // Archiving via tags-only payload (no archived boolean) also reconciles when unread, then skips when already read.
    await new Promise((resolve) => setTimeout(resolve, 300))
    attentionResponse = emptyAttention
    getCommunityApiFetchMock().mockClear()
    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { tags: ["archived"] },
      } satisfies CommunityChildChannelUpdate))
    })
    await vi.waitFor(() => {
      expect(attentionCallCount()).toBe(1)
      expect(tree.result.current?.categories[0]?.channels[0]?.unread).toBe(false)
    })

    // Re-archiving an already-read post (0 attention scopes/items) must NOT reconcile.
    await new Promise((resolve) => setTimeout(resolve, 300))
    getCommunityApiFetchMock().mockClear()
    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { tags: ["archived"], archived: true },
      } satisfies CommunityChildChannelUpdate))
    })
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
    const event: CommunityServerUpdate = {
      type: "community:server.update",
      serverId: "srv_1",
      changes: { icon: null },
    }
    capturedOnMessage!(currentCommunityEventFixture(event))
    const detail = canonicalRegistry!.collections.servers.get("srv_1")
    expect(detail?.icon).toBeNull()
  })
})

describe("useCommunityWs — server.delete resets store when focused server dies", () => {
  it("fences cached raw Inbox rows from the deleted server", async () => {
    await mountHook({ viewerUserId: "u_me" })

    seedCommunityAttentionScope(capturedQueryClient, { channelId: "ch_dead", serverId: "srv_doomed", seq: 1 })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:server.delete",
      serverId: "srv_doomed",
    } satisfies CommunityServerDelete))

    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("ch_dead")?.ordinaryUnread)).toBe(false)
  })

  it("clears currentServerId + currentChannelId if the deleted server is currently focused", async () => {
    await mountHook()
    const { useCommunityStore } = await import("@/stores/community")
    await act(() => { getCapturedRuntime().ui.actions.setCurrentServerId("srv_doomed") })
    await act(() => { getCapturedRuntime().ui.actions.setCurrentChannelId("ch_1") })
    await seedCanonicalFocusedChannel({
      name: "Private title",
      parentChannelId: "private_parent",
    })

    const event: CommunityServerDelete = {
      type: "community:server.delete",
      serverId: "srv_doomed",
    }
    capturedOnMessage!(currentCommunityEventFixture(event))

    expect(getCapturedRuntime().ui.get().currentServerId).toBeNull()
    expect(getCapturedRuntime().ui.get().currentChannelId).toBeNull()
    expect(readCurrentCommunityChannelMeta(capturedQueryClient)).toBeNull()
  })

  it("does NOT touch the store when a different server is deleted", async () => {
    await mountHook()
    const { useCommunityStore } = await import("@/stores/community")
    await act(() => { getCapturedRuntime().ui.actions.setCurrentServerId("srv_active") })
    await act(() => { getCapturedRuntime().ui.actions.setCurrentChannelId("ch_1") })

    const event: CommunityServerDelete = {
      type: "community:server.delete",
      serverId: "srv_other",
    }
    capturedOnMessage!(currentCommunityEventFixture(event))

    expect(getCapturedRuntime().ui.get().currentServerId).toBe("srv_active")
    expect(getCapturedRuntime().ui.get().currentChannelId).toBe("ch_1")
  })
})
