import { describe, expect, it } from "vitest"
import { applyForumSidebarAttention, forumSidebarCandidates, projectCommunityAttention, projectDmAttention, projectForumSidebarStructure, resolveSidebarThreadTitle } from "./forum-sidebar"
import {
  canonicalChannelMembershipRow,
  canonicalChannelRow,
  type ChannelRow,
  type MessageRow,
} from "@/lib/community-db/schema"

function channelFixture(overrides: Partial<ChannelRow> & Pick<ChannelRow, "id" | "name" | "type">): ChannelRow {
  return canonicalChannelRow({
    serverId: "server-1",
    categoryId: null,
    parentChannelId: null,
    parentMessageId: null,
    topic: "",
    position: 0,
    muted: false,
    archived: false,
    tags: [],
    messageCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    lastMessageAt: "2026-10-02T00:00:00.000Z",
    creatorId: "viewer",
    ...overrides,
  })
}

function messageFixture(id: string, channelId: string, content: string): MessageRow {
  return {
    id,
    channelId,
    seq: 1,
    authorId: "viewer",
    authorName: "Viewer",
    authorAvatarVersion: 0,
    type: "chat",
    content,
    replyToId: null,
    clientNonce: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    attachments: [],
  } as unknown as MessageRow
}

describe("resolveSidebarThreadTitle", () => {
  it("prefers channel name for text-channel side threads and falls back to opener content when empty", () => {
    expect(resolveSidebarThreadTitle("text", "release-checklist", "Original opening message")).toBe("release-checklist")
    expect(resolveSidebarThreadTitle("text", "release-checklist", "Edited opening message")).toBe("release-checklist")
    expect(resolveSidebarThreadTitle("text", "", "Fallback opening message")).toBe("Fallback opening message")
    expect(resolveSidebarThreadTitle("text", "   ", "Fallback opening message")).toBe("Fallback opening message")
    expect(resolveSidebarThreadTitle("text", null, "Fallback opening message")).toBe("Fallback opening message")
    expect(resolveSidebarThreadTitle("text", "", "", "Thread")).toBe("Thread")
  })

  it("keeps forum posts preferring opener message content with channel name fallback", () => {
    expect(resolveSidebarThreadTitle("forum", "fallback-slug", "Canonical forum title")).toBe("Canonical forum title")
    expect(resolveSidebarThreadTitle("forum", "fallback-slug", "")).toBe("fallback-slug")
    expect(resolveSidebarThreadTitle("forum", "fallback-slug", "   ")).toBe("fallback-slug")
    expect(resolveSidebarThreadTitle("forum", "", "", "Post")).toBe("Post")
  })
})

