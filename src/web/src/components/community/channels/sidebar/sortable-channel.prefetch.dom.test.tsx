import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { InfiniteData } from "@tanstack/react-query"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture, forumFeedScenarioFixture } from "@/test/community-resource-fixtures"
import { communityKeys } from "@/lib/query-keys"
import { forumFeedWindow, normalizeThreadResources, type ForumFeedPage } from "@/lib/community/channels/forum-feed-window"
import {
  captureCommunityLiveSnapshotToken,
  projectCommunityWsEventToDb,
  publishCommunityChannelMembersSnapshot,
  publishCommunityForumFeed,
} from "@/lib/community-db/sync"
import { tid } from "@/lib/community/testids"
import { TooltipProvider } from "@/components/ui/tooltip"
import { ChannelSidebar } from "./channel-sidebar"
import { SortableChannel } from "./sortable-channel"
import { useChannelTree } from "./use-channel-tree"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: api, toastApiError: vi.fn() }))

beforeEach(() => {
  api.mockReset()
  localStorage.clear()
})

function feedTransport(ids: string[]) {
  return forumFeedScenarioFixture("forum_1", {
    serverId: "server_1",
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
        userImage: null,
        userAvatarVersion: 0,
      })),
    },
    hasMore: false,
  })
}

async function setupForumRow(options?: {
  active?: boolean
  stale?: boolean
  warm?: boolean
  storedTag?: string
  type?: "forum" | "text"
  revoked?: boolean
}) {
  const owner = await createCommunityQueryOwner()
  const type = options?.type ?? "forum"
  const tag = options?.storedTag && options.storedTag !== "All" ? options.storedTag : null
  if (options?.storedTag) {
    localStorage.setItem("alook:forum-tag:forum_1", options.storedTag)
  }

  await act(async () => {
    projectCommunityWsEventToDb(owner.client, {
      type: "community:channel.create",
      serverId: "server_1",
      channel: {
        ...channelResourceFixture({
          id: "forum_1",
          serverId: "server_1",
          name: "Forum",
          type,
          createdAt: "2026-12-01T00:00:00.000Z",
        }),
        type,
      },
    })
    owner.runtime.ws.actions.grantServerAccess("server_1")
    owner.runtime.ws.actions.rememberChannelAccess("server_1", "forum_1")
    await publishCommunityChannelMembersSnapshot(
      owner.client,
      "server_1",
      "forum_1",
      "access",
      [{
        channelId: "forum_1",
        userId: "viewer",
        relation: "access",
        source: "added",
        isCreator: false,
        role: "owner",
        memberId: "m_viewer",
      }],
      { token: captureCommunityLiveSnapshotToken(owner.client, "forum_1"), signal: undefined },
    )
    if (options?.warm !== false && type === "forum") {
      const initial = normalizeThreadResources("forum_1", feedTransport(["post_1"]))
      await publishCommunityForumFeed(owner.client, "forum_1", initial, {
        token: captureCommunityLiveSnapshotToken(owner.client, "forum_1"),
        signal: undefined,
      })
      const key = communityKeys.forumFeed("forum_1", tag)
      owner.client.setQueryData<InfiniteData<ForumFeedPage, string | null>>(
        key,
        { pages: [forumFeedWindow(initial)], pageParams: [null] },
      )
      if (options?.stale !== false) {
        await owner.client.invalidateQueries({ queryKey: key, exact: true })
      }
    }
    if (options?.revoked) {
      owner.runtime.ws.actions.revokeChannelAccess("server_1", "forum_1")
    }
  })

  function Harness() {
    const tree = useChannelTree([{
      id: "none",
      name: "",
      channels: [
        { id: "other", name: "Other", type: "text", active: false, unread: false },
        { id: "forum_1", name: "Forum", type, active: options?.active ?? false, unread: false },
      ],
    }])
    return (
      <ChannelSidebar
        tree={tree}
        serverId="server_1"
        serverName="Server"
        activeChannel={options?.active ? "forum_1" : "other"}
        setActiveChannel={vi.fn()}
        noHeader
      />
    )
  }

  const view = render(
    <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
      <Harness />
    </CommunityTestProvider>,
  )
  return { ...owner, view, tag }
}

