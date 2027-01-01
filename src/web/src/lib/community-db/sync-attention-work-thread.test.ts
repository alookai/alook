import { hashKey } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import type { AccountAttentionSnapshot } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import {
  absorbPassiveUnreadBumpInMemory,
  clearAttentionScopeOptimistically,
  ingestAttentionSnapshot,
  ingestMessages,
  ingestReadStateSnapshot,
} from "./sync"
import { messageResourceFixture } from "@/test/community-resource-fixtures"

describe("work_thread attention sync invariants", () => {
  it("strips work_thread scopes and orphan items on ingest without throwing on included.workThreads, preserves non-work attention, and purges warm-IDB work_thread rows", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")

    // Seed pre-existing warm-IDB work_thread row and verify read-state projection purges it cleanly.
    registry.queryClient.setQueryData(
      communityKeys.communityDbCollection(registry.scopeId, "attentionScopes"),
      [
        {
          scopeId: "wt-legacy",
          channelId: "wt-legacy",
          kind: "work_thread",
          serverId: null,
          parentChannelId: null,
          ordinaryUnread: true,
          needsInput: true,
          lastUnreadSeq: 2,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
      ],
    )
    await registry.collections.attentionScopes.preload()
    expect(registry.collections.attentionScopes.get("wt-legacy")).toBeDefined()
    ingestReadStateSnapshot(registry, { revision: 1, readStates: [] })
    expect(registry.collections.attentionScopes.get("wt-legacy")).toBeUndefined()

    const snapshot = {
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
        {
          scopeId: "dm-1",
          channelId: "dm-1",
          serverId: null,
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 5,
          unreadCount: 1,
          lastAttentionSeq: 5,
          attentionCount: 1,
        },
      ],
      items: [
        {
          id: "mention:wt-orphan",
          kind: "mention",
          sourceId: "wt-orphan",
          scopeId: "wt-done",
          messageId: "m-wt",
          actorUserId: "peer-1",
          createdAt: "2026-10-01T00:01:00.000Z",
        },
        {
          id: "mention:dm-live",
          kind: "mention",
          sourceId: "dm-live",
          scopeId: "dm-1",
          messageId: "m-dm",
          actorUserId: "peer-1",
          createdAt: "2026-10-01T00:02:00.000Z",
        },
      ],
      limit: 100,
      truncated: false,
      included: {
        servers: [],
        channels: [],
        dms: [
          {
            id: "dm-1",
            userId: "peer-1",
            name: "Peer",
            discriminator: "0001",
            avatar: "P",
            avatarVersion: 0,
            lastMessageAt: "2026-10-01T00:02:00.000Z",
            lastUnreadSeq: 5,
          },
        ],
        profiles: [
          { userId: "peer-1", name: "Peer", discriminator: "0001", avatar: "P", avatarVersion: 0 },
        ],
        messages: [],
      },
      resources: {
        viewerId: "viewer",
        servers: [],
        serverMemberships: [],
        channels: [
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
            createdAt: "2026-10-01T00:00:00.000Z",
            lastMessageAt: "2026-10-01T00:02:00.000Z",
            messageCount: 5,
          },
        ],
        memberships: [
          { channelId: "dm-1", userId: "viewer", relation: "access", source: "explicit" },
        ],
        profiles: [
          { id: "peer-1", name: "Peer", discriminator: "0001", avatar: "P", avatarVersion: 0 },
        ],
        messages: [],
      },
    } as unknown as AccountAttentionSnapshot

    expect(() => ingestAttentionSnapshot(registry, snapshot)).not.toThrow()
    expect(registry.collections.attentionScopes.get("wt-wait")).toBeUndefined()
    expect(registry.collections.attentionScopes.get("wt-done")).toBeUndefined()
    expect(registry.collections.attentionScopes.get("dm-1")).toMatchObject({
      scopeId: "dm-1",
      ordinaryUnread: true,
      attentionCount: 1,
    })
    expect(registry.collections.attentionItems.get("mention:wt-orphan")).toBeUndefined()
    expect(registry.collections.attentionItems.get("mention:dm-live")).toBeDefined()
    expect(absorbPassiveUnreadBumpInMemory(client, "wt-done", undefined)).toBe(false)

    // P1-3(a): onMutated fires ONLY when lastUnreadSeq actually advances (not on undefined or <= seq)
    const onMutated = vi.fn()
    expect(absorbPassiveUnreadBumpInMemory(client, "dm-1", undefined, onMutated)).toBe(true)
    expect(absorbPassiveUnreadBumpInMemory(client, "dm-1", 4, onMutated)).toBe(true)
    expect(onMutated).not.toHaveBeenCalled()
    expect(absorbPassiveUnreadBumpInMemory(client, "dm-1", 9, onMutated)).toBe(true)
    expect(onMutated).toHaveBeenCalledTimes(1)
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
