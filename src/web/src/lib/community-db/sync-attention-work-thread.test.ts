import { hashKey } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import type { AccountAttentionSnapshot } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import {
  absorbPassiveUnreadBumpInMemory,
  captureCommunityLiveSnapshotToken,
  clearAttentionOptimistically,
  clearAttentionScopeOptimistically,
  ingestAttentionSnapshot,
  ingestMessages,
  publishCommunityLiveSnapshot,
} from "./sync"
import { messageResourceFixture } from "@/test/community-resource-fixtures"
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

  it("uses O(1) message lookups in clearAttentionScopeOptimistically and short-circuits when items are empty or readTarget.seq is present", async () => {
    const { registry } = await createCommunityQueryOwner("viewer")
    const emptyResources = {
      viewerId: "viewer",
      servers: [],
      serverMemberships: [],
      channels: [],
      memberships: [],
      profiles: [],
      messages: [],
    }
    const emptyIncluded = { servers: [], channels: [], dms: [], profiles: [], messages: [] }
    ingestMessages(registry, "ch-1", [
      messageResourceFixture({ id: "m-read-target", channelId: "ch-1", seq: 4 }),
      messageResourceFixture({ id: "m-lookup", channelId: "ch-1", seq: 5 }),
      messageResourceFixture({ id: "m-surviving", channelId: "ch-1", seq: 9 }),
    ])

    // 1. Scopes with empty items or items already carrying readTarget.seq -> zero messages collection reads (RED on origin/main)
    ingestAttentionSnapshot(registry, {
      scopes: [
        {
          scopeId: "ch-empty",
          channelId: "ch-empty",
          serverId: "s1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 3,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
        {
          scopeId: "ch-forum",
          channelId: "ch-forum",
          serverId: "s1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 4,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
      ],
      items: [
        {
          id: "forum_post:post-1",
          kind: "forum_post",
          sourceId: "post-1",
          scopeId: "ch-forum",
          messageId: "m-read-target",
          actorUserId: null,
          childChannelId: "post-1",
          openerSeq: 4,
          readTarget: { channelId: "ch-forum", seq: 4 },
          createdAt: "2026-10-01T00:00:04.000Z",
        },
      ],
      limit: 100,
      truncated: false,
      included: emptyIncluded,
      resources: emptyResources,
    })

    const valuesSpy = vi.spyOn(registry.collections.messages, "values")
    const messagesHash = hashKey(communityKeys.communityDbCollection(registry.scopeId, "messages"))
    const cacheGetSpy = vi.spyOn(registry.queryClient.getQueryCache(), "get")
    const messageCollectionReads = () =>
      cacheGetSpy.mock.calls.filter(([hash]) => hash === messagesHash)

    clearAttentionScopeOptimistically(registry, "ch-empty", 3)
    expect(valuesSpy).not.toHaveBeenCalled()
    expect(messageCollectionReads()).toHaveLength(0)

    const forumSnapshot = clearAttentionScopeOptimistically(registry, "ch-forum", 4)
    expect(valuesSpy).not.toHaveBeenCalled()
    expect(messageCollectionReads()).toHaveLength(0)
    expect(forumSnapshot.itemIds).toEqual(new Set(["forum_post:post-1"]))

    // 2. Scope whose items lack readTarget.seq -> O(1) lookup via readCommunityCollectionRow (never full-table Map scan)
    ingestAttentionSnapshot(registry, {
      scopes: [
        {
          scopeId: "ch-1",
          channelId: "ch-1",
          serverId: "s1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 9,
          lastAttentionSeq: 9,
          attentionCount: 2,
        },
      ],
      items: [
        {
          id: "reply:lookup",
          kind: "reply",
          sourceId: "lookup",
          scopeId: "ch-1",
          messageId: "m-lookup",
          actorUserId: "u2",
          createdAt: "2026-10-01T00:00:05.000Z",
        },
        {
          id: "mention:surviving",
          kind: "mention",
          sourceId: "surviving",
          scopeId: "ch-1",
          messageId: "m-surviving",
          actorUserId: "u2",
          createdAt: "2026-10-01T00:00:09.000Z",
        },
      ],
      limit: 100,
      truncated: false,
      included: emptyIncluded,
      resources: emptyResources,
    })

    const snapshot = clearAttentionScopeOptimistically(registry, "ch-1", 6)
    expect(valuesSpy).not.toHaveBeenCalled()
    expect(snapshot.itemIds).toEqual(new Set(["reply:lookup"]))
    expect(snapshot.clearedAttentionCount).toBe(1)
  })
})
