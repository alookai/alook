import { messageResourceFixture, forumFeedScenarioFixture, channelResourceFixture } from "@/test/community-resource-fixtures"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createElement, type PropsWithChildren } from "react"
import { type QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, waitFor } from "@/test/react-dom-harness"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { getCanonicalCommunityMessages, getCanonicalCommunityChannels, patchCanonicalCommunityChannel, patchCanonicalCommunityMessage } from "@/lib/community-db/sync"
import { forumFeedWindow, normalizeThreadResources, type ForumFeedTransportPage } from "@/lib/community/channels/forum-feed-window"
import { CONVERSATION_READ_TIMEOUT_MS } from "@/lib/community/navigation/conversation-read"
import { communityKeys } from "@/lib/query-keys"
import { forumConversationEntryFixture } from "@/test/conversation-entry-fixtures"
import { conversationEntryOptions, publishConversationEntry } from "@/lib/community/navigation/conversation-entry"
import { presentCanonicalMessage } from "@/lib/community/messages/message-wire"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"

const apiFetchMock = vi.fn()
const useForumTagsMock = vi.fn((..._args: unknown[]) => ({
  data: { tags: ["bug"] },
  isSuccess: true,
}))
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))
vi.mock("./use-channel-panels", () => ({
  useForumTags: (...args: unknown[]) => useForumTagsMock(...args),
}))

import {
  forumFeedPageQueryFn,
  mapForumFeedPages,
  removeForumPostFromFeed,
  useForumFeed,
} from "./use-forum-feed"

let client: QueryClient
beforeEach(async () => { client = (await createCommunityQueryOwner()).client; apiFetchMock.mockReset() })

async function projectPages(pages: ForumFeedTransportPage[], canonical?: ReadonlyMap<string, never>) {
  apiFetchMock.mockReset()
  for (const page of pages) apiFetchMock.mockResolvedValueOnce(page)
  const data = await client.infiniteQuery({ queryKey: communityKeys.forumFeed("forum_1", null), queryFn: forumFeedPageQueryFn("forum_1", null, client), initialPageParam: null as string | null, getNextPageParam: (last) => last.hasMore ? last.nextCursor : undefined, pages: pages.length })
  const registry = getCommunityDbRegistry(client)!
  return mapForumFeedPages(
    data.pages,
    canonical ?? new Map(getCanonicalCommunityMessages(client).map((row) => [row.id, presentCanonicalMessage(row)])),
    new Map(getCanonicalCommunityChannels(client).map((row) => [row.id, row])),
    new Map([...registry.collections.profiles.values()].map((row) => [row.id, row])),
  )
}

const emptyIncluded = {
  parentMessages: [],
  firstMessages: [],
  tags: [],
  participants: [],
}

