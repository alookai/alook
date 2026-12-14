import { describe, expect, it } from "vitest"
import type { AccountAttentionSnapshot } from "@alook/shared"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import {
  absorbPassiveUnreadBumpInMemory,
  captureCommunityLiveSnapshotToken,
  clearAttentionOptimistically,
  ingestAttentionSnapshot,
  publishCommunityLiveSnapshot,
} from "./sync"
import { retireCommunityNotificationScope } from "./sync-retire"

describe("work_thread attention sync invariants", () => {
  it("preserves needsInput work_thread scopes across readStates, mark-all-read optimistic clear, and scope retirement, and never swallows work_thread passive bumps", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")

    // Viewer already sent Prompt #1 (lastReadSeq = 1) on wt-wait
    await publishCommunityLiveSnapshot(client, {
      snapshot: {
        kind: "read-state",
        data: {
          revision: 1,
          readStates: [
            {
              channelId: "wt-wait",
              lastReadMessageId: "m-u1",
              lastReadAt: "2026-10-01T00:00:00.000Z",
              lastReadSeq: 1,
            },
          ],
        },
      },
      proof: {
        kind: "read-state",
        token: captureCommunityLiveSnapshotToken(client),
        signal: undefined,
        requestGeneration: 1,
        currentRequestGeneration: 1,
        targetRevision: 1,
      },
    })

    const snapshot: AccountAttentionSnapshot = {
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
          lastUnreadSeq: 3,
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
        dms: [],
        workThreads: [
          {
            channelId: "wt-wait",
            projectId: null,
            machineId: "mach-1",
            title: "Waiting",
            status: "waiting_input",
            lastMessageAt: "2026-10-01T00:00:00.000Z",
            lastUnreadSeq: 0,
            unreadCount: 0,
            pendingInput: null,
          },
          {
            channelId: "wt-done",
            projectId: null,
            machineId: "mach-1",
            title: "Completed",
            status: "idle",
            lastMessageAt: "2026-10-01T00:01:00.000Z",
            lastUnreadSeq: 3,
            unreadCount: 1,
            pendingInput: null,
          },
        ],
        profiles: [],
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
            name: "Waiting",
            topic: "",
            parentChannelId: null,
            parentMessageId: null,
            creatorId: "viewer",
            position: 0,
            archived: false,
            createdAt: "2026-10-01T00:00:00.000Z",
            lastMessageAt: "2026-10-01T00:00:00.000Z",
            messageCount: 1,
          },
          {
            id: "wt-done",
            type: "work_thread",
            serverId: null,
            categoryId: null,
            name: "Completed",
            topic: "",
            parentChannelId: null,
            parentMessageId: null,
            creatorId: "viewer",
            position: 0,
            archived: false,
            createdAt: "2026-10-01T00:00:00.000Z",
            lastMessageAt: "2026-10-01T00:01:00.000Z",
            messageCount: 3,
          },
        ],
        memberships: [
          { channelId: "wt-wait", userId: "viewer", relation: "access", source: "explicit" },
          { channelId: "wt-done", userId: "viewer", relation: "access", source: "explicit" },
        ],
        profiles: [],
        messages: [],
      },
    }

    // 1. Ingesting snapshot preserves wt-wait even though readStates has lastReadSeq = 1 > lastUnreadSeq = 0
    ingestAttentionSnapshot(registry, snapshot)
    expect(registry.collections.attentionScopes.get("wt-wait")).toMatchObject({
      scopeId: "wt-wait",
      kind: "work_thread",
      needsInput: true,
      ordinaryUnread: false,
      lastUnreadSeq: 0,
    })
    expect(registry.collections.attentionScopes.get("wt-done")).toMatchObject({
      scopeId: "wt-done",
      kind: "work_thread",
      ordinaryUnread: true,
      lastUnreadSeq: 3,
    })

    // 2. absorbPassiveUnreadBumpInMemory never swallows work_thread bumps so unreadCount / needsInput always refresh
    expect(absorbPassiveUnreadBumpInMemory(client, "wt-done", undefined)).toBe(false)
    expect(absorbPassiveUnreadBumpInMemory(client, "wt-wait", undefined)).toBe(false)

    // 3. Optimistic Mark All Read clears wt-done while keeping wt-wait alive
    clearAttentionOptimistically(registry)
    expect(registry.collections.attentionScopes.get("wt-done")).toBeUndefined()
    expect(registry.collections.attentionScopes.get("wt-wait")).toMatchObject({
      scopeId: "wt-wait",
      needsInput: true,
      ordinaryUnread: false,
      lastUnreadSeq: 0,
    })

    // 4. Retiring notification scope preserves wt-wait because needsInput is true
    retireCommunityNotificationScope(registry, "wt-wait")
    expect(registry.collections.attentionScopes.get("wt-wait")).toMatchObject({
      scopeId: "wt-wait",
      needsInput: true,
      ordinaryUnread: false,
      lastUnreadSeq: 0,
    })
  })
})
