import { serverDirectoryFixture, channelResourceFixture, currentCommunityEventFixture } from "@/test/community-resource-fixtures"
import { getCapturedRuntime } from "./test-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { CommunityWsEvent } from "@ameyateams/shared"
import type { ThreadsResponse } from "@/hooks/community/use-channel-panels"
import type { ForumFeedPage } from "@/hooks/community/use-forum-feed"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityWsStore } from "@/stores/community/ws"
import {
  createCommunityDbRegistry,
  getCommunityDbRegistry,
  registerCommunityDbRegistry,
} from "@/lib/community-db/collections"
import { ingestServerDetail, projectCommunityWsEventToDb, retireCommunityChannelReading } from "@/lib/community-db/sync"
import {
  applyForumPostUnitClientEffects,
} from "./channel-scope-projection"
import {
  capturedOnMessage,
  capturedQueryClient,
  cleanupCommunityWsHarness,
  getCommunityApiFetchMock,
  mountHook,
  resetCommunityWsHarness,
  seedCanonicalThread,
} from "./test-harness"

beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

it("purges canonical rows for authoritative channel and forum-post eviction", async () => {
  const queryClient = new QueryClient()
  const registry = createCommunityDbRegistry(queryClient, "viewer")
  await registry.preload()
  const unregister = registerCommunityDbRegistry(registry)
  ingestServerDetail(registry, serverDirectoryFixture({
    id: "server", name: "Server", discriminator: "0001", description: "",
    icon: null, ownerId: "viewer",
    categories: [{
      id: "cat", name: "General",
      channels: [
        { id: "channel", name: "chat", active: false, unread: false },
        { id: "forum", name: "forum", active: false, unread: false, type: "forum" },
      ],
    }],
  }))
  projectCommunityWsEventToDb(queryClient, {
    type: "community:channel.child_create", parentChannelId: "forum", parentMessageId: "opener",
    channel: channelResourceFixture({ id: "thread", serverId: "server", parentChannelId: "forum", parentMessageId: "opener", name: "Thread", type: "thread", createdAt: "2026-09-25T00:00:00.000Z" }),
  } as CommunityWsEvent)
  retireCommunityChannelReading(registry, "channel", { reason: "read-denied", serverId: "server" })
  expect(registry.collections.channels.get("channel")).toBeUndefined()

  applyForumPostUnitClientEffects(queryClient, {
    serverId: "server", forumChannelId: "forum", childChannelId: "thread",
    openerMessageId: "opener",
  })
  expect(registry.collections.channels.get("thread")).toBeUndefined()

  unregister()
  await registry.cleanup()
})

function seedThreads(serverId: string, parentId: string, children: string[], shape: "text" | "forum") {
  if (shape === "text") {
    const data: ThreadsResponse = {
      serverId,
      parentChannelId: parentId,
      parentType: "text",
      threads: children.map((id) => ({
        id, name: id, messageCount: 1, lastMessageAt: "2026-09-06T00:00:00Z",
        parent: { authorName: "Author", text: "Opener" },
        parentSeq: 1, openerMessageId: `opener_${id}`,
      })),
    }
    capturedQueryClient.setQueryData(communityKeys.threads(parentId), data)
  } else {
    const pages: ForumFeedPage[] = children.map(id => ({ serverId, parentType: "forum",
      threads: [{ id, openerMessageId: `opener_${id}`, participantIds: [] }], hasMore: true, nextCursor: id,
    }))
    capturedQueryClient.setQueryData(communityKeys.forumFeed(parentId, null), {
      pages, pageParams: children.map((_, index) => index === 0 ? null : children[index - 1]),
    })
  }
}

const preview = {
  notFound: false,
  anchorId: "sensitive_message",
  messages: [{ id: "sensitive_message", content: "Private preview", reactions: [{ emoji: "👍", count: 1 }] }],
}

const controls: CommunityWsEvent[] = [
  { type: "community:channel.membership.change", serverId: "server", channelId: "parent", userId: "u_me", relation: "access", present: false },
  { type: "community:channel.delete", serverId: "server", channelId: "parent" },
  { type: "community:member.leave", serverId: "server", userId: "u_me" },
  { type: "community:server.delete", serverId: "server" },
]

