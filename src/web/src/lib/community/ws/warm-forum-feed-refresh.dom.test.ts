import {
  canonicalRegistry,
  capturedOnMessage,
  capturedQueryClient,
  cleanupCommunityWsHarness,
  getCapturedRuntime,
  getCommunityApiFetchMock,
  mountHook,
  resetCommunityWsHarness,
  seedCanonicalServer,
} from "../../../test/community-ws/test-harness"
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import type { InfiniteData } from "@tanstack/react-query"
import type { CommunityChildChannelCreate, CommunityChildChannelUpdate } from "@alook/shared"
import { act } from "@/test/react-dom-harness"
import {
  channelResourceFixture,
  currentCommunityEventFixture,
  forumFeedScenarioFixture,
} from "@/test/community-resource-fixtures"
import { communityKeys } from "@/lib/query-keys"
import {
  forumFeedWindow,
  normalizeThreadResources,
  type ForumFeedPage,
} from "@/lib/community/channels/forum-feed-window"
import {
  captureCommunityLiveSnapshotToken,
  publishCommunityChannelMembersSnapshot,
  publishCommunityForumFeed,
} from "@/lib/community-db/sync"
import { WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS } from "@/hooks/community/use-forum-feed"
import { assessConversationScope } from "@/lib/community/navigation/conversation-entry"

function feedTransport(ids: string[]) {
  return forumFeedScenarioFixture("forum_1", {
    serverId: "s1",
    parentType: "forum",
    threads: ids.map((id, index) => ({
      id,
      name: id,
      creatorId: `author_${id}`,
      messageCount: 1,
      parentMessageId: `opener_${id}`,
      lastMessageAt: "2026-12-01T10:00:00.000Z",
      createdAt: new Date(Date.UTC(2026, 11, 1, 10, 0, ids.length - index)).toISOString(),
      activityAt: "2026-12-01T10:00:00.000Z",
    })),
    included: {
      parentMessages: ids.map((id, index) => ({
        id: `opener_${id}`,
        channelId: "forum_1",
        seq: index + 1,
        content: id,
        authorId: `author_${id}`,
        authorName: id,
        authorImage: null,
        authorAvatarVersion: 0,
      })),
      firstMessages: ids.map((id) => ({ channelId: id, content: `body ${id}` })),
      tags: ids.map((id) => ({ messageId: `opener_${id}`, tag: "bug" })),
      participants: ids.map((id) => ({
        channelId: id,
        userId: `author_${id}`,
        userName: id,
        authorImage: null,
        userImage: null,
        userAvatarVersion: 0,
      })),
    },
    hasMore: false,
  })
}

async function seedActiveForum(options?: { warm?: boolean; currentServerId?: string }) {
  await mountHook({ viewerUserId: "u_me" })
  seedCanonicalServer({
    id: "s1",
    categories: [{
      id: "cat1",
      name: "Forum",
      channels: [
        { id: "forum_1", name: "Forum", type: "forum", active: false, unread: false },
        { id: "forum_unvisited", name: "Unvisited", type: "forum", active: false, unread: false },
      ],
    }],
  })
  await act(async () => {
    getCapturedRuntime().ui.actions.setCurrentServerId(options?.currentServerId ?? "s1")
    getCapturedRuntime().ws.actions.grantServerAccess("s1")
    getCapturedRuntime().ws.actions.rememberChannelAccess("s1", "forum_1")
    getCapturedRuntime().ws.actions.rememberChannelAccess("s1", "forum_unvisited")
    for (const channelId of ["forum_1", "forum_unvisited"]) {
      await publishCommunityChannelMembersSnapshot(
        capturedQueryClient,
        "s1",
        channelId,
        "access",
        [{
          channelId,
          userId: "u_me",
          relation: "access",
          source: "added",
          isCreator: false,
          role: "owner",
          memberId: "member-s1",
        }],
        { token: captureCommunityLiveSnapshotToken(capturedQueryClient, channelId), signal: undefined },
      )
    }
  })
  if (options?.warm !== false) {
    const initial = feedTransport(["post_1"])
    const normalized = normalizeThreadResources("forum_1", initial)
    await act(async () => {
      await publishCommunityForumFeed(capturedQueryClient, "forum_1", normalized, {
        token: captureCommunityLiveSnapshotToken(capturedQueryClient, "forum_1"),
        signal: undefined,
      })
      capturedQueryClient.setQueryData<InfiniteData<ForumFeedPage, string | null>>(
        communityKeys.forumFeed("forum_1", null),
        { pages: [forumFeedWindow(normalized)], pageParams: [null] },
      )
    })
  }
}