describe("forumSidebarCandidates", () => {
  it("projects channel.name for public and private text-channel side threads while preserving forum post titles", () => {
    const channels: ChannelRow[] = [
      channelFixture({ id: "text-public", name: "general", type: "text", categoryId: "cat-public" }),
      channelFixture({ id: "text-private", name: "ops", type: "text", categoryId: "cat-private" }),
      channelFixture({ id: "forum-1", name: "forum", type: "forum", categoryId: "cat-public" }),
      channelFixture({
        id: "thread-public",
        name: "renamed-public-thread",
        type: "thread",
        parentChannelId: "text-public",
        parentMessageId: "msg-public",
      }),
      channelFixture({
        id: "thread-private",
        name: "renamed-private-thread",
        type: "thread",
        parentChannelId: "text-private",
        parentMessageId: "msg-private",
      }),
      channelFixture({
        id: "thread-empty-name",
        name: "",
        type: "thread",
        parentChannelId: "text-public",
        parentMessageId: "msg-empty-name",
      }),
      channelFixture({
        id: "forum-post",
        name: "initial-slug",
        type: "thread",
        parentChannelId: "forum-1",
        parentMessageId: "msg-forum",
      }),
    ]
    const memberships = ["thread-public", "thread-private", "thread-empty-name", "forum-post"].map((id) =>
      canonicalChannelMembershipRow(id, "viewer", "notify", { source: "explicit" }),
    )
    const messages = [
      messageFixture("msg-public", "text-public", "Edited public opening message"),
      messageFixture("msg-private", "text-private", "Edited private opening message"),
      messageFixture("msg-empty-name", "text-public", "Opening message fallback"),
      messageFixture("msg-forum", "forum-1", "Updated forum opener title"),
    ]

    const candidates = forumSidebarCandidates(channels, memberships, messages, "viewer", "server-1")
    const titleById = new Map(candidates.map((candidate) => [candidate.id, candidate.title]))

    expect(titleById.get("thread-public")).toBe("renamed-public-thread")
    expect(titleById.get("thread-private")).toBe("renamed-private-thread")
    expect(titleById.get("thread-empty-name")).toBe("Opening message fallback")
    expect(titleById.get("forum-post")).toBe("Updated forum opener title")
  })

  it("includes non-participating pinned threads, exempts them from 72h expiry, and separates 5 pinned + 5 active slots", () => {
    const serverNowMs = Date.parse("2026-10-10T12:00:00.000Z")
    const channels: ChannelRow[] = [
      channelFixture({ id: "forum-1", name: "forum", type: "forum", categoryId: "cat-public" }),
      // 5 pinned threads (including non-participating and >72h stale)
      ...Array.from({ length: 5 }, (_, index) => channelFixture({
        id: `pin-${index + 1}`,
        name: `Pinned ${index + 1}`,
        type: "thread",
        parentChannelId: "forum-1",
        parentMessageId: `msg-pin-${index + 1}`,
        lastMessageAt: "2026-09-01T00:00:00.000Z", // >72h expired!
        pinnedAt: `2026-10-0${index + 1}T00:00:00.000Z`,
      })),
      // 1 archived pinned thread (must be excluded)
      channelFixture({
        id: "pin-archived",
        name: "Archived Pin",
        type: "thread",
        parentChannelId: "forum-1",
        parentMessageId: "msg-pin-archived",
        archived: true,
        pinnedAt: "2026-10-09T00:00:00.000Z",
      }),
      // 6 active participating threads within 72h
      ...Array.from({ length: 6 }, (_, index) => channelFixture({
        id: `active-${index + 1}`,
        name: `Active ${index + 1}`,
        type: "thread",
        parentChannelId: "forum-1",
        parentMessageId: `msg-active-${index + 1}`,
        lastMessageAt: `2026-10-10T0${index + 1}:00:00.000Z`,
        pinnedAt: null,
      })),
    ]
    // Only active threads have notify memberships; pinned threads are non-participating!
    const memberships = Array.from({ length: 6 }, (_, index) =>
      canonicalChannelMembershipRow(`active-${index + 1}`, "viewer", "notify", { source: "explicit" }),
    )
    const messages = [
      ...Array.from({ length: 5 }, (_, index) => messageFixture(`msg-pin-${index + 1}`, "forum-1", `Pinned ${index + 1}`)),
      messageFixture("msg-pin-archived", "forum-1", "Archived Pin"),
      ...Array.from({ length: 6 }, (_, index) => messageFixture(`msg-active-${index + 1}`, "forum-1", `Active ${index + 1}`)),
    ]

    const projected = projectForumSidebarStructure(channels, memberships, messages, "viewer", "server-1", null, serverNowMs)
    expect(projected.threads.map((thread) => thread.id)).toEqual([
      "pin-5", "pin-4", "pin-3", "pin-2", "pin-1",
      "active-6", "active-5", "active-4", "active-3", "active-2",
    ])
  })
})