describe("SortableChannel stale Forum row hover/focus prefetch", () => {
  const threadCalls = () => api.mock.calls.filter(([path]) => String(path).includes("/threads?"))

  it.each(["pointerEnter", "focus"] as const)("prefetches a stale warm Forum feed on %s and updates cache", async (eventName) => {
    const h = await setupForumRow({ stale: true, warm: true })
    api.mockImplementation((path: unknown) => {
      if (String(path).includes("/threads?")) return Promise.resolve(feedTransport(["post_2", "post_1"]))
      return new Promise(() => {})
    })

    const row = h.view.getByTestId(tid.channelRow("forum_1"))
    act(() => {
      if (eventName === "pointerEnter") fireEvent.pointerEnter(row)
      else fireEvent.focus(row)
    })

    await waitFor(() => expect(threadCalls()).toHaveLength(1))
    expect(String(threadCalls()[0]?.[0])).toContain("/api/community/channels/forum_1/threads?")
    await waitFor(() => {
      const cached = h.client.getQueryData<InfiniteData<ForumFeedPage, string | null>>(
        communityKeys.forumFeed("forum_1", null),
      )
      expect(cached?.pages[0]?.threads.map((t) => t.id)).toEqual(["post_2", "post_1"])
      expect(h.client.getQueryState(communityKeys.forumFeed("forum_1", null))?.isInvalidated).toBe(false)
    })
  })

  it("prefetches the Forum's stored tag filter when stale", async () => {
    const h = await setupForumRow({ stale: true, warm: true, storedTag: "archived" })
    api.mockImplementation((path: unknown) => {
      if (String(path).includes("/threads?")) return Promise.resolve(feedTransport(["post_archived"]))
      return new Promise(() => {})
    })

    act(() => {
      fireEvent.pointerEnter(h.view.getByTestId(tid.channelRow("forum_1")))
    })

    await waitFor(() => expect(threadCalls()).toHaveLength(1))
    expect(String(threadCalls()[0]?.[0])).toContain("tag=archived")
  })

  it.each([
    { label: "fresh warm forum", opts: { stale: false, warm: true } },
    { label: "active forum", opts: { active: true, stale: true, warm: true } },
    { label: "unvisited forum", opts: { stale: true, warm: false } },
    { label: "non-forum text channel", opts: { type: "text" as const, stale: true, warm: false } },
    { label: "revoked forum access", opts: { stale: true, warm: true, revoked: true } },
  ])("skips prefetch for $label", async ({ opts }) => {
    const h = await setupForumRow(opts)
    api.mockImplementation(() => new Promise(() => {}))
    const row = h.view.getByTestId(tid.channelRow("forum_1"))
    act(() => {
      fireEvent.pointerEnter(row)
      fireEvent.focus(row)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(threadCalls()).toHaveLength(0)
  })
})

describe("SortableChannel bot access policy indicator", () => {
  it("shows BotOff indicator only on admins_only channels and keeps members_can_add and all rows clean", async () => {
    const owner = await createCommunityQueryOwner("u_viewer")
    const view = render(
      <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
        <TooltipProvider delay={0}>
          <div>
            <SortableChannel
              ch={{ id: "ch_admins", name: "admins-only", type: "text", unread: false, active: false, botAccessPolicy: "admins_only" }}
              active={false}
              onClick={() => {}}
              canReorder={false}
            />
            <SortableChannel
              ch={{ id: "ch_members", name: "member-bots", type: "text", unread: false, active: false, botAccessPolicy: "members_can_add" }}
              active={false}
              onClick={() => {}}
              canReorder={false}
            />
            <SortableChannel
              ch={{ id: "ch_all", name: "general", type: "text", unread: false, active: false, botAccessPolicy: "all" }}
              active={false}
              onClick={() => {}}
              canReorder={false}
            />
          </div>
        </TooltipProvider>
      </CommunityTestProvider>,
    )
    const adminsIndicator = view.queryByTestId(tid.channelBotAccessIndicator("ch_admins"))
    expect(adminsIndicator).not.toBeNull()
    expect(adminsIndicator?.getAttribute("aria-label")).toBe("Bot access: Admins only")
    expect(adminsIndicator?.querySelector("svg")).not.toBeNull()

    expect(view.queryByTestId(tid.channelBotAccessIndicator("ch_members"))).toBeNull()
    expect(view.queryByTestId(tid.channelBotAccessIndicator("ch_all"))).toBeNull()
  })
})
