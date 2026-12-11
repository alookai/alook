import { describe, expect, it } from "vitest"
import { forumSidebarCandidates, projectForumSidebarStructure, resolveSidebarThreadTitle } from "./forum-sidebar"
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
