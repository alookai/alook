import { createElement } from "react"
import { describe, expect, it } from "vitest"
import type { AccountAttentionSnapshot } from "@alook/shared"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityDbProvider, useDmAttentionScopes } from "./projections"
import { ingestAttentionSnapshot, retireCommunityChannelReading } from "./sync"
import {
  getIncludedWorkThreads,
  projectWorkThreadAttention,
  useIncludedWorkThreads,
  useWorkThreadAttentionScopes,
  useWorkbenchRailBadge,
} from "./work-thread-attention"

function buildSnapshot(): AccountAttentionSnapshot {
  return {
    scopes: [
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
      {
        scopeId: "wt-done",
        channelId: "wt-done",
        kind: "work_thread",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        passiveUnread: true,
        lastUnreadSeq: 4,
        unreadCount: 2,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
      {
        scopeId: "dm-1",
        channelId: "dm-1",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 9,
        unreadCount: 1,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
    ],
    items: [],
    limit: 100,
    truncated: false,
    included: {
      servers: [],
      channels: [],
      dms: [
        {
          id: "dm-1",
          userId: "peer-1",
          name: "Maya",
          discriminator: "1042",
          avatar: "M",
          avatarVersion: 0,
          lastMessageAt: "2026-12-14T10:00:00.000Z",
          lastUnreadSeq: 9,
        },
      ],
      workThreads: [
        {
          channelId: "wt-wait",
          projectId: "proj-1",
          machineId: "mach-1",
          title: "Waiting thread",
          status: "waiting_input",
          lastMessageAt: "2026-12-14T10:05:00.000Z",
          lastUnreadSeq: 0,
          unreadCount: 0,
          pendingInput: null,
        },
        {
          channelId: "wt-done",
          projectId: null,
          machineId: "mach-1",
          title: "Completed thread",
          status: "idle",
          lastMessageAt: "2026-12-14T10:02:00.000Z",
          lastUnreadSeq: 4,
          unreadCount: 2,
          pendingInput: null,
        },
      ],
      profiles: [
        {
          userId: "peer-1",
          name: "Maya",
          discriminator: "1042",
          avatar: "M",
          avatarVersion: 0,
        },
      ],
      messages: [],
    },
    resources: {
      viewerId: "viewer",
      servers: [],
      serverMemberships: [],
      channels: [
        {
          id: "wt-wait",
          type: "work_thread",
          serverId: null,
          categoryId: null,
          name: "Waiting thread",
          topic: "",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: "viewer",
          position: 0,
          archived: false,
          createdAt: "2026-12-14T09:00:00.000Z",
          lastMessageAt: "2026-12-14T10:05:00.000Z",
          messageCount: 1,
        },
        {
          id: "wt-done",
          type: "work_thread",
          serverId: null,
          categoryId: null,
          name: "Completed thread",
          topic: "",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: "viewer",
          position: 0,
          archived: false,
          createdAt: "2026-12-14T09:00:00.000Z",
          lastMessageAt: "2026-12-14T10:02:00.000Z",
          messageCount: 4,
        },
        {
          id: "dm-1",
          type: "dm",
          serverId: null,
          categoryId: null,
          name: null,
          topic: "",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: "viewer",
          position: 0,
          archived: false,
          createdAt: "2026-12-14T09:00:00.000Z",
          lastMessageAt: "2026-12-14T10:00:00.000Z",
          messageCount: 9,
        },
      ],
      memberships: [
        { channelId: "wt-wait", userId: "viewer", relation: "access", source: "explicit" },
        { channelId: "wt-done", userId: "viewer", relation: "access", source: "explicit" },
        { channelId: "dm-1", userId: "viewer", relation: "access", source: "explicit" },
      ],
      profiles: [
        {
          id: "peer-1",
          name: "Maya",
          discriminator: "1042",
          avatar: "M",
          avatarVersion: 0,
        },
      ],
      messages: [],
    },
  }
}

describe("work-thread-attention projection", () => {
  it("separates needsInput and completed scopes and keeps useDmAttentionScopes strictly DM-only", async () => {
    const { registry } = await createCommunityQueryOwner("viewer")
    const snapshot = buildSnapshot()

    const pure = projectWorkThreadAttention(snapshot.scopes)
    expect(pure.needsInput.map((s) => s.channelId)).toEqual(["wt-wait"])
    expect(pure.completed.map((s) => s.channelId)).toEqual(["wt-done"])
    expect(pure.needsInputCount).toBe(1)
    expect(pure.completedUnreadCount).toBe(1)
    expect(pure.unreadCount).toBe(2)

    const wrapper = ({ children }: { children: React.ReactNode }) =>
      createElement(CommunityDbProvider, { registry }, children)

    const { result } = renderHook(
      () => ({
        dmScopes: useDmAttentionScopes(),
        workScopes: useWorkThreadAttentionScopes(),
        included: useIncludedWorkThreads(),
        badge: useWorkbenchRailBadge(),
      }),
      { wrapper },
    )

    act(() => {
      ingestAttentionSnapshot(registry, snapshot)
    })

    await waitFor(() => {
      expect(result.current.workScopes).toHaveLength(2)
    })

    expect(result.current.dmScopes.map((s) => s.channelId)).toEqual(["dm-1"])
    expect(result.current.badge).toEqual({
      unreadCount: 2,
      needsInputCount: 1,
      completedUnreadCount: 1,
      hasAttention: true,
    })
    expect(result.current.included.get("wt-wait")?.title).toBe("Waiting thread")
    expect(result.current.included.get("wt-done")?.status).toBe("idle")

    act(() => {
      retireCommunityChannelReading(registry, "wt-done", { reason: "resource-deleted", serverId: null })
    })

    await waitFor(() => {
      expect(result.current.badge.unreadCount).toBe(1)
    })
    expect(getIncludedWorkThreads(registry).has("wt-done")).toBe(false)
    expect(getIncludedWorkThreads(registry).has("wt-wait")).toBe(true)
  })
})
