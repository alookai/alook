import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { useForumFeed } from "../use-forum-feed"
import { useForumTags } from "../use-channel-panels"
import { useForumPostCounts } from "../use-forum-post-counts"
import { useUpdatePostTags } from "./forum"
import {
  channelResourceFixture,
  messageResourceFixture,
  serverResourceFixture,
  fullResourceBundleFixture,
} from "@/test/community-resource-fixtures"
import { forumConversationEntryFixture } from "@/test/conversation-entry-fixtures"
import {
  captureCommunityLiveSnapshotToken,
  projectCommunityWsEventToDb,
  publishCommunityForumFeed,
  publishCommunityForumSidebar,
} from "@/lib/community-db/sync"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { forumFeedWindow, normalizeThreadResources, type ForumFeedTransportPage } from "@/lib/community/channels/forum-feed-window"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: api, toastApiError: vi.fn() }))

beforeEach(() => {
  api.mockReset()
  localStorage.clear()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function wireFeed(posts: Array<{ id: string; tags: string[] }>): ForumFeedTransportPage {
  const at = "2026-12-01T10:00:00.000Z"
  const channel = channelResourceFixture({ id: "forum_1", serverId: "server_1", type: "forum", name: "Forum" })
  return {
    contractVersion: BUSINESS_SCHEMA_VERSION,
    channelId: channel.id,
    channel,
    threads: posts.map((post, index) => channelResourceFixture({
      id: post.id,
      serverId: "server_1",
      type: "thread",
      parentChannelId: "forum_1",
      name: post.id,
      creatorId: `author_${post.id}`,
      messageCount: 1,
      parentMessageId: `opener_${post.id}`,
      createdAt: new Date(Date.UTC(2026, 11, 1, 10, 0, posts.length - index)).toISOString(),
      lastMessageAt: at,
    })),
    included: {
      messages: posts.flatMap((post, index) => [
        messageResourceFixture({ id: `opener_${post.id}`, channelId: "forum_1", seq: index + 1, content: post.id, authorId: `author_${post.id}`, authorName: post.id }),
        messageResourceFixture({ id: `first_${post.id}`, channelId: post.id, content: `body ${post.id}`, authorId: `author_${post.id}` }),
      ]),
      tags: posts.flatMap((post) => post.tags.map((tag) => ({ messageId: `opener_${post.id}`, tag }))),
      members: posts.map((post) => ({
        channelId: post.id,
        userId: "viewer",
        relation: "notify" as const,
        source: "spoke" as const,
        isCreator: false,
        role: "owner" as const,
        memberId: "member-server_1",
      })),
      profiles: [
        { id: "viewer", name: "Viewer", discriminator: "0001", avatar: null, avatarVersion: 0 },
        ...posts.map((post) => ({ id: `author_${post.id}`, name: post.id, discriminator: "0002", avatar: null, avatarVersion: 0 })),
      ],
      participantCounts: posts.map((post) => ({ channelId: post.id, count: 1 })),
    },
    page: { hasMore: false, nextCursor: null },
  }
}

async function setup(options?: {
  posts?: Array<{ id: string; tags: string[] }>
  initialCatalog?: string[]
  initialCount?: number
}) {
  const posts = options?.posts ?? [
    { id: "p1", tags: ["bug"] },
    { id: "p2", tags: ["bug"] },
  ]
  let backendTags = [...(options?.initialCatalog ?? ["bug"])]
  let backendCount = options?.initialCount ?? posts.filter((post) => !post.tags.includes("archived")).length
  const putQueue: Array<ReturnType<typeof deferred<{ tags: string[] }>>> = []

  const owner = await createCommunityQueryOwner()
  api.mockImplementation((path: string, init?: { method?: string }) => {
    if (init?.method === "PUT") {
      const next = deferred<{ tags: string[] }>()
      putQueue.push(next)
      return next.promise
    }
    if (path.endsWith("/messages/tags")) {
      return Promise.resolve({ tags: [...backendTags] })
    }
    if (path.endsWith("/forum-counts")) {
      return Promise.resolve({ serverId: "server_1", counts: { forum_1: backendCount } })
    }
    if (path.includes("/messages?entry=1")) {
      return Promise.resolve(forumConversationEntryFixture("forum_1", "server_1", false))
    }
    if (path.includes("/threads?")) {
      return Promise.resolve(wireFeed(posts))
    }
    throw new Error(`Unexpected apiFetch: ${path}`)
  })

  const page = wireFeed(posts)
  await act(async () => {
    projectCommunityWsEventToDb(owner.client, {
      type: "community:channel.create",
      serverId: "server_1",
      channel: {
        ...channelResourceFixture({ id: "forum_1", serverId: "server_1", name: "Forum", type: "forum", createdAt: "2026-12-01T00:00:00.000Z" }),
        type: "forum",
      },
    })
    const token = captureCommunityLiveSnapshotToken(owner.client)
    await publishCommunityForumSidebar(owner.client, {
      serverId: "server_1",
      resources: fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "server_1" })], [page.channel, ...page.threads], page.included.messages, page.included.profiles),
      channels: page.threads.map((row) => ({
        ...row,
        name: row.name!,
        unread: false,
        parentChannelId: "forum_1",
        type: "thread" as const,
        archived: false,
        activityAt: row.lastMessageAt ?? row.createdAt,
        participating: true,
      })),
      openers: page.included.messages.filter((message) => message.channelId === "forum_1"),
      proof: { token, signal: undefined },
    })
    await publishCommunityForumFeed(owner.client, "forum_1", normalizeThreadResources("forum_1", page), { token: captureCommunityLiveSnapshotToken(owner.client), signal: undefined })
    owner.client.setQueryData(communityKeys.forumFeed("forum_1", null), { pages: [forumFeedWindow(normalizeThreadResources("forum_1", page))], pageParams: [null] })
    owner.client.setQueryData(communityKeys.forumTags("forum_1"), { tags: [...backendTags], observed: true })
    owner.client.setQueryData(communityKeys.forumPostCounts("server_1"), { forum_1: backendCount })
  })

  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, retainOwner: true }, children)

  const view = renderHook(() => ({
    feed: useForumFeed("server_1", "forum_1"),
    catalog: useForumTags("forum_1", true),
    counts: useForumPostCounts("server_1", true),
    updateTags: useUpdatePostTags(),
  }), { wrapper })

  await waitFor(() => expect(view.result.current.counts.data?.forum_1).toBe(backendCount))
  return {
    ...owner,
    view,
    putQueue,
    setBackendCatalog: (tags: string[]) => { backendTags = [...tags] },
    setBackendCount: (count: number) => { backendCount = count },
  }
}