describe.each(["text", "forum"] as const)("%s canonical thread scope eviction", (shape) => {
  it.each(controls)("evicts preview-only descendants on $type and rejects a late preview response", async (event) => {
    await mountHook({ viewerUserId: "u_me" })
    const parentControl = "channelId" in event
    if (parentControl) {
      await seedCanonicalThread("server", "parent", shape, "active_child")
    }
    seedThreads("server", "parent", ["active_child", "preview_child"], shape)
    seedThreads("server", "other_parent", ["other_child"], shape)
    seedThreads("other_server", "foreign_parent", ["foreign_child"], shape)
    const contextKey = communityKeys.messageContext("channel", "preview_child", 1)
    const pendingKey = communityKeys.messageContext("channel", "preview_child", 2)
    const otherKey = communityKeys.messageContext("channel", "other_child", 1)
    const foreignKey = communityKeys.messageContext("channel", "foreign_child", 1)
    const dmKey = communityKeys.messageContext("dm", "other_dm", 1)
    for (const key of [contextKey, otherKey, foreignKey, dmKey]) capturedQueryClient.setQueryData(key, preview)
    capturedQueryClient.setQueryData(communityKeys.channelMessages("preview_child"), { pages: [{ messages: preview.messages }] })
    capturedQueryClient.setQueryData(communityKeys.pins("preview_child"), { pins: preview.messages })
    capturedQueryClient.setQueryData(communityKeys.reactionDetails("sensitive_message"), {
      scope: { channelId: "preview_child", serverId: "server" }, actors: [{ id: "author" }],
    })
    let release!: (value: typeof preview) => void
    let requestSignal!: AbortSignal
    const pending = capturedQueryClient.query({
      queryKey: pendingKey,
      queryFn: ({ signal }) => {
        requestSignal = signal
        return new Promise<typeof preview>((resolve) => { release = resolve })
      },
    }).catch(() => undefined)
    expect(capturedQueryClient.getQueryState(communityKeys.channelMeta("server", "preview_child"))).toBeUndefined()
    expect(getCapturedRuntime().ws.get().channelAccessScopes.has("preview_child")).toBe(false)
    const apiCalls = getCommunityApiFetchMock().mock.calls.length
    const retireDisk = vi.spyOn(getCommunityDbRegistry(capturedQueryClient)!, "retireReadingDisk")

    capturedOnMessage!(currentCommunityEventFixture(event))

    expect(capturedQueryClient.getQueryState(contextKey)).toBeUndefined()
    expect(capturedQueryClient.getQueryState(pendingKey)).toBeUndefined()
    expect(capturedQueryClient.getQueryState(communityKeys.channelMessages("preview_child"))).toBeUndefined()
    expect(capturedQueryClient.getQueryState(communityKeys.pins("preview_child"))).toBeUndefined()
    expect(capturedQueryClient.getQueryState(communityKeys.reactionDetails("sensitive_message"))).toBeUndefined()
    expect(capturedQueryClient.getQueriesData({ queryKey: communityKeys.threads("parent") })).toEqual([])
    expect(requestSignal.aborted).toBe(true)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("preview_child", "server")).toBe(true)
    expect(capturedQueryClient.getQueryData(otherKey)).toEqual(parentControl ? preview : undefined)
    expect(capturedQueryClient.getQueryData(foreignKey)).toEqual(preview)
    expect(capturedQueryClient.getQueryData(dmKey)).toEqual(preview)
    expect(getCommunityApiFetchMock()).toHaveBeenCalledTimes(apiCalls)
    expect(retireDisk).toHaveBeenCalledTimes(1)
    expect(new Set(retireDisk.mock.calls[0]![0])).toContain("preview_child")

    release(preview)
    await pending
    await Promise.resolve()
    expect(capturedQueryClient.getQueryState(contextKey)).toBeUndefined()
    expect(capturedQueryClient.getQueryState(pendingKey)).toBeUndefined()
  })
})

it("cancels an unresolved parent thread list before its child rows can arrive", async () => {
  await mountHook({ viewerUserId: "u_me" })
  const key = communityKeys.threads("parent")
  let release!: (value: ThreadsResponse) => void
  let requestSignal!: AbortSignal
  const pending = capturedQueryClient.query({
    queryKey: key,
    queryFn: ({ signal }) => {
      requestSignal = signal
      return new Promise<ThreadsResponse>((resolve) => { release = resolve })
    },
  }).catch(() => undefined)

  capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.delete", serverId: "server", channelId: "parent" }))

  expect(requestSignal.aborted).toBe(true)
  expect(capturedQueryClient.getQueryState(key)).toBeUndefined()
  release({ serverId: "server", parentChannelId: "parent", parentType: "text", threads: [] })
  await pending
  expect(capturedQueryClient.getQueryState(key)).toBeUndefined()
})

it("preserves readable previews when leaving only a thread's notify membership", async () => {
  await mountHook({ viewerUserId: "u_me" })
  seedThreads("server", "parent", ["preview_child"], "text")
  capturedQueryClient.setQueryData(communityKeys.channelMeta("server", "preview_child"), {
    id: "preview_child", type: "thread", parentChannelId: "parent",
    verifiedEpoch: getCapturedRuntime().ws.get().accessEpoch,
  })
  const key = communityKeys.messageContext("channel", "preview_child", 1)
  capturedQueryClient.setQueryData(key, preview)

  capturedOnMessage!(currentCommunityEventFixture({
    type: "community:channel.membership.change", serverId: "server", channelId: "preview_child", userId: "u_me", relation: "notify", present: false,
  }))

  expect(capturedQueryClient.getQueryData(key)).toEqual(preview)
  expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("preview_child", "server")).toBe(false)
})