describe("forumFeedPageQueryFn", () => {
  it.each(["deadline", "cancellation"])("retires a hanging feed on %s without late profiles or canonical writes", async (reason) => {
    let release!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const controller = new AbortController()
    vi.useFakeTimers()
    try {
      const result = forumFeedPageQueryFn("forum_1", null, client)({ pageParam: null, signal: controller.signal })
      const rejected = expect(result).rejects.toMatchObject({ name: reason === "deadline" ? "ConversationReadTimeoutError" : "AbortError" })
      await vi.waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
      if (reason === "deadline") await vi.advanceTimersByTimeAsync(CONVERSATION_READ_TIMEOUT_MS)
      else controller.abort(new DOMException("Retired", "AbortError"))
      await rejected
      expect(apiFetchMock.mock.calls[0]![1].signal.aborted).toBe(true)
      release(forumFeedScenarioFixture("forum_1", { serverId: "server_1", parentType: "forum", threads: [], included: { ...emptyIncluded, parentMessages: [{ id: "late-opener", channelId: "forum_1", seq: 1, content: "late", authorId: "late-author", authorName: "Late", authorImage: null, authorAvatarVersion: 1 }] }, hasMore: false }))
      await Promise.resolve()
      await Promise.resolve()
      expect(getCanonicalCommunityMessages(client)).toEqual([])
      expect(getCommunityDbRegistry(client)!.collections.profiles.get("late-author")).toBeUndefined()
      apiFetchMock.mockResolvedValueOnce(forumFeedScenarioFixture("forum_1", { serverId: "server_1", parentType: "forum", threads: [], included: emptyIncluded, hasMore: false }))
      await expect(forumFeedPageQueryFn("forum_1", null, client)({ pageParam: null })).resolves.toMatchObject({ threads: [], hasMore: false })
    } finally { vi.useRealTimers() }
  })

  it("includes feed collection preloads in the deadline", async () => {
    let release!: () => void
    vi.spyOn(getCommunityDbRegistry(client)!.collections.messages, "preload").mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    vi.useFakeTimers()
    try {
      const result = forumFeedPageQueryFn("forum_1", null, client)({ pageParam: null })
      const rejected = expect(result).rejects.toMatchObject({ name: "ConversationReadTimeoutError" })
      await vi.advanceTimersByTimeAsync(CONVERSATION_READ_TIMEOUT_MS)
      await rejected
      release()
      await Promise.resolve()
      expect(apiFetchMock).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  beforeEach(() => {
    apiFetchMock.mockReset()


  })

  it("requests the canonical created-order collection with includes, tag, and cursor", async () => {
    apiFetchMock.mockResolvedValue(forumFeedScenarioFixture("forum_one", { serverId: "server_1", parentType: "forum", threads: [], included: emptyIncluded, hasMore: false }))
    await forumFeedPageQueryFn("forum_one", "bug", client)({ pageParam: "opaque cursor" })

    const url = apiFetchMock.mock.calls[0]![0] as string
    expect(url).toContain("/api/community/channels/forum_one/threads?")
    const params = new URL(url, "http://localhost").searchParams
    expect(params.get("order")).toBe("createdAt")
    expect(params.get("include")).toBe("parentMessage,firstMessage,tags,participants")
    expect(params.get("tag")).toBe("bug")
    expect(params.get("cursor")).toBe("opaque cursor")
  })

  it("omits empty tag and cursor strings instead of serializing ?tag=", async () => {
    apiFetchMock.mockResolvedValue(
      forumFeedScenarioFixture("forum_one", {
        serverId: "server_1", parentType: "forum", threads: [], included: emptyIncluded, hasMore: false,
      }),
    )
    await forumFeedPageQueryFn("forum_one", "", client)({ pageParam: "" })

    const params = new URL(apiFetchMock.mock.calls[0]![0] as string, "http://localhost").searchParams
    expect(params.has("tag")).toBe(false)
    expect(params.has("cursor")).toBe(false)
  })

  it.each([false, true])("publishes the archive feed with archived=%s", async (archived) => {
    apiFetchMock.mockResolvedValue(forumFeedScenarioFixture("forum_one", {
      serverId: "server_1", parentType: "forum",
      threads: [{ id: "archived-post", archived, name: "Post", creatorId: "author", messageCount: 1,
        parentMessageId: "opener", lastMessageAt: null, createdAt: "2026-10-04T00:00:00Z" }],
      included: { ...emptyIncluded, tags: [{ messageId: "opener", tag: "archived" }] },
      hasMore: false,
    }))
    await forumFeedPageQueryFn("forum_one", "archived", client)({ pageParam: null })

    const url = apiFetchMock.mock.calls[0]![0] as string
    expect(new URL(url, "http://localhost").searchParams.get("tag")).toBe("archived")
    expect(getCanonicalCommunityChannels(client).find((row) => row.id === "archived-post")).toMatchObject({ archived, tags: ["archived"] })
  })

  it("passes the query abort signal through to the request", async () => {
    apiFetchMock.mockResolvedValue(forumFeedScenarioFixture("forum_one", { serverId: "server_1", parentType: "forum", threads: [], included: emptyIncluded, hasMore: false }))
    const controller = new AbortController()

    await forumFeedPageQueryFn("forum_one", null, client)({
      pageParam: null,
      signal: controller.signal,
    })

    expect(apiFetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/community/channels/forum_one/threads?"),
      expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
    )
  })

  it("publishes included full profiles for fresh opener and first-message reply authors without participants", async () => {
    const feed = forumConversationEntryFixture("forum_one", "server_1").forumFeed!
    const profiles = ["opener-author", "first-author", "reply-author"].map(id => ({ id, name: id, discriminator: "0042", avatar: null, avatarVersion: 1 }))
    const messages = [messageResourceFixture({ id: "m1", channelId: "forum_one", authorId: "opener-author" }),
      messageResourceFixture({ id: "first-t1", channelId: "t1", authorId: "first-author", replyToId: "previous", replyTo: { id: "previous", authorId: "reply-author", authorName: "reply-author" } })]
    apiFetchMock.mockResolvedValue({ ...feed, included: { ...feed.included, profiles, messages } })
    await forumFeedPageQueryFn("forum_one", null, client)({ pageParam: null })
    for (const profile of profiles) expect(getCommunityDbRegistry(client)!.collections.profiles.get(profile.id)).toMatchObject(profile)
  })

  it("publishes an opener's reply target without adding a post or requesting it per row", async () => {
    const feed = forumConversationEntryFixture("forum_one", "server_1").forumFeed!
    const target = messageResourceFixture({ id: "old-target", channelId: "forum_one", authorId: "target-author", content: "**Target** ||private||" })
    const opener = { ...feed.included.messages[0], replyToId: target.id, replyTo: { id: target.id, authorId: target.authorId, authorName: "Target author" } }
    const profiles = [...feed.included.profiles, { id: target.authorId, name: "Target author", discriminator: "0042", avatar: null, avatarVersion: 1 }]
    apiFetchMock.mockResolvedValue({ ...feed, included: { ...feed.included, messages: [target, opener, ...feed.included.messages.filter(message => message.id !== opener.id)], profiles } })
    const page = await forumFeedPageQueryFn("forum_one", null, client)({ pageParam: null })
    expect(page.threads.map(thread => thread.id)).toEqual(["t1"])
    expect(page.threads[0].openerMessageId).toBe(opener.id)
    expect(getCommunityDbRegistry(client)!.collections.messages.get(target.id)?.content).toBe(target.content)
    expect(getCommunityDbRegistry(client)!.collections.profiles.get(target.authorId)?.name).toBe("Target author")
    expect(apiFetchMock).toHaveBeenCalledOnce()
  })

  it("seeds opener and participant profiles while returning only the ID window", async () => {
    const page = forumFeedScenarioFixture("forum_one", {
      serverId: "server_1", parentType: "forum",
      threads: [{
        id: "thread_1",
        name: "post",
        creatorId: "author_1",
        messageCount: 1,
        parentMessageId: "m1",
        lastMessageAt: null,
        createdAt: "",
      }],
      included: {
        parentMessages: [{
          id: "m1",
          channelId: "forum_one",
          seq: 1,
          content: "post",
          authorId: "author_1",
          authorName: "Alice",
          authorImage: null,
          authorAvatarVersion: 2,
        }],
        firstMessages: [],
        tags: [],
        participants: [
          { channelId: "thread_1", userId: "participant_1", userName: "Bob", userImage: "bob.png", userAvatarVersion: 3 },
          { channelId: "thread_1", userId: "participant_2", userName: null, userImage: null, userAvatarVersion: 0 },
        ],
      },
      hasMore: false,
    })
    apiFetchMock.mockResolvedValue(page)

    const result = await forumFeedPageQueryFn("forum_one", null, client)({ pageParam: null })

    expect(result).toEqual(forumFeedWindow(normalizeThreadResources("forum_one", page)))
    const profiles = getCommunityDbRegistry(client)!.collections.profiles
    expect(profiles.get("author_1")).toMatchObject({ name: "Alice", avatarVersion: 2 })
    expect(profiles.get("participant_1")).toMatchObject({ name: "Bob", avatar: "bob.png", avatarVersion: 3 })
    expect(profiles.get("participant_2")).toMatchObject({ avatarVersion: 0 })
  })
})

describe("mapForumFeedPages", () => {
  it("retains full forum preview, empty activity and zero opener sequence", async () => {
    const preview = "preview".repeat(30)
    const result = await projectPages([forumFeedScenarioFixture("forum_1", {
      serverId: "server_1", parentType: "forum", hasMore: false,
      threads: [{
        id: "post",
        name: "Fallback",
        creatorId: "u1",
        messageCount: 0,
        parentMessageId: "opener",
        lastMessageAt: null,
        createdAt: "created",
      }],
      included: { ...emptyIncluded, parentMessages: [{ id: "opener", channelId: "forum_1", seq: 0, content: "   ", authorId: "u1", authorName: "A", authorImage: null, authorAvatarVersion: 0 }], firstMessages: [{ channelId: "post", content: preview }] },
    })])
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ name: "Fallback", messageCount: 0, lastMessageAt: "", parent: { authorId: "u1", authorName: "A", text: preview }, parentSeq: 0, openerMessageId: "opener", preview })
    const updatedPreview = "updated preview".repeat(30)
    const firstId = getCommunityDbRegistry(client)!.collections.channels.get("post")!.firstMessageId!
    patchCanonicalCommunityMessage(client, firstId, (row) => ({ ...row, content: updatedPreview }))
    const registry = getCommunityDbRegistry(client)!
    const projected = mapForumFeedPages(
      [{
        serverId: "server_1",
        parentType: "forum",
        threads: [{ id: "post", openerMessageId: "opener", participantIds: [] }],
        hasMore: false,
      }],
      new Map(getCanonicalCommunityMessages(client).map((row) => [row.id, presentCanonicalMessage(row)])),
      new Map(getCanonicalCommunityChannels(client).map((row) => [row.id, row])),
      new Map([...registry.collections.profiles.values()].map((row) => [row.id, row])),
    )
    expect(projected[0]).toMatchObject({ lastMessageAt: "", parent: { text: updatedPreview }, preview: updatedPreview, parentSeq: 0 })
  })
  it("keeps one operation baseline across pages and excludes duplicate profile publications", async () => {
    const registry = getCommunityDbRegistry(client)!
    const page = (id: string, name: string, more: boolean): ForumFeedTransportPage => (forumFeedScenarioFixture("forum_1", {
      serverId: "server_1", parentType: "forum", hasMore: more, ...(more ? { nextCursor: "next" } : {}),
      threads: [{
        id,
        name: id,
        creatorId: "author",
        messageCount: 1,
        parentMessageId: `opener_${id}`,
        createdAt: "2026-08-08T00:00:00.000Z",
        lastMessageAt: null,
      }],
      included: { parentMessages: [{ id: `opener_${id}`, channelId: "forum_1", seq: 1, content: id, authorId: "author", authorName: name, authorImage: null, authorAvatarVersion: 0 }], firstMessages: [], tags: [], participants: [{ channelId: id, userId: "author", userName: name, userImage: null, userAvatarVersion: 0 }] },
    }))
    let release!: (value: ForumFeedTransportPage) => void
    apiFetchMock.mockResolvedValueOnce(page("first", "Initial", true)).mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const request = client.infiniteQuery({ queryKey: communityKeys.forumFeed("forum_1", null), queryFn: forumFeedPageQueryFn("forum_1", null, client), initialPageParam: null as string | null, getNextPageParam: (last) => last.hasMore ? last.nextCursor : undefined, pages: 2 })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    writeCommunityProfilePatches([{ id: "author", identityAbout: { name: "Newer WS" } }], registry, { event: true })
    const next = page("second", "Old later page", false), duplicate = page("first", "Old duplicate", false)
    release({ ...next, threads: [...next.threads, ...duplicate.threads], included: { messages: [...next.included.messages, ...duplicate.included.messages], members: [...next.included.members, ...duplicate.included.members],
      profiles: [...new Map([...next.included.profiles, ...duplicate.included.profiles].map(profile => [profile.id, profile])).values()],
      tags: [...next.included.tags, ...duplicate.included.tags], participantCounts: [...next.included.participantCounts, ...duplicate.included.participantCounts] } })
    const result = await request
    expect(registry.collections.profiles.get("author")?.name).toBe("Newer WS")
    expect(result.pages).toHaveLength(2)
    expect(result.pageParams).toEqual([null, "next"])
    expect(registry.collections.channels.get("first")?.messageCount).toBe(1)
  })
  it("removes a post and every included row owned by its opener/child unit", () => {
    const thread = (id: string, parentMessageId: string) => ({
      id,
      name: id,
      creatorId: "creator",
      messageCount: 1,
      parentMessageId,
      lastMessageAt: null,
      createdAt: "2026-08-23T00:00:00.000Z",
      activityAt: "2026-08-23T00:00:00.000Z",
    })
    const data = {
      pages: [forumFeedScenarioFixture("forum_1", {
        serverId: "server_1",
        parentType: "forum",
        threads: [thread("delete", "m_delete"), thread("keep", "m_keep")],
        included: {
          parentMessages: [
            { id: "m_delete", channelId: "forum_1", seq: 1, content: "delete", authorId: "u", authorName: "U", authorImage: null, authorAvatarVersion: 0 },
            { id: "m_keep", channelId: "forum_1", seq: 2, content: "keep", authorId: "u", authorName: "U", authorImage: null, authorAvatarVersion: 0 },
          ],
          firstMessages: [{ channelId: "delete", content: "delete" }, { channelId: "keep", content: "keep" }],
          tags: [{ messageId: "m_delete", tag: "delete" }, { messageId: "m_keep", tag: "keep" }],
          participants: [
            { channelId: "delete", userId: "u", userName: "U", userImage: null, userAvatarVersion: 0 },
            { channelId: "keep", userId: "u", userName: "U", userImage: null, userAvatarVersion: 0 },
          ],
        },
        hasMore: false,
      })],
      pageParams: [null],
    }

    const windows = { ...data, pages: data.pages.map((page) => forumFeedWindow(normalizeThreadResources("forum_1", page))) }
    const projected = removeForumPostFromFeed(windows, "delete", "m_delete")!

    expect(projected.pages[0].threads.map((row) => row.id)).toEqual(["keep"])
    expect(projected.pages[0].threads).toEqual([{ id: "keep", openerMessageId: "m_keep", participantIds: ["u"] }])
    expect(projected.pages[0]).not.toHaveProperty("included")
    expect(projected.pageParams).toEqual([null])
  })

  it("joins included resources, deduplicates pages, and keeps newest-created first", async () => {
    const pages: ForumFeedTransportPage[] = [
      forumFeedScenarioFixture("forum_1", {
        serverId: "server_1",
        parentType: "forum",
        threads: [
          {
            id: "t2",
            name: "fallback two",
            creatorId: "creator_2",
            messageCount: 2,
            parentMessageId: "m2",
            lastMessageAt: "2026-08-08T02:00:00.000Z",
            createdAt: "2026-08-08T00:00:00.000Z",
          },
          {
            id: "t1",
            name: "fallback one",
            creatorId: "creator_1",
            messageCount: 1,
            parentMessageId: "m1",
            lastMessageAt: null,
            createdAt: "2026-08-08T01:00:00.000Z",
          },
        ],
        included: {
          parentMessages: [
            { id: "m1", channelId: "forum_1", seq: 41, content: "", authorId: "creator_1", authorName: "Creator", authorImage: null, authorAvatarVersion: 0 },
            { id: "m2", channelId: "forum_1", seq: 42, content: "  Opener title  ", authorId: "u2", authorName: "Alice", authorImage: null, authorAvatarVersion: 0, createdAt: "2026-08-08T00:15:00.000Z" },
          ],
          firstMessages: [{ channelId: "t2", content: "First reply preview" }],
          tags: [{ messageId: "m2", tag: "bug" }, { messageId: "m2", tag: "help" }],
          participants: [
            { channelId: "t2", userId: "u2", userName: "Alice", userImage: null, userAvatarVersion: 0, participantCount: 7 },
            { channelId: "t2", userId: "u3", userName: "Bob", userImage: "bob.png", userAvatarVersion: 0, participantCount: 7 },
          ],
        },
        hasMore: true,
        nextCursor: "next",
      }),
      forumFeedScenarioFixture("forum_1", {
        serverId: "server_1",
        parentType: "forum",
        threads: [
          {
            id: "t2",
            name: "duplicate",
            creatorId: "duplicate",
            messageCount: 99,
            parentMessageId: "m2",
            lastMessageAt: null,
            createdAt: "2026-08-07T00:00:00.000Z",
          },
        ],
        included: { ...emptyIncluded,
          parentMessages: [{ id: "m2", channelId: "forum_1", seq: 42, content: "duplicate title", authorId: "u2", authorName: "Duplicate Alice", authorImage: null, authorAvatarVersion: 0 }],
          participants: [{ channelId: "t2", userId: "u3", userName: "Duplicate Bob", userImage: "duplicate.png", userAvatarVersion: 0 }],
        },
        hasMore: false,
      }),
    ]

    const result = await projectPages(pages)
    expect(result.map((thread) => thread.id)).toEqual(["t1", "t2"])
    expect(result[1]).toMatchObject({
      name: "  Opener title  ",
      parentSeq: 42,
      openerCreatedAt: "2026-08-08T00:15:00.000Z",
      authorId: "u2",
      authorAvatar: "A",
      preview: "First reply preview",
      parent: { authorName: "Alice", text: "First reply preview" },
      tags: ["bug", "help"],
      participantCount: 7,
      participants: [
        { id: "u2", name: "Alice", avatar: "A" },
        { id: "u3", name: "Bob", avatar: "bob.png" },
      ],
    })
    expect(result[0]).toMatchObject({
      name: "fallback one",
      authorId: "creator_1",
      preview: "",
      tags: [],
      participantCount: 0,
    })
  })

  it("projects a canonical opener without reviving transport message fields", async () => {
    const pages: ForumFeedTransportPage[] = [forumFeedScenarioFixture("forum_1", {
      serverId: "server_1",
      parentType: "forum",
      threads: [{
        id: "post-1",
        name: "transport title",
        creatorId: "transport-author",
        messageCount: 1,
        parentMessageId: "opener-1",
        lastMessageAt: null,
        createdAt: "2026-08-08T00:00:00.000Z",
      }],
      included: {
        parentMessages: [{
          id: "opener-1",
          channelId: "forum_1",
          seq: 7,
          content: "transport content",
          authorId: "transport-author",
          authorName: "Transport",
          authorImage: "/transport.png",
          authorAvatarVersion: 4,
          createdAt: "2026-08-08T00:00:00.000Z",
        }],
        firstMessages: [{ channelId: "post-1", content: "transport preview" }],
        tags: [],
        participants: [],
      },
      hasMore: false,
    })]
    const canonical = new Map([[
      "opener-1",
      {
        id: "opener-1",
        type: "chat",
        content: "canonical content",
        authorId: undefined,
        authorName: "Canonical",
        authorAvatar: undefined,
        authorAvatarVersion: undefined,
        createdAt: undefined,
        seq: undefined,
      } as never,
    ]])

    const result = await projectPages(pages, canonical)
    expect(result).toEqual([
      expect.objectContaining({
        name: "canonical content",
        authorId: "transport-author",
        authorAvatarVersion: 0,
        preview: "",
        parent: { authorName: "Canonical", text: "" },
      }),
    ])
    expect(result[0]).not.toHaveProperty("openerCreatedAt")
    expect(result[0]).not.toHaveProperty("parentSeq")
  })

  it("keeps personal pins above ordinary posts as older pages arrive", async () => {
    const pinnedAt = "2026-08-10T12:00:00.000Z"
    const threads = [
      { id: "pin-Z", createdAt: "2026-08-03T00:00:00.000Z", pinnedAt },
      { id: "pin-a", createdAt: "2026-08-02T00:00:00.000Z", pinnedAt },
      { id: "pin-1", createdAt: "2026-08-01T00:00:00.000Z", pinnedAt: "2026-08-11T12:00:00.000Z" },
      { id: "newer", createdAt: "2026-08-09T00:00:00.000Z" },
      { id: "older", createdAt: "2026-08-08T00:00:00.000Z", lastMessageAt: "2026-08-12T00:00:00.000Z" },
    ].map((thread, index) => ({ ...thread, parentMessageId: `opener-${index}` }))
    const pages = [threads.slice(0, 4), threads.slice(4)].map((rows, index) =>
      forumFeedScenarioFixture("forum_1", {
        serverId: "server_1",
        parentType: "forum",
        threads: rows,
        included: { parentMessages: rows.map((row) => ({ id: row.parentMessageId, content: row.id, seq: threads.indexOf(row) + 1 })) },
        hasMore: index === 0,
        nextCursor: index === 0 ? "next" : null,
      }),
    )

    expect((await projectPages(pages)).map((post) => post.id)).toEqual(["pin-1", "pin-a", "pin-Z", "newer", "older"])
  })

  it("matches SQLite BINARY id ordering for equal-created mixed-case nanoids", async () => {
    const expectedIds = [
      "kMRip4KDm4Ki2HU8vQ2qd",
      "bc02tEwQaazjdPwrMuNih",
      "XzKeKetmiRMJ16hwOrhSl",
      "3kY1MAppCm6RYM4IvnXPN",
    ]
    const threads = expectedIds.map((id) => ({
      id,
      name: id,
      creatorId: "creator",
      messageCount: 0,
      parentMessageId: "opener:" + id,
      lastMessageAt: null,
      createdAt: "2026-08-17T06:35:00.000Z",
      activityAt: "2026-08-17T06:35:00.000Z",
    }))
    const pages: ForumFeedTransportPage[] = [
      forumFeedScenarioFixture("forum_1", {
        serverId: "server_1",
        parentType: "forum",
        threads: threads.slice(2),
        included: { ...emptyIncluded, parentMessages: threads.slice(2).map((thread) => ({ id: thread.parentMessageId, channelId: "forum_1", seq: 1, content: "", authorId: "creator", authorName: "Creator", authorImage: null, authorAvatarVersion: 0 })) },
        hasMore: true, nextCursor: "next",
      }),
      forumFeedScenarioFixture("forum_1", {
        serverId: "server_1",
        parentType: "forum",
        threads: threads.slice(0, 2),
        included: { ...emptyIncluded, parentMessages: threads.slice(0, 2).map((thread) => ({ id: thread.parentMessageId, channelId: "forum_1", seq: 1, content: "", authorId: "creator", authorName: "Creator", authorImage: null, authorAvatarVersion: 0 })) },
        hasMore: false,
      }),
    ]

    expect((await projectPages(pages)).map((thread) => thread.id)).toEqual(expectedIds)
  })
})

describe("useForumFeed", () => {
  it("projects the cached page through the owning query client", async () => {
    const queryClient = client
    queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } })
    queryClient.setQueryData(communityKeys.forumFeed("forum_one", null), {
      pages: [forumFeedScenarioFixture("forum_1", {
        serverId: "server_one",
        parentType: "forum",
        threads: [],
        included: emptyIncluded,
        hasMore: false,
      })],
      pageParams: [null],
    })
    const target = { channelId: "forum_one", serverId: "server_one" }
    queryClient.setQueryData(conversationEntryOptions(queryClient, target).queryKey, await publishConversationEntry(queryClient, target, forumConversationEntryFixture("forum_one", "server_one", true), { token: captureCommunityLiveSnapshotToken(queryClient, "forum_one") }))
    function QueryWrapper({ children }: PropsWithChildren) {
      return createElement(QueryClientProvider, { client: queryClient }, children)
    }
    const rendered = renderHook(() => useForumFeed("server_one", "forum_one"), {
      wrapper: QueryWrapper,
    })

    expect(useForumTagsMock).toHaveBeenCalledWith("forum_one", true)
    expect(rendered.result.current.tag).toBe("All")
    expect(rendered.result.current.posts).toEqual([])
  })

  it("retains page 1 and viewer pins past 6 pages and refetches from pageParam null", async () => {
    const queryClient = client
    queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } })
    const makePage = (pageIndex: number, hasMore: boolean) => {
      const id = pageIndex === 0 ? "post-pinned" : `post-${pageIndex}`
      const openerId = `opener-${pageIndex}`
      const createdAt = `2026-08-0${9 - pageIndex}T00:00:00.000Z`
      return forumFeedScenarioFixture("forum_many", {
        serverId: "server_many",
        parentType: "forum",
        threads: [{
          id,
          name: id,
          creatorId: "author_1",
          messageCount: 1,
          parentMessageId: openerId,
          lastMessageAt: createdAt,
          createdAt,
          ...(pageIndex === 0 ? { pinnedAt: "2026-08-10T00:00:00.000Z" } : {}),
        }],
        included: {
          parentMessages: [{
            id: openerId,
            channelId: "forum_many",
            seq: pageIndex + 1,
            content: id,
            authorId: "author_1",
            authorName: "Alice",
            authorImage: null,
            authorAvatarVersion: 0,
          }],
          firstMessages: [{ channelId: id, content: `body ${id}` }],
          tags: [],
          participants: [{ channelId: id, userId: "author_1", userName: "Alice", userImage: null, userAvatarVersion: 0 }],
        },
        hasMore,
        nextCursor: hasMore ? `cursor-${pageIndex + 1}` : null,
      })
    }
    const target = { channelId: "forum_many", serverId: "server_many" }
    const entryFixture = { ...forumConversationEntryFixture("forum_many", "server_many", true), forumFeed: makePage(0, true) }
    queryClient.setQueryData(
      conversationEntryOptions(queryClient, target).queryKey,
      await publishConversationEntry(queryClient, target, entryFixture, {
        token: captureCommunityLiveSnapshotToken(queryClient, "forum_many"),
      }),
    )
    const requestedCursors: Array<string | null> = []
    apiFetchMock.mockImplementation((url: string) => {
      const cursor = new URL(url, "http://localhost").searchParams.get("cursor")
      requestedCursors.push(cursor)
      const index = cursor ? Number(cursor.replace("cursor-", "")) : 0
      return Promise.resolve(makePage(index, index < 7))
    })

    function QueryWrapper({ children }: PropsWithChildren) {
      return createElement(QueryClientProvider, { client: queryClient }, children)
    }
    const rendered = renderHook(() => useForumFeed("server_many", "forum_many"), {
      wrapper: QueryWrapper,
    })
    await waitFor(() => expect(rendered.result.current.posts.map((p) => p.id)).toEqual(["post-pinned"]))

    // Load 7 more pages (8 pages total > previous maxPages: 6).
    for (let step = 1; step <= 7; step++) {
      rendered.result.current.fetchOlder()
      await waitFor(() => expect(rendered.result.current.posts).toHaveLength(step + 1))
    }

    // Page 1 pinned post is never evicted and pageParams[0] stays null.
    expect(rendered.result.current.posts[0]).toMatchObject({ id: "post-pinned", pinnedAt: "2026-08-10T00:00:00.000Z" })
    expect(rendered.result.current.data?.pageParams[0]).toBeNull()
    expect(rendered.result.current.data?.pages).toHaveLength(8)

    // refetch() starts from cursor=null (page 1), not an evicted cursor.
    requestedCursors.length = 0
    await rendered.result.current.refetch()
    expect(requestedCursors[0]).toBeNull()
    rendered.unmount()
  })
})
