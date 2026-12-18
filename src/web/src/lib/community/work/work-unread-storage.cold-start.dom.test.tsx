import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AccountAttentionSnapshot, WorkThreadSummary } from "@alook/shared"
import { act, renderHook } from "@/test/react-dom-harness"

const OWNER_ID = "user-cold-42"
const STORAGE_KEY = `alook:work-threads:unread:${OWNER_ID}`

function makeWorkThreadSnapshot(channelId: string, lastMessageAt: string, lastUnreadSeq: number): AccountAttentionSnapshot {
  return {
    scopes: [
      {
        scopeId: channelId,
        channelId,
        kind: "work_thread",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        passiveUnread: true,
        lastUnreadSeq,
        unreadCount: 1,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
    ],
    items: [],
    limit: 50,
    truncated: false,
    included: {
      servers: [],
      channels: [],
      dms: [],
      workThreads: [
        {
          channelId,
          projectId: "proj-1",
          machineId: "mach-1",
          title: channelId,
          status: "idle",
          lastMessageAt,
          lastUnreadSeq,
          unreadCount: 1,
          pendingInput: null,
        },
      ],
      profiles: [],
      messages: [],
    },
    resources: {
      viewerId: OWNER_ID,
      servers: [],
      serverMemberships: [],
      channels: [
        {
          id: channelId,
          type: "work_thread",
          serverId: null,
          categoryId: null,
          name: channelId,
          topic: "",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: OWNER_ID,
          position: 0,
          archived: false,
          createdAt: "2026-12-12T07:00:00.000Z",
          lastMessageAt,
          messageCount: lastUnreadSeq,
        },
      ],
      memberships: [{ channelId, userId: OWNER_ID, relation: "access", source: "explicit" }],
      profiles: [],
      messages: [],
    },
  }
}

function makeWorkThreadSummary(channelId: string, lastMessageAt: string): WorkThreadSummary {
  return {
    channelId,
    title: channelId,
    projectId: "proj-1",
    machineId: "mach-1",
    cwd: "~/work/alook",
    gitBranch: "main",
    runtime: "claude",
    model: null,
    effort: null,
    status: "idle",
    activeTurnId: null,
    lastError: null,
    lastMessageAt,
    createdAt: "2026-12-12T07:00:00.000Z",
    updatedAt: lastMessageAt,
  }
}

describe("work-unread-storage cold-start /c/servers/* Inbox mark-read (unloaded use-work-threads-prefs)", () => {
  beforeEach(() => {
    vi.resetModules()
    window.localStorage.clear()
    window.localStorage.setItem("community:localStorageOwner", OWNER_ID)
  })

  it("advances user-scoped seenAt on single-thread Inbox mark-read before use-work-threads-prefs is ever imported and prevents unread-dot resurrection", async () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      seenAt: { "wt-cold-1": "2026-12-12T08:00:00.000Z" },
      unread: {},
    }))

    // Cold start on /c/<server>/<channel>: ONLY community-db sync is loaded; use-work-threads-prefs is NOT imported yet.
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { clearAttentionScopeOptimistically, ingestAttentionSnapshot } = await import("@/lib/community-db/sync-attention")
    const { registry } = await createCommunityQueryOwner(OWNER_ID)

    ingestAttentionSnapshot(registry, makeWorkThreadSnapshot("wt-cold-1", "2026-12-12T09:00:00.000Z", 5))
    clearAttentionScopeOptimistically(registry, "wt-cold-1", 5)

    // Assert localStorage updated immediately BEFORE use-work-threads-prefs is ever loaded
    const persisted = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as {
      seenAt?: Record<string, string>
      unread?: Record<string, true>
    }
    expect(persisted.seenAt?.["wt-cold-1"]).toBe("2026-12-12T09:00:00.000Z")
    expect(persisted.unread?.["wt-cold-1"]).toBeUndefined()

    // Now navigate to Workbench -> dynamically import use-work-threads-prefs and mount useWorkThreadUnread
    const { useWorkThreadUnread } = await import("@/hooks/community/use-work-threads-prefs")
    const threads = [makeWorkThreadSummary("wt-cold-1", "2026-12-12T09:00:00.000Z")]
    const hook = renderHook(() => useWorkThreadUnread(threads, null))
    try {
      expect(hook.result.current.unreadChannelIds.has("wt-cold-1")).toBe(false)
    } finally {
      hook.unmount()
    }
  })

  it("advances seenAt on cold-start Mark All Read ('all' mode) and restores localStorage + live hook state on optimistic rollback", async () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      seenAt: { "wt-all-1": "2026-12-12T08:00:00.000Z", "wt-rb-1": "2026-12-12T08:00:00.000Z" },
      unread: { "wt-rb-1": true },
    }))

    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const {
      clearAttentionOptimistically,
      clearAttentionScopeOptimistically,
      ingestAttentionSnapshot,
      restoreAttentionOptimisticSnapshot,
    } = await import("@/lib/community-db/sync-attention")
    const { registry } = await createCommunityQueryOwner(OWNER_ID)

    // 1. Cold-start Mark All Read ("all") advances wt-all-1 seenAt without use-work-threads-prefs loaded
    ingestAttentionSnapshot(registry, makeWorkThreadSnapshot("wt-all-1", "2026-12-12T09:30:00.000Z", 6))
    clearAttentionOptimistically(registry)

    const afterAll = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as {
      seenAt?: Record<string, string>
      unread?: Record<string, true>
    }
    expect(afterAll.seenAt?.["wt-all-1"]).toBe("2026-12-12T09:30:00.000Z")
    expect(afterAll.unread?.["wt-rb-1"]).toBeUndefined()

    // 2. Seed wt-rb-1 again, clear optimistically while prefs still unloaded, then load prefs mid-flight and roll back
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      seenAt: { "wt-all-1": "2026-12-12T09:30:00.000Z", "wt-rb-1": "2026-12-12T08:00:00.000Z" },
      unread: { "wt-rb-1": true },
    }))
    ingestAttentionSnapshot(registry, makeWorkThreadSnapshot("wt-rb-1", "2026-12-12T10:00:00.000Z", 7))
    const optimistic = clearAttentionScopeOptimistically(registry, "wt-rb-1", 7)

    const afterOptimistic = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as {
      seenAt?: Record<string, string>
      unread?: Record<string, true>
    }
    expect(afterOptimistic.seenAt?.["wt-rb-1"]).toBe("2026-12-12T10:00:00.000Z")
    expect(afterOptimistic.unread?.["wt-rb-1"]).toBeUndefined()

    // Load use-work-threads-prefs mid-flight -> sees cleared state for both threads
    const { useWorkThreadUnread } = await import("@/hooks/community/use-work-threads-prefs")
    const threads = [
      makeWorkThreadSummary("wt-all-1", "2026-12-12T09:30:00.000Z"),
      makeWorkThreadSummary("wt-rb-1", "2026-12-12T10:00:00.000Z"),
    ]
    const hook = renderHook(() => useWorkThreadUnread(threads, null))
    try {
      expect(hook.result.current.unreadChannelIds.has("wt-all-1")).toBe(false)
      expect(hook.result.current.unreadChannelIds.has("wt-rb-1")).toBe(false)

      // Optimistic rollback restores both localStorage and the mounted hook's unread dot
      act(() => {
        restoreAttentionOptimisticSnapshot(registry, optimistic)
      })
      const afterRollback = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as {
        seenAt?: Record<string, string>
        unread?: Record<string, true>
      }
      expect(afterRollback.seenAt?.["wt-rb-1"]).toBe("2026-12-12T08:00:00.000Z")
      expect(afterRollback.unread?.["wt-rb-1"]).toBe(true)
      expect(hook.result.current.unreadChannelIds.has("wt-rb-1")).toBe(true)
      expect(hook.result.current.unreadChannelIds.has("wt-all-1")).toBe(false)
    } finally {
      hook.unmount()
    }
  })

  it.each([
    ["+10m fast browser clock", 10 * 60 * 1000],
    ["-10m slow browser clock", -10 * 60 * 1000],
  ] as const)("re-baselines null-timestamp cold-start mark-read cleanly under %s without swallowing or resurrecting unreads", async (_label, skewMs) => {
    const serverT0 = "2026-12-12T09:00:00.000Z"
    const serverTNext = "2026-12-12T09:02:00.000Z"
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse(serverT0) + skewMs)
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
        seenAt: { "wt-skew-1": "2026-12-12T08:00:00.000Z" },
        unread: { "wt-skew-1": true },
      }))
      const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
      const { clearAttentionScopeOptimistically, ingestAttentionSnapshot } = await import("@/lib/community-db/sync-attention")
      const { registry } = await createCommunityQueryOwner(OWNER_ID)

      const nullSnapshot = makeWorkThreadSnapshot("wt-skew-1", serverT0, 5)
      nullSnapshot.included.workThreads![0]!.lastMessageAt = null
      nullSnapshot.resources.channels[0]!.lastMessageAt = null
      ingestAttentionSnapshot(registry, nullSnapshot)
      clearAttentionScopeOptimistically(registry, "wt-skew-1", 5)

      const { useWorkThreadUnread } = await import("@/hooks/community/use-work-threads-prefs")
      const hook = renderHook(
        ({ lastMessageAt }: { lastMessageAt: string }) => useWorkThreadUnread([makeWorkThreadSummary("wt-skew-1", lastMessageAt)], null),
        { initialProps: { lastMessageAt: serverT0 } },
      )
      try {
        expect(hook.result.current.unreadChannelIds.has("wt-skew-1")).toBe(false)
        hook.rerender({ lastMessageAt: serverTNext })
        expect(hook.result.current.unreadChannelIds.has("wt-skew-1")).toBe(true)
      } finally {
        hook.unmount()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