describe("passive unread picker projections", () => {
  it("lights channel and thread pickers for passiveUnread while keeping ServerRail quiet", () => {
    const projected = projectCommunityAttention([
      {
        scopeId: "ch-muted",
        channelId: "ch-muted",
        serverId: "srv-quiet",
        parentChannelId: null,
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 3,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
      {
        scopeId: "th-muted",
        channelId: "th-muted",
        serverId: "srv-quiet",
        parentChannelId: "forum-quiet",
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 2,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
    ])

    expect(projected.scopes.has("ch-muted")).toBe(true)
    expect(projected.scopes.has("th-muted")).toBe(true)
    expect(projected.activeScopes.has("ch-muted")).toBe(false)
    expect(projected.activeScopes.has("th-muted")).toBe(false)
    expect(projected.channels.get("srv-quiet")?.has("ch-muted")).toBe(true)
    expect(projected.channels.get("srv-quiet")?.has("th-muted")).toBe(true)
    expect(projected.channels.get("srv-quiet")?.has("forum-quiet")).toBe(false)
    expect(projected.activeChannels.get("srv-quiet")).toBeUndefined()
    expect(projected.parents.get("srv-quiet")?.has("ch-muted")).toBe(true)
    expect(projected.parents.get("srv-quiet")?.has("forum-quiet")).toBe(false)
    expect(projected.servers.get("srv-quiet")).toEqual({ unread: false, mentions: 0 })

    const mixed = projectCommunityAttention([
      { scopeId: "ch-mention", channelId: "ch-mention", serverId: "srv-mix", parentChannelId: null, ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 4, lastAttentionSeq: 4, attentionCount: 1 },
      { scopeId: "th-passive", channelId: "th-passive", serverId: "srv-mix", parentChannelId: "forum-mix", ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 2, lastAttentionSeq: null, attentionCount: 0 },
      { scopeId: "th-active", channelId: "th-active", serverId: "srv-mix", parentChannelId: "forum-mix", ordinaryUnread: true, passiveUnread: true, lastUnreadSeq: 3, lastAttentionSeq: null, attentionCount: 0 },
    ])
    expect(mixed.activeChannels.get("srv-mix")?.has("ch-mention")).toBe(true)
    expect(mixed.activeChannels.get("srv-mix")?.has("forum-mix")).toBe(false)
    expect(mixed.activeScopes.has("th-passive")).toBe(false)
    expect(mixed.activeScopes.has("th-active")).toBe(true)
    const applied = applyForumSidebarAttention(
      {
        parentIds: ["forum-mix"],
        threads: [
          { id: "th-passive", parentChannelId: "forum-mix", parentMessageId: "m1", title: "P", activityAt: "", expiresAt: "", unread: false },
          { id: "th-active", parentChannelId: "forum-mix", parentMessageId: "m2", title: "A", activityAt: "", expiresAt: "", unread: false },
        ],
      },
      "srv-mix",
      [
        { scopeId: "th-passive", channelId: "th-passive", serverId: "srv-mix", parentChannelId: "forum-mix", ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 2, lastAttentionSeq: null, attentionCount: 0 },
        { scopeId: "th-active", channelId: "th-active", serverId: "srv-mix", parentChannelId: "forum-mix", ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 3, lastAttentionSeq: 3, attentionCount: 1 },
      ],
    )
    expect(applied.threads[0]).toMatchObject({ id: "th-passive", unread: true, passiveUnread: true })
    expect(applied.threads[1]?.unread).toBe(true)
    expect(applied.threads[1]?.passiveUnread).toBeUndefined()
    expect(applied.parentUnread).toEqual({ "forum-mix": false })
  })

  it("decouples parent text and forum channel unreads from child thread and post replies while preserving server rail and thread rows", () => {
    const childOnly = projectCommunityAttention([
      { scopeId: "th-text", channelId: "th-text", serverId: "srv-1", parentChannelId: "text-1", ordinaryUnread: true, lastUnreadSeq: 5, lastAttentionSeq: 5, attentionCount: 2 },
      { scopeId: "post-1", channelId: "post-1", serverId: "srv-1", parentChannelId: "forum-1", ordinaryUnread: true, lastUnreadSeq: 3, lastAttentionSeq: null, attentionCount: 0 },
    ])
    expect(childOnly.channels.get("srv-1")?.has("text-1")).toBe(false)
    expect(childOnly.channels.get("srv-1")?.has("forum-1")).toBe(false)
    expect(childOnly.activeChannels.get("srv-1")?.has("text-1")).toBe(false)
    expect(childOnly.activeChannels.get("srv-1")?.has("forum-1")).toBe(false)
    expect(childOnly.parents.get("srv-1")).toBeUndefined()
    expect(childOnly.scopes.has("th-text")).toBe(true)
    expect(childOnly.scopes.has("post-1")).toBe(true)
    expect(childOnly.activeScopes.has("th-text")).toBe(true)
    expect(childOnly.activeScopes.has("post-1")).toBe(true)
    expect(childOnly.servers.get("srv-1")).toEqual({ unread: true, mentions: 2 })

    const appliedChildOnly = applyForumSidebarAttention(
      {
        parentIds: ["text-1", "forum-1"],
        threads: [
          { id: "th-text", parentChannelId: "text-1", parentMessageId: "m1", title: "Side thread", activityAt: "", expiresAt: "", unread: false },
          { id: "post-1", parentChannelId: "forum-1", parentMessageId: "m2", title: "Forum post", activityAt: "", expiresAt: "", unread: false },
        ],
      },
      "srv-1",
      [
        { scopeId: "th-text", channelId: "th-text", serverId: "srv-1", parentChannelId: "text-1", ordinaryUnread: true, lastUnreadSeq: 5, lastAttentionSeq: 5, attentionCount: 2 },
        { scopeId: "post-1", channelId: "post-1", serverId: "srv-1", parentChannelId: "forum-1", ordinaryUnread: true, lastUnreadSeq: 3, lastAttentionSeq: null, attentionCount: 0 },
      ],
    )
    expect(appliedChildOnly.parentUnread).toEqual({ "text-1": false, "forum-1": false })
    expect(appliedChildOnly.threads.map((thread) => [thread.id, thread.unread])).toEqual([
      ["th-text", true],
      ["post-1", true],
    ])

    const parentOwnAndPassiveMixed = projectCommunityAttention([
      { scopeId: "text-1", channelId: "text-1", serverId: "srv-1", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 9, lastAttentionSeq: null, attentionCount: 0 },
      { scopeId: "forum-1", channelId: "forum-1", serverId: "srv-1", parentChannelId: null, ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 4, lastAttentionSeq: null, attentionCount: 0 },
      { scopeId: "post-1", channelId: "post-1", serverId: "srv-1", parentChannelId: "forum-1", ordinaryUnread: true, lastUnreadSeq: 7, lastAttentionSeq: null, attentionCount: 0 },
    ])
    expect(parentOwnAndPassiveMixed.channels.get("srv-1")?.has("text-1")).toBe(true)
    expect(parentOwnAndPassiveMixed.activeChannels.get("srv-1")?.has("text-1")).toBe(true)
    expect(parentOwnAndPassiveMixed.channels.get("srv-1")?.has("forum-1")).toBe(true)
    expect(parentOwnAndPassiveMixed.activeChannels.get("srv-1")?.has("forum-1")).toBe(false)
    expect(parentOwnAndPassiveMixed.parents.get("srv-1")?.has("text-1")).toBe(true)
    expect(parentOwnAndPassiveMixed.parents.get("srv-1")?.has("forum-1")).toBe(true)
    expect(parentOwnAndPassiveMixed.servers.get("srv-1")).toEqual({ unread: true, mentions: 0 })
  })

  it("projects passiveUnread DMs and rolls up passive group DM side threads to their parent group DM", () => {
    const dmAttention = projectDmAttention([
      {
        scopeId: "dm-muted",
        channelId: "dm-muted",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
      {
        scopeId: "gdm-thread-muted",
        channelId: "gdm-thread-muted",
        serverId: null,
        parentChannelId: "gdm-parent",
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 2,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
    ])

    expect(dmAttention.unreadChannelIds.has("dm-muted")).toBe(true)
    expect(dmAttention.unreadChannelIds.has("gdm-parent")).toBe(true)
    expect(dmAttention.unreadChannelIds.has("gdm-thread-muted")).toBe(true)
    expect(dmAttention.lastUnreadSeqByChannelId.get("dm-muted")).toBe(4)
  })

  it("excludes work_thread scopes from projectDmAttention so workbench unreads never pollute DM badges", () => {
    const dmAttention = projectDmAttention([
      {
        scopeId: "wt-1",
        channelId: "wt-1",
        kind: "work_thread",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        passiveUnread: true,
        lastUnreadSeq: 5,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
      {
        scopeId: "wt-wait",
        channelId: "wt-wait",
        kind: "work_thread",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: false,
        needsInput: true,
        lastUnreadSeq: 0,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
    ])

    expect(dmAttention.unreadChannelIds.size).toBe(0)
    expect(dmAttention.lastUnreadSeqByChannelId.size).toBe(0)
  })
})
