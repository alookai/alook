import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { forumConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { messageSeedFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { installMessageScrollFixture, restoreMessageScrollFixture, resize } from "@/test/message-scroll-fixture"
import {
  activeObserversFor,
  getTrackedIntersectionObservers,
  installTrackingIntersectionObserver,
  intersect,
} from "@/test/intersection-observer-fixture"
import { communityKeys } from "@/lib/query-keys"
import { ingestMessages } from "@/lib/community-db/sync"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { READ_COORDINATOR_DEBOUNCE_MS } from "@/hooks/community/read-coordinator"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { useTimelineReadObserver } from "@/hooks/community/use-read-observer"
import type { ForumThread } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { useState } from "react"
import { ForumPostItem } from "./forum-post-item"
import { ForumPostList } from "./forum-post-list"
import { ForumSurface } from "./forum-surface"

const apiFetchMock = vi.hoisted(() => vi.fn())
const currentUser = vi.hoisted(() => ({ id: "viewer", name: "Viewer", avatar: "V" }))

vi.mock("@/lib/api/client", async (original) => ({
  ...(await original<typeof import("@/lib/api/client")>()),
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => currentUser,
}))
vi.mock("@/hooks/community/use-channel-panels", () => ({
  useForumTags: () => ({ data: { tags: [] }, isSuccess: true }),
}))
vi.mock("@/lib/community/ws/read-state-reconciliation", () => ({
  reconcileAccountReadState: vi.fn(() => Promise.resolve()),
}))
vi.mock("@/hooks/community/use-account-attention", () => ({
  reconcileAccountAttention: vi.fn(() => Promise.resolve()),
}))

function makeForumEntryWithPosts(posts: Array<{ threadId: string; openerId: string; seq: number; authorId: string; title: string }>, lastReadSeq: number, lastReadMessageId: string | null) {
  const base = forumConversationEntryFixture("forum-1", "s1", false)
  const templateThread = base.forumFeed!.threads[0]!
  const templateOpener = base.forumFeed!.included.messages[0]!
  base.readState = {
    channelId: "forum-1",
    lastReadMessageId,
    lastReadAt: lastReadMessageId ? "2026-10-01T00:00:01.000Z" : null,
    lastReadSeq,
  }
  base.readStateRevision = 10
  base.page = { ...base.page, latestSeq: Math.max(0, ...posts.map((post) => post.seq)) }
  base.forumFeed = {
    ...base.forumFeed!,
    threads: posts.map((post) => ({
      ...templateThread,
      id: post.threadId,
      parentMessageId: post.openerId,
      name: post.title,
      creatorId: post.authorId,
      createdAt: `2026-10-01T00:00:0${post.seq}.000Z`,
      lastMessageAt: `2026-10-01T00:00:0${post.seq}.000Z`,
    })),
    included: {
      ...base.forumFeed!.included,
      messages: posts.map((post) => ({
        ...templateOpener,
        id: post.openerId,
        channelId: "forum-1",
        seq: post.seq,
        authorId: post.authorId,
        content: post.title,
        createdAt: `2026-10-01T00:00:0${post.seq}.000Z`,
      })),
      profiles: [
        profileResourceFixture({ id: "peer", name: "Peer" }),
        profileResourceFixture({ id: "viewer", name: "Viewer" }),
      ],
    },
  }
  return base
}

async function seedForumAttention(
  owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>,
  openerId: string,
  seq: number,
  threadId: string,
) {
  await writeCommunityCollectionRows(owner.registry, "attentionScopes", [{
    scopeId: "forum-1",
    channelId: "forum-1",
    serverId: "s1",
    parentChannelId: null,
    ordinaryUnread: true,
    lastUnreadSeq: seq,
    lastAttentionSeq: seq,
    attentionCount: 1,
  }], (row) => row.scopeId)
  await writeCommunityCollectionRows(owner.registry, "attentionItems", [{
    id: `forum_post:${threadId}`,
    kind: "forum_post",
    sourceId: threadId,
    scopeId: "forum-1",
    messageId: openerId,
    actorUserId: null,
    createdAt: `2026-10-01T00:00:0${seq}.000Z`,
    childChannelId: threadId,
    openerSeq: seq,
    readTarget: { channelId: "forum-1", seq },
  }], (row) => row.id)
}

beforeEach(() => {
  installMessageScrollFixture()
  installTrackingIntersectionObserver()
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  apiFetchMock.mockReset()
  localStorage.clear()
})

afterEach(() => {
  restoreMessageScrollFixture()
})

describe("ForumSurface real read observer and Inbox sync", () => {
  it("observes posts after transitioning from loading state, sends PUT /read, and clears Inbox forum_post", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await seedForumAttention(owner, "opener-2", 2, "thread-2")
    const packet = makeForumEntryWithPosts(
      [
        { threadId: "thread-2", openerId: "opener-2", seq: 2, authorId: "peer", title: "Unread foreign post" },
        { threadId: "thread-1", openerId: "opener-1", seq: 1, authorId: "peer", title: "Older read post" },
      ],
      1,
      "opener-1",
    )
    let resolveEntry!: (value: typeof packet) => void
    const readCalls: Array<{ url: string; body: unknown }> = []
    apiFetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url.includes("/messages?entry=1")) {
        return new Promise((resolve) => { resolveEntry = resolve })
      }
      if (url === "/api/community/channels/forum-1/read" && init?.method === "PUT") {
        readCalls.push({ url, body: init.body ? JSON.parse(init.body) : undefined })
        return Promise.resolve({ changed: true, revision: 11, targetSeq: 2 })
      }
      return Promise.resolve(packet.forumFeed)
    })

    const view = render(
      <CommunityTestProvider {...owner}>
        <ForumSurface serverId="s1" forumChannelId="forum-1" routeTag="" members={[]} onOpenPost={() => {}} />
      </CommunityTestProvider>,
    )
    try {
      const root = view.getByTestId("community-forum-post-list")
      expect(root.firstElementChild).toHaveAttribute("data-message-list-content")
      expect(root.firstElementChild).toHaveAttribute("data-read-position-ready", "false")

      await act(async () => {
        resolveEntry(packet)
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()
      await act(async () => { await Promise.resolve() })

      expect(root.firstElementChild).toHaveAttribute("data-read-position-ready", "true")
      expect(root.querySelector("[data-message-rows]")).not.toBeNull()
      const card = root.querySelector<HTMLElement>('[data-msg-id="opener-2"]')
      expect(card).not.toBeNull()
      expect(activeObserversFor(card!).length).toBeGreaterThan(0)

      await act(async () => {
        intersect(card!)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })

      expect(readCalls).toEqual([
        { url: "/api/community/channels/forum-1/read", body: { lastReadMessageId: "opener-2" } },
      ])
      expect(owner.registry.collections.attentionItems.get("forum_post:thread-2")).toBeUndefined()
      expect(owner.registry.collections.attentionScopes.get("forum-1")).toBeUndefined()
    } finally {
      view.unmount()
      owner.client.clear()
    }
  })

  it("refreshes a stale cached forumFeed on manual entry, observes the new post, and clears Inbox", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const stalePacket = makeForumEntryWithPosts(
      [{ threadId: "thread-1", openerId: "opener-1", seq: 1, authorId: "peer", title: "Already read post" }],
      1,
      "opener-1",
    )
    await seedConversationEntry(owner.client, stalePacket, { channelId: "forum-1", serverId: "s1", tag: null })
    await seedForumAttention(owner, "opener-2", 2, "thread-2")

    const freshPacket = makeForumEntryWithPosts(
      [
        { threadId: "thread-2", openerId: "opener-2", seq: 2, authorId: "peer", title: "Fresh unread post" },
        { threadId: "thread-1", openerId: "opener-1", seq: 1, authorId: "peer", title: "Already read post" },
      ],
      1,
      "opener-1",
    )
    let resolveFresh!: (value: typeof freshPacket) => void
    const readCalls: Array<{ url: string; body: unknown }> = []
    apiFetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url.includes("/messages?entry=1")) {
        return new Promise((resolve) => { resolveFresh = resolve })
      }
      if (url === "/api/community/channels/forum-1/read" && init?.method === "PUT") {
        readCalls.push({ url, body: init.body ? JSON.parse(init.body) : undefined })
        return Promise.resolve({ changed: true, revision: 12, targetSeq: 2 })
      }
      return Promise.resolve(freshPacket.forumFeed)
    })

    const view = render(
      <CommunityTestProvider {...owner}>
        <ForumSurface serverId="s1" forumChannelId="forum-1" routeTag="" members={[]} onOpenPost={() => {}} />
      </CommunityTestProvider>,
    )
    try {
      resize()
      const root = view.getByTestId("community-forum-post-list")
      expect(root.querySelector('[data-msg-id="opener-1"]')).not.toBeNull()
      expect(root.querySelector('[data-msg-id="opener-2"]')).toBeNull()

      await act(async () => {
        resolveFresh(freshPacket)
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()
      await act(async () => { await Promise.resolve() })

      const freshCard = root.querySelector<HTMLElement>('[data-msg-id="opener-2"]')
      expect(freshCard).not.toBeNull()
      expect(activeObserversFor(freshCard!).length).toBeGreaterThan(0)

      await act(async () => {
        intersect(freshCard!)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })

      expect(readCalls).toEqual([
        { url: "/api/community/channels/forum-1/read", body: { lastReadMessageId: "opener-2" } },
      ])
      expect(owner.registry.collections.attentionItems.get("forum_post:thread-2")).toBeUndefined()
      expect(owner.client.getQueryData<{ pages: Array<{ threads: Array<{ openerMessageId: string | null }> }> }>(communityKeys.forumFeed("forum-1", null))?.pages[0]?.threads.map((t) => t.openerMessageId)).toEqual(["opener-2", "opener-1"])
    } finally {
      view.unmount()
      owner.client.clear()
    }
  })

  it("does not emit PUT /read for own-authored posts or while presentation is not ready", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const packet = makeForumEntryWithPosts(
      [
        { threadId: "thread-own", openerId: "opener-own", seq: 2, authorId: "viewer", title: "Own post" },
        { threadId: "thread-foreign", openerId: "opener-foreign", seq: 3, authorId: "peer", title: "Foreign post" },
      ],
      1,
      "opener-1",
    )
    const readCalls: Array<{ url: string; body: unknown }> = []
    apiFetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url.includes("/messages?entry=1")) return Promise.resolve(packet)
      if (url === "/api/community/channels/forum-1/read" && init?.method === "PUT") {
        readCalls.push({ url, body: init.body ? JSON.parse(init.body) : undefined })
        return Promise.resolve({ changed: true, revision: 13, targetSeq: 3 })
      }
      return Promise.resolve(packet.forumFeed)
    })

    // Wrap in a paused parent layer (same real attribute used when a thread overlays the forum).
    const view = render(
      <CommunityTestProvider {...owner}>
        <section data-thread-parent="" data-read-observation-paused="">
          <ForumSurface serverId="s1" forumChannelId="forum-1" routeTag="" members={[]} onOpenPost={() => {}} />
        </section>
      </CommunityTestProvider>,
    )
    try {
      await act(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()
      const root = view.getByTestId("community-forum-post-list")
      const parentLayer = view.container.querySelector<HTMLElement>("[data-thread-parent]")!
      const foreignCard = root.querySelector<HTMLElement>('[data-msg-id="opener-foreign"]')
      const ownCard = root.querySelector<HTMLElement>('[data-msg-id="opener-own"]')
      expect(foreignCard).not.toBeNull()
      expect(ownCard).not.toBeNull()

      // While parent presentation is paused, no active observer binds rows and any stale callback emits no PUT /read.
      expect(activeObserversFor(foreignCard!)).toHaveLength(0)
      await act(async () => {
        for (const observer of getTrackedIntersectionObservers()) {
          observer.callback(
            [{ target: foreignCard!, isIntersecting: true, intersectionRatio: 1, time: performance.now() } as unknown as IntersectionObserverEntry],
            {} as IntersectionObserver,
          )
        }
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })
      expect(readCalls).toEqual([])

      // Resume parent presentation -> real MutationObserver resamples active rows.
      await act(async () => {
        parentLayer.removeAttribute("data-read-observation-paused")
        await Promise.resolve()
      })
      expect(root.firstElementChild).toHaveAttribute("data-read-position-ready", "true")

      // Intersecting own-authored post must NOT send PUT /read.
      await act(async () => {
        intersect(ownCard!)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })
      expect(readCalls).toEqual([])

      // Intersecting the foreign post after reveal sends PUT /read.
      await act(async () => {
        intersect(foreignCard!)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })
      expect(readCalls).toEqual([
        { url: "/api/community/channels/forum-1/read", body: { lastReadMessageId: "opener-foreign" } },
      ])
    } finally {
      view.unmount()
      owner.client.clear()
    }
  })

  it("gates read observation and read-position readiness while inactive and resumes when active", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await seedForumAttention(owner, "opener-2", 2, "thread-2")
    const packet = makeForumEntryWithPosts(
      [
        { threadId: "thread-2", openerId: "opener-2", seq: 2, authorId: "peer", title: "Background unread post" },
        { threadId: "thread-1", openerId: "opener-1", seq: 1, authorId: "peer", title: "Older post" },
      ],
      1,
      "opener-1",
    )
    await seedConversationEntry(owner.client, packet, { channelId: "forum-1", serverId: "s1", tag: null })
    const readCalls: Array<{ url: string; body: unknown }> = []
    apiFetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url.includes("/messages?entry=1")) return Promise.resolve(packet)
      if (url === "/api/community/channels/forum-1/read" && init?.method === "PUT") {
        readCalls.push({ url, body: init.body ? JSON.parse(init.body) : undefined })
        return Promise.resolve({ changed: true, revision: 14, targetSeq: 2 })
      }
      return Promise.resolve(packet.forumFeed)
    })

    const renderWithActivity = (active: boolean) => (
      <CommunityTestProvider {...owner}>
        <ConversationActivityContext value={active}>
          <ForumSurface serverId="s1" forumChannelId="forum-1" routeTag="" members={[]} onOpenPost={() => {}} />
        </ConversationActivityContext>
      </CommunityTestProvider>
    )

    const view = render(renderWithActivity(false))
    try {
      await act(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()

      const root = view.getByTestId("community-forum-post-list")
      expect(root.firstElementChild).toHaveAttribute("data-read-position-ready", "false")
      const card = root.querySelector<HTMLElement>('[data-msg-id="opener-2"]')
      expect(card).not.toBeNull()
      expect(activeObserversFor(card!)).toHaveLength(0)
      expect(readCalls).toEqual([])
      expect(owner.registry.collections.attentionItems.get("forum_post:thread-2")).toBeDefined()

      view.rerender(renderWithActivity(true))
      await act(async () => {
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()

      expect(root.firstElementChild).toHaveAttribute("data-read-position-ready", "true")
      expect(activeObserversFor(card!).length).toBeGreaterThan(0)

      await act(async () => {
        intersect(card!)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })

      expect(readCalls).toEqual([
        { url: "/api/community/channels/forum-1/read", body: { lastReadMessageId: "opener-2" } },
      ])
      expect(owner.registry.collections.attentionItems.get("forum_post:thread-2")).toBeUndefined()
    } finally {
      view.unmount()
      owner.client.clear()
    }
  })

  it("rebinds a reused ForumPostItem node when openerMessageId replaces in place and emits PUT /read", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const pendingPacket = makeForumEntryWithPosts(
      [
        { threadId: "thread-2", openerId: "msg:client:opener-2", seq: 2, authorId: "peer", title: "Post awaiting confirmed opener id" },
        { threadId: "thread-1", openerId: "opener-1", seq: 1, authorId: "peer", title: "Already read post" },
      ],
      1,
      "opener-1",
    )
    await seedConversationEntry(owner.client, pendingPacket, { channelId: "forum-1", serverId: "s1", tag: null })
    await seedForumAttention(owner, "opener-2", 2, "thread-2")

    const confirmedPacket = makeForumEntryWithPosts(
      [
        { threadId: "thread-2", openerId: "opener-2", seq: 2, authorId: "peer", title: "Post awaiting confirmed opener id" },
        { threadId: "thread-1", openerId: "opener-1", seq: 1, authorId: "peer", title: "Already read post" },
      ],
      1,
      "opener-1",
    )
    let resolveFresh!: (value: typeof confirmedPacket) => void
    const readCalls: Array<{ url: string; body: unknown }> = []
    apiFetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url.includes("/messages?entry=1")) {
        return new Promise((resolve) => { resolveFresh = resolve })
      }
      if (url === "/api/community/channels/forum-1/read" && init?.method === "PUT") {
        readCalls.push({ url, body: init.body ? JSON.parse(init.body) : undefined })
        return Promise.resolve({ changed: true, revision: 15, targetSeq: 2 })
      }
      return Promise.resolve(confirmedPacket.forumFeed)
    })

    const view = render(
      <CommunityTestProvider {...owner}>
        <ForumSurface serverId="s1" forumChannelId="forum-1" routeTag="" members={[]} onOpenPost={() => {}} />
      </CommunityTestProvider>,
    )
    try {
      resize()
      const root = view.getByTestId("community-forum-post-list")
      const cardBeforeHydration = view.getByTestId(tid.forumThreadCard("thread-2"))
      expect(cardBeforeHydration.dataset.msgId).toBe("msg:client:opener-2")
      const observerBeforeHydration = activeObserversFor(cardBeforeHydration)[0]!
      expect(observerBeforeHydration).toBeDefined()

      await act(async () => {
        resolveFresh(confirmedPacket)
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()
      await act(async () => { await Promise.resolve() })

      const cardAfterHydration = view.getByTestId(tid.forumThreadCard("thread-2"))
      expect(cardAfterHydration.dataset.msgId).toBe("opener-2")
      expect(root.firstElementChild).toHaveAttribute("data-read-position-ready", "true")
      expect(activeObserversFor(cardAfterHydration).length).toBeGreaterThan(0)

      await act(async () => {
        intersect(cardAfterHydration)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })

      expect(readCalls).toEqual([
        { url: "/api/community/channels/forum-1/read", body: { lastReadMessageId: "opener-2" } },
      ])
      expect(owner.registry.collections.attentionItems.get("forum_post:thread-2")).toBeUndefined()
    } finally {
      view.unmount()
      owner.client.clear()
    }
  })

  it("binds and rebinds a reused ForumPostItem node on in-place openerMessageId hydration and replacement", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await act(async () => {
      ingestMessages(owner.registry, "forum-1", messageSeedFixture("forum-1", [
        {
          id: "opener-1",
          seq: 1,
          authorId: "peer",
          type: "chat",
          content: "Already read opener",
          createdAt: "2026-10-01T00:00:01.000Z",
        },
        {
          id: "opener-2",
          seq: 2,
          authorId: "peer",
          type: "chat",
          content: "Delayed opener",
          createdAt: "2026-10-01T00:00:02.000Z",
        },
        {
          id: "opener-3",
          seq: 3,
          authorId: "peer",
          type: "chat",
          content: "Replaced opener",
          createdAt: "2026-10-01T00:00:03.000Z",
        },
      ]))
    })

    const readCalls: Array<{ url: string; body: unknown }> = []
    apiFetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url === "/api/community/channels/forum-1/read" && init?.method === "PUT") {
        const body = init.body ? JSON.parse(init.body) as { lastReadMessageId?: string } : undefined
        readCalls.push({ url, body })
        return Promise.resolve({
          changed: true,
          revision: body?.lastReadMessageId === "opener-3" ? 17 : 16,
          targetSeq: body?.lastReadMessageId === "opener-3" ? 3 : 2,
        })
      }
      return Promise.resolve({})
    })

    const profilesByUserId = new Map([["peer", profileResourceFixture({ id: "peer", name: "Peer" })]])
    const makePost = (id: string, openerMessageId = "", seq?: number): ForumThread => ({
      id,
      name: `Post ${id}`,
      authorId: "peer",
      authorAvatar: "P",
      authorAvatarVersion: 0,
      preview: "Body preview",
      tags: [],
      messageCount: 1,
      participants: [{ id: "peer", name: "Peer", avatar: "P", avatarVersion: 0 }],
      participantCount: 1,
      parent: { authorId: "peer", authorName: "Peer", text: "Body preview" },
      lastMessageAt: `2026-10-01T00:00:0${seq ?? 2}.000Z`,
      openerMessageId,
      parentSeq: seq,
      openerCreatedAt: seq ? `2026-10-01T00:00:0${seq}.000Z` : undefined,
    })

    function Harness({ posts }: { posts: ForumThread[] }) {
      const [scrollRootEl, setScrollRootEl] = useState<HTMLDivElement | null>(null)
      const readMessages = posts.flatMap((post) => (
        post.openerMessageId && post.parentSeq
          ? [{ id: post.openerMessageId, seq: post.parentSeq, authorId: post.authorId, createdAt: post.openerCreatedAt }]
          : []
      ))
      useTimelineReadObserver({
        channelId: "forum-1",
        messages: readMessages,
        scrollRootEl,
        snapshotStatus: "ready",
        feedStatus: "ready",
        tailAttached: true,
        confirmedSeq: 1,
        catchUp: () => Promise.resolve(),
      })
      return (
        <ForumPostList
          forumChannelId="forum-1"
          posts={posts}
          loading={false}
          loadingContent={null}
          onScrollRoot={setScrollRootEl}
          renderPost={(post) => (
            <ForumPostItem post={post} profilesByUserId={profilesByUserId} onOpen={() => {}} />
          )}
        />
      )
    }

    const anchoredPost = makePost("thread-1", "opener-1", 1)
    const view = render(
      <CommunityTestProvider {...owner}>
        <Harness posts={[anchoredPost, makePost("thread-2", undefined, undefined)]} />
      </CommunityTestProvider>,
    )
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      resize()
      await act(async () => { await Promise.resolve() })
      const root = view.getByTestId("community-forum-post-list")
      expect(root.firstElementChild).toHaveAttribute("data-read-position-ready", "true")
      const cardBefore = view.getByTestId(tid.forumThreadCard("thread-2"))
      expect(cardBefore.dataset.msgId).toBeUndefined()
      expect(activeObserversFor(cardBefore)).toHaveLength(0)

      // 1) In-place hydration from absent data-msg-id -> "opener-2" while presentation stays ready.
      view.rerender(
        <CommunityTestProvider {...owner}>
          <Harness posts={[anchoredPost, makePost("thread-2", "opener-2", 2)]} />
        </CommunityTestProvider>,
      )
      await act(async () => { await Promise.resolve() })

      const cardAfter = view.getByTestId(tid.forumThreadCard("thread-2"))
      expect(cardAfter).toBe(cardBefore)
      expect(cardAfter.dataset.msgId).toBe("opener-2")
      const hydratedObserver = activeObserversFor(cardAfter)[0]!
      expect(hydratedObserver).toBeDefined()

      await act(async () => {
        intersect(cardAfter)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })
      expect(readCalls).toEqual([
        { url: "/api/community/channels/forum-1/read", body: { lastReadMessageId: "opener-2" } },
      ])

      // 2) In-place identity replacement "opener-2" -> "opener-3" retires old observer and rebinds.
      view.rerender(
        <CommunityTestProvider {...owner}>
          <Harness posts={[anchoredPost, makePost("thread-2", "opener-3", 3)]} />
        </CommunityTestProvider>,
      )
      await act(async () => { await Promise.resolve() })

      const cardReplaced = view.getByTestId(tid.forumThreadCard("thread-2"))
      expect(cardReplaced).toBe(cardBefore)
      expect(cardReplaced.dataset.msgId).toBe("opener-3")
      expect(hydratedObserver.disconnected).toBe(true)
      expect(activeObserversFor(cardReplaced).length).toBeGreaterThan(0)

      await act(async () => {
        intersect(cardReplaced)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })
      expect(readCalls).toEqual([
        { url: "/api/community/channels/forum-1/read", body: { lastReadMessageId: "opener-2" } },
        { url: "/api/community/channels/forum-1/read", body: { lastReadMessageId: "opener-3" } },
      ])
    } finally {
      view.unmount()
      owner.client.clear()
    }
  })

  it("does not emit a duplicate PUT /read when warm-cached forum posts render before entry=1 confirms lastReadSeq", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const posts = [
      { threadId: "thread-2", openerId: "opener-2", seq: 2, authorId: "peer", title: "Second post" },
      { threadId: "thread-1", openerId: "opener-1", seq: 1, authorId: "peer", title: "First post" },
    ]
    const stalePacket = makeForumEntryWithPosts(posts, 0, null)
    stalePacket.readStateRevision = 0
    await seedConversationEntry(owner.client, stalePacket, { channelId: "forum-1", serverId: "s1", tag: null })
    // Simulate persisted warm reload where conversationEntry query is absent and must refetch.
    owner.client.removeQueries({ queryKey: communityKeys.conversationEntries("forum-1") })

    const freshPacket = makeForumEntryWithPosts(posts, 2, "opener-2")
    freshPacket.readStateRevision = 1
    let resolveEntry!: (value: typeof freshPacket) => void
    const readCalls: Array<{ url: string; body: unknown }> = []
    apiFetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url.includes("/messages?entry=1")) {
        return new Promise((resolve) => { resolveEntry = resolve })
      }
      if (url === "/api/community/channels/forum-1/read" && init?.method === "PUT") {
        readCalls.push({ url, body: init.body ? JSON.parse(init.body) : undefined })
        return Promise.resolve({ changed: false, revision: 1, targetSeq: 2 })
      }
      return Promise.resolve(freshPacket.forumFeed)
    })

    const view = render(
      <CommunityTestProvider {...owner}>
        <ForumSurface serverId="s1" forumChannelId="forum-1" routeTag="" members={[]} onOpenPost={() => {}} />
      </CommunityTestProvider>,
    )
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      resize()
      await act(async () => { await Promise.resolve() })

      const root = view.getByTestId("community-forum-post-list")
      const card = root.querySelector<HTMLElement>('[data-msg-id="opener-2"]')
      expect(card).not.toBeNull()

      // Even if entry=1 takes longer than READ_COORDINATOR_DEBOUNCE_MS, stale warm read-state must not emit PUT /read.
      await act(async () => {
        intersect(card!)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 100)
      })
      expect(readCalls).toEqual([])

      // Once entry=1 resolves with lastReadSeq=2, projecting its readState keeps PUT /read suppressed.
      await act(async () => {
        resolveEntry(freshPacket)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 100)
      })
      await act(async () => {
        intersect(card!)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 100)
      })
      expect(readCalls).toEqual([])
    } finally {
      view.unmount()
      owner.client.clear()
    }
  })
})