describe("Optimistic Forum tag chips and post counts", () => {
  it("optimistically adds archived tag and decrements post count on frame 0, then reconciles on settle", async () => {
    const h = await setup({ initialCatalog: ["bug"], initialCount: 3 })
    expect(h.view.result.current.feed.availableTags).toEqual(["bug"])
    expect(h.view.result.current.catalog.data?.tags).toEqual(["bug"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(3)

    let request!: Promise<unknown>
    act(() => {
      request = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p2",
        openerMessageId: "opener_p2",
        previousTags: ["bug"],
        tags: ["bug", "archived"],
      })
    })

    expect(h.view.result.current.feed.availableTags).toEqual(["archived", "bug"])
    expect(h.view.result.current.catalog.data?.tags).toEqual(["archived", "bug"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)

    await waitFor(() => expect(h.putQueue).toHaveLength(1))
    h.setBackendCatalog(["archived", "bug"])
    h.setBackendCount(2)
    await act(async () => {
      h.putQueue[0]!.resolve({ tags: ["bug", "archived"] })
      await request
    })

    expect(h.view.result.current.feed.availableTags).toEqual(["archived", "bug"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)
  })

  it("clamps optimistic archive count decrement at zero", async () => {
    const h = await setup({ initialCatalog: ["bug"], initialCount: 0 })
    let request!: Promise<unknown>
    act(() => {
      request = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p2",
        openerMessageId: "opener_p2",
        previousTags: ["bug"],
        tags: ["bug", "archived"],
      }).catch(() => undefined)
    })

    expect(h.view.result.current.counts.data?.forum_1).toBe(0)
    await waitFor(() => expect(h.putQueue).toHaveLength(1))
    await act(async () => {
      h.putQueue[0]!.reject(new Error("500"))
      await request
    })
    expect(h.view.result.current.counts.data?.forum_1).toBe(0)
  })

  it("optimistically increments count on unarchive and adds newly applied ordinary tags without dropping removed tags pre-ACK", async () => {
    const h = await setup({
      posts: [{ id: "p1", tags: ["bug"] }, { id: "p2", tags: ["bug", "archived"] }],
      initialCatalog: ["archived", "bug"],
      initialCount: 1,
    })

    let request!: Promise<unknown>
    act(() => {
      request = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p2",
        openerMessageId: "opener_p2",
        previousTags: ["bug", "archived"],
        tags: ["bug", "p0"],
      })
    })

    expect(h.view.result.current.feed.availableTags).toEqual(["archived", "bug", "p0"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)

    await waitFor(() => expect(h.putQueue).toHaveLength(1))
    h.setBackendCatalog(["bug", "p0"])
    h.setBackendCount(2)
    await act(async () => {
      h.putQueue[0]!.resolve({ tags: ["bug", "p0"] })
      await request
    })

    await waitFor(() => expect(h.view.result.current.feed.availableTags).toEqual(["bug", "p0"]))
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)
  })

  it("rolls back optimistic added tags and count delta when PUT fails", async () => {
    const h = await setup({ initialCatalog: ["bug"], initialCount: 3 })
    let request!: Promise<unknown>
    act(() => {
      request = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p2",
        openerMessageId: "opener_p2",
        previousTags: ["bug"],
        tags: ["bug", "archived", "p0"],
      }).catch(() => undefined)
    })

    expect(h.view.result.current.feed.availableTags).toEqual(["archived", "bug", "p0"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)

    await waitFor(() => expect(h.putQueue).toHaveLength(1))
    await act(async () => {
      h.putQueue[0]!.reject(new Error("403"))
      await request
    })

    expect(h.view.result.current.feed.availableTags).toEqual(["bug"])
    expect(h.view.result.current.catalog.data?.tags).toEqual(["bug"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(3)
  })

  it("handles superseding commands on the same thread and rolls back cleanly when both fail", async () => {
    const h = await setup({ initialCatalog: ["bug"], initialCount: 3 })
    let first!: Promise<unknown>
    let second!: Promise<unknown>

    act(() => {
      first = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p2",
        openerMessageId: "opener_p2",
        previousTags: ["bug"],
        tags: ["bug", "archived"],
      }).catch(() => undefined)
    })
    expect(h.view.result.current.feed.availableTags).toEqual(["archived", "bug"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)
    await waitFor(() => expect(h.putQueue).toHaveLength(1))

    act(() => {
      second = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p2",
        openerMessageId: "opener_p2",
        previousTags: ["bug", "archived"],
        tags: ["bug", "urgent"],
      }).catch(() => undefined)
    })
    expect(h.view.result.current.feed.availableTags).toEqual(["bug", "urgent"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(3)
    await waitFor(() => expect(h.putQueue).toHaveLength(2))

    await act(async () => {
      h.putQueue[0]!.reject(new Error("first failed"))
      await first
    })
    expect(h.view.result.current.feed.availableTags).toEqual(["bug", "urgent"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(3)

    await act(async () => {
      h.putQueue[1]!.reject(new Error("second failed"))
      await second
    })
    expect(h.view.result.current.feed.availableTags).toEqual(["bug"])
    expect(h.view.result.current.counts.data?.forum_1).toBe(3)
  })

  it("isolates concurrent thread archive deltas in the same forum when one fails", async () => {
    const h = await setup({ initialCatalog: ["bug"], initialCount: 3 })
    let req1!: Promise<unknown>
    let req2!: Promise<unknown>

    act(() => {
      req1 = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p1",
        openerMessageId: "opener_p1",
        previousTags: ["bug"],
        tags: ["bug", "archived"],
      }).catch(() => undefined)
      req2 = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p2",
        openerMessageId: "opener_p2",
        previousTags: ["bug"],
        tags: ["bug", "archived"],
      })
    })

    expect(h.view.result.current.counts.data?.forum_1).toBe(1)
    await waitFor(() => expect(h.putQueue).toHaveLength(2))

    await act(async () => {
      h.putQueue[0]!.reject(new Error("p1 denied"))
      await req1
    })
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)

    h.setBackendCatalog(["archived", "bug"])
    h.setBackendCount(2)
    await act(async () => {
      h.putQueue[1]!.resolve({ tags: ["bug", "archived"] })
      await req2
    })
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)
  })

  it("reconciles back to baseline when server returns an authoritative non-archived response", async () => {
    const h = await setup({ initialCatalog: ["bug"], initialCount: 3 })
    let request!: Promise<unknown>
    act(() => {
      request = h.view.result.current.updateTags.mutateAsync({
        serverId: "server_1",
        forumChannelId: "forum_1",
        threadId: "p2",
        openerMessageId: "opener_p2",
        previousTags: ["bug"],
        tags: ["bug", "archived"],
      })
    })
    expect(h.view.result.current.counts.data?.forum_1).toBe(2)
    expect(h.view.result.current.feed.availableTags).toEqual(["archived", "bug"])

    await waitFor(() => expect(h.putQueue).toHaveLength(1))
    await act(async () => {
      h.putQueue[0]!.resolve({ tags: ["bug"] })
      await request
    })
    expect(h.view.result.current.counts.data?.forum_1).toBe(3)
    expect(h.view.result.current.feed.availableTags).toEqual(["bug"])
  })
})