beforeEach(async () => {
  await resetCommunityWsHarness()
})

afterEach(async () => {
  vi.useRealTimers()
  await cleanupCommunityWsHarness()
})

const DEBOUNCE_FAKE_TIMERS = { toFake: ["setTimeout", "clearTimeout"] as Array<"setTimeout" | "clearTimeout"> }

describe("Warm Forum feed WS background refresh", () => {
  it("debounces child_create and child_update bursts into one silent background refresh for warm active-server forums", async () => {
    await seedActiveForum({ warm: true, currentServerId: "s1" })
    expect(assessConversationScope(capturedQueryClient, { channelId: "forum_1", serverId: "s1" }).reason).toBe("qualified")
    vi.useFakeTimers(DEBOUNCE_FAKE_TIMERS)
    const api = getCommunityApiFetchMock() as unknown as Mock<(...args: unknown[]) => Promise<unknown>>
    const fresh = feedTransport(["post_2", "post_1"])
    api.mockImplementation((path: unknown) => {
      if (String(path).startsWith("/api/community/channels/forum_1/threads?")) return Promise.resolve(fresh)
      return Promise.resolve({ serverId: "s1", counts: { forum_1: 2 } })
    })

    const createEvent: CommunityChildChannelCreate = {
      type: "community:channel.child_create",
      parentChannelId: "forum_1",
      parentMessageId: "opener_post_2",
      channel: {
        ...channelResourceFixture({
          id: "post_2",
          serverId: "s1",
          parentChannelId: "forum_1",
          parentMessageId: "opener_post_2",
          name: "post_2",
          type: "thread",
        }),
        type: "thread" as const,
      },
    }
    const updateEvent: CommunityChildChannelUpdate = {
      type: "community:channel.child_update",
      parentChannelId: "forum_1",
      channelId: "post_2",
      changes: { tags: ["bug"] },
    }

    await act(async () => {
      await capturedOnMessage!(currentCommunityEventFixture(createEvent))
      vi.advanceTimersByTime(WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS - 50)
      await capturedOnMessage!(currentCommunityEventFixture(updateEvent))
    })

    expect(api.mock.calls.filter(([path]) => String(path).includes("/threads?"))).toHaveLength(0)

    await act(async () => {
      vi.advanceTimersByTime(WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS + 20)
    })
    vi.useRealTimers()

    await vi.waitFor(() => {
      expect(api.mock.calls.filter(([path]) => String(path).startsWith("/api/community/channels/forum_1/threads?"))).toHaveLength(1)
      const cached = capturedQueryClient.getQueryData<InfiniteData<ForumFeedPage, string | null>>(
        communityKeys.forumFeed("forum_1", null),
      )
      expect(cached?.pages[0]?.threads.map((t) => t.id)).toEqual(["post_2", "post_1"])
      expect(capturedQueryClient.getQueryState(communityKeys.forumFeed("forum_1", null))?.isInvalidated).toBe(false)
    })
  })

  it("skips unvisited forums without a warm forumFeed cache", async () => {
    await seedActiveForum({ warm: true, currentServerId: "s1" })
    vi.useFakeTimers(DEBOUNCE_FAKE_TIMERS)
    const api = getCommunityApiFetchMock() as unknown as Mock<(...args: unknown[]) => Promise<unknown>>
    api.mockResolvedValue({ serverId: "s1", counts: {} })

    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_create",
        parentChannelId: "forum_unvisited",
        parentMessageId: "opener_new",
        channel: {
          ...channelResourceFixture({
            id: "post_new",
            serverId: "s1",
            parentChannelId: "forum_unvisited",
            parentMessageId: "opener_new",
            name: "post_new",
            type: "thread",
          }),
          type: "thread" as const,
        },
      } satisfies CommunityChildChannelCreate))
      await vi.advanceTimersByTimeAsync(WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS + 50)
    })

    expect(api.mock.calls.filter(([path]) => String(path).includes("/threads?"))).toHaveLength(0)
  })

  it("skips warm forums on inactive servers", async () => {
    await seedActiveForum({ warm: true, currentServerId: "s_other" })
    vi.useFakeTimers(DEBOUNCE_FAKE_TIMERS)
    const api = getCommunityApiFetchMock() as unknown as Mock<(...args: unknown[]) => Promise<unknown>>
    api.mockResolvedValue({ serverId: "s1", counts: {} })

    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { name: "Updated title" },
      } satisfies CommunityChildChannelUpdate))
      await vi.advanceTimersByTimeAsync(WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS + 50)
    })

    expect(api.mock.calls.filter(([path]) => String(path).includes("/threads?"))).toHaveLength(0)
  })

  it("respects revoked channel access tokens before debounce fires", async () => {
    await seedActiveForum({ warm: true, currentServerId: "s1" })
    vi.useFakeTimers(DEBOUNCE_FAKE_TIMERS)
    const api = getCommunityApiFetchMock() as unknown as Mock<(...args: unknown[]) => Promise<unknown>>
    api.mockResolvedValue({ serverId: "s1", counts: {} })

    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { name: "Before revoke" },
      } satisfies CommunityChildChannelUpdate))
      getCapturedRuntime().ws.actions.revokeChannelAccess("s1", "forum_1")
      await vi.advanceTimersByTimeAsync(WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS + 50)
    })

    expect(api.mock.calls.filter(([path]) => String(path).includes("/threads?"))).toHaveLength(0)
  })

  it("cancels pending refresh on runtime retirement", async () => {
    await seedActiveForum({ warm: true, currentServerId: "s1" })
    vi.useFakeTimers(DEBOUNCE_FAKE_TIMERS)
    const api = getCommunityApiFetchMock() as unknown as Mock<(...args: unknown[]) => Promise<unknown>>
    api.mockResolvedValue({ serverId: "s1", counts: {} })

    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { name: "Before retire" },
      } satisfies CommunityChildChannelUpdate))
    })
    await act(async () => {
      canonicalRegistry!.runtime.lifecycle.setState((state) => ({ active: false, generation: state.generation + 1 }))
      await vi.advanceTimersByTimeAsync(WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS + 50)
    })

    expect(api.mock.calls.filter(([path]) => String(path).includes("/threads?"))).toHaveLength(0)
  })

  it("keeps cached warm forumFeed intact without error state when background refresh fails", async () => {
    await seedActiveForum({ warm: true, currentServerId: "s1" })
    vi.useFakeTimers(DEBOUNCE_FAKE_TIMERS)
    const api = getCommunityApiFetchMock() as unknown as Mock<(...args: unknown[]) => Promise<unknown>>
    api.mockImplementation((path: unknown) => {
      if (String(path).includes("/threads?")) return Promise.reject(new Error("offline"))
      return Promise.resolve({ serverId: "s1", counts: { forum_1: 1 } })
    })

    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.child_update",
        parentChannelId: "forum_1",
        channelId: "post_1",
        changes: { name: "Updated" },
      } satisfies CommunityChildChannelUpdate))
      await vi.advanceTimersByTimeAsync(WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS + 50)
    })

    const key = communityKeys.forumFeed("forum_1", null)
    const state = capturedQueryClient.getQueryState(key)
    expect(state?.status).toBe("success")
    expect(capturedQueryClient.getQueryData<InfiniteData<ForumFeedPage, string | null>>(key)?.pages[0]?.threads.map((t) => t.id)).toEqual(["post_1"])
  })
})
