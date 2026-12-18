import { WORK_THREAD_ARCHIVED_TTL_MS, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mocks = vi.hoisted(() => ({
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
  listPendingAccountDeletions: vi.fn(async () => []),
  listPendingBillingOrdersForRecovery: vi.fn(async () => []),
  listBillingRecoveryPage: vi.fn(async () => []),
  listDuePendingMediaCleanup: vi.fn(async () => []),
  listAttachmentGcPage: vi.fn(async () => []),
  pruneExpiredQueueDlqRecords: vi.fn(async () => 0),
  pruneExpiredIdempotencyKeys: vi.fn(async () => 0),
  listExpiredArchivedWorkThreads: vi.fn<(...args: unknown[]) => Promise<Array<{ channelId: string; ownerUserId: string; machineId: string | null }>>>(async () => []),
  listChannelMemberUserIds: vi.fn<(...args: unknown[]) => Promise<string[]>>(async () => []),
  deleteChannelWithMedia: vi.fn<(...args: unknown[]) => Promise<{ deleted: boolean; cleanupKeys: string[]; readStateRevisions: Array<{ userId: string; revision: number }> }>>(),
  cleanupOrEnqueueCommunityMedia: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  wsDoFetch: vi.fn<(...args: unknown[]) => Promise<Response>>(async () => new Response(JSON.stringify({ sent: 1, unsupported: 0 }), { status: 200 })),
  broadcastToUserSafe: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  broadcastDeliveriesSafe: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  fanOutToUsers: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
}))

vi.mock("../db", () => ({
  getPrimaryDb: mocks.getPrimaryDb,
}))

vi.mock("../media-cleanup", () => ({
  cleanupOrEnqueueCommunityMedia: mocks.cleanupOrEnqueueCommunityMedia,
  communityMediaCleanupErrorCategory: vi.fn(() => "unknown"),
  deleteCommunityMediaObjects: vi.fn(async () => []),
}))

vi.mock("../ws-do-client", () => ({
  wsDoFetch: mocks.wsDoFetch,
}))

vi.mock("../fanout", () => ({
  broadcastToUserSafe: mocks.broadcastToUserSafe,
  broadcastDeliveriesSafe: mocks.broadcastDeliveriesSafe,
  fanOutToUsers: mocks.fanOutToUsers,
}))

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    queries: {
      ...actual.queries,
      accountDeletion: {
        ...actual.queries.accountDeletion,
        listPendingAccountDeletions: mocks.listPendingAccountDeletions,
      },
      billing: {
        ...actual.queries.billing,
        listPendingBillingOrdersForRecovery: mocks.listPendingBillingOrdersForRecovery,
        listBillingRecoveryPage: mocks.listBillingRecoveryPage,
      },
      reliability: {
        ...actual.queries.reliability,
        listDuePendingMediaCleanup: mocks.listDuePendingMediaCleanup,
        listAttachmentGcPage: mocks.listAttachmentGcPage,
        pruneExpiredQueueDlqRecords: mocks.pruneExpiredQueueDlqRecords,
        pruneExpiredIdempotencyKeys: mocks.pruneExpiredIdempotencyKeys,
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        listExpiredArchivedWorkThreads: mocks.listExpiredArchivedWorkThreads,
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listChannelMemberUserIds: mocks.listChannelMemberUserIds,
      },
      communityDeleteMedia: {
        ...actual.queries.communityDeleteMedia,
        deleteChannelWithMedia: mocks.deleteChannelWithMedia,
      },
    },
  }
})

import { maintainAccounts } from "./maintain"

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    CACHE_KV: {
      get: vi.fn(async () => null),
      put: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    } as unknown as KVNamespace,
    FILES_R2: {} as R2Bucket,
    COMMUNITY_MEDIA: { kind: "media-bucket" } as unknown as R2Bucket,
    WS_HUB: {} as DurableObjectNamespace,
    INTERNAL_SECRET: "secret",
  } as unknown as ApiEnv
}

describe("maintainAccounts archived work-thread 15-day TTL auto-purge", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listPendingAccountDeletions.mockResolvedValue([])
    mocks.listPendingBillingOrdersForRecovery.mockResolvedValue([])
    mocks.listDuePendingMediaCleanup.mockResolvedValue([])
    mocks.listAttachmentGcPage.mockResolvedValue([])
    mocks.listChannelMemberUserIds.mockResolvedValue(["u1", "bot1"])
  })

  it("purges expired archived threads with media cleanup, scratch session close, and WS fanout while skipping concurrently unarchived threads", async () => {
    const beforeMs = Date.now()
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([
      { channelId: "wt_expired_1", ownerUserId: "u1", machineId: "mach_1" },
      { channelId: "wt_raced_unarchive", ownerUserId: "u1", machineId: "mach_1" },
    ])
    mocks.deleteChannelWithMedia
      .mockResolvedValueOnce({
        deleted: true,
        cleanupKeys: ["att/wt_expired_1/a.png"],
        readStateRevisions: [{ userId: "u1", revision: 9 }],
      })
      .mockResolvedValueOnce({ deleted: false, cleanupKeys: [], readStateRevisions: [] })

    const ctx = { waitUntil: vi.fn() }
    await maintainAccounts(makeEnv(), ctx)

    expect(mocks.listExpiredArchivedWorkThreads).toHaveBeenCalledTimes(1)
    const [, cutoffIso, limit] = mocks.listExpiredArchivedWorkThreads.mock.calls[0] as unknown as [unknown, string, number]
    const cutoffMs = Date.parse(cutoffIso)
    expect(limit).toBe(50)
    expect(Math.abs((beforeMs - WORK_THREAD_ARCHIVED_TTL_MS) - cutoffMs)).toBeLessThan(5_000)

    expect(mocks.deleteChannelWithMedia).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      { channelId: "wt_expired_1", serverId: null, requireWorkThreadArchivedBefore: cutoffIso },
    )
    expect(mocks.deleteChannelWithMedia).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      { channelId: "wt_raced_unarchive", serverId: null, requireWorkThreadArchivedBefore: cutoffIso },
    )

    // Only the deleted expired thread triggers media cleanup, scratch close, and WS fanout
    expect(mocks.cleanupOrEnqueueCommunityMedia).toHaveBeenCalledTimes(1)
    expect(mocks.cleanupOrEnqueueCommunityMedia).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "media-bucket" }),
      ctx,
      expect.objectContaining({ keys: ["att/wt_expired_1/a.png"] }),
    )
    expect(mocks.wsDoFetch).toHaveBeenCalledTimes(1)
    expect(mocks.wsDoFetch).toHaveBeenCalledWith(
      expect.anything(),
      "/community-machine/by-id/mach_1/work/command",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ type: "work:session_close", channelId: "wt_expired_1", cleanupScratch: true }),
      }),
      expect.objectContaining({ type: "work:session_close" }),
    )
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1)
    expect(mocks.broadcastDeliveriesSafe).toHaveBeenCalledTimes(1)
    expect(mocks.fanOutToUsers).toHaveBeenCalledWith(
      expect.anything(),
      ["u1", "bot1"],
      expect.objectContaining({ type: WS_EVENTS.CHANNEL_DELETE, channelId: "wt_expired_1" }),
    )
    expect(mocks.broadcastDeliveriesSafe).toHaveBeenCalledWith(
      expect.anything(),
      [
        expect.objectContaining({
          userId: "u1",
          event: expect.objectContaining({ type: WS_EVENTS.READ_STATE_ADVANCED, revision: 9 }),
        }),
      ],
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      expect.objectContaining({ type: WS_EVENTS.WORK_THREAD_UPDATED, channelId: "wt_expired_1", deleted: true }),
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      expect.objectContaining({ type: WS_EVENTS.UNREAD_BUMP, channelId: "wt_expired_1" }),
    )
    // Concurrently unarchived thread emitted zero WS events
    for (const call of mocks.broadcastToUserSafe.mock.calls) {
      expect((call[2] as { channelId?: string }).channelId).not.toBe("wt_raced_unarchive")
    }
  })

  it("handles empty expired lists, single-recipient fanout, per-thread errors, pass-level query errors, and deadline cutoffs cleanly", async () => {
    // 1. Empty batch short-circuits without calling deleteChannelWithMedia
    mocks.listExpiredArchivedWorkThreads.mockResolvedValueOnce([])
    await maintainAccounts(makeEnv(), undefined)
    expect(mocks.deleteChannelWithMedia).not.toHaveBeenCalled()

    // 2. Single-recipient delete uses broadcastToUserSafe (no fanOutToUsers), and a throwing thread does not abort subsequent threads
    vi.clearAllMocks()
    mocks.listChannelMemberUserIds.mockResolvedValue(["u1"])
    mocks.listExpiredArchivedWorkThreads.mockResolvedValueOnce([
      { channelId: "wt_throws", ownerUserId: "u1", machineId: null },
      { channelId: "wt_solo", ownerUserId: "u1", machineId: null },
    ])
    mocks.deleteChannelWithMedia
      .mockRejectedValueOnce(new Error("transient D1 error"))
      .mockResolvedValueOnce({ deleted: true, cleanupKeys: [], readStateRevisions: [] })
    await maintainAccounts(makeEnv(), undefined)
    expect(mocks.deleteChannelWithMedia).toHaveBeenCalledTimes(2)
    expect(mocks.fanOutToUsers).not.toHaveBeenCalled()
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      expect.objectContaining({ type: WS_EVENTS.CHANNEL_DELETE, channelId: "wt_solo" }),
    )

    // 3. Pass-level list query failure is caught and does not abort maintenance
    vi.clearAllMocks()
    mocks.listExpiredArchivedWorkThreads.mockRejectedValueOnce(new Error("index query failed"))
    await expect(maintainAccounts(makeEnv(), undefined)).resolves.toBeUndefined()

    // 4. Deadline exceeded mid-batch stops processing remaining expired rows
    vi.clearAllMocks()
    let currentNow = 1_800_000_000_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow)
    try {
      mocks.listExpiredArchivedWorkThreads.mockResolvedValueOnce([
        { channelId: "wt_budget_1", ownerUserId: "u1", machineId: null },
        { channelId: "wt_budget_2", ownerUserId: "u1", machineId: null },
      ])
      mocks.deleteChannelWithMedia.mockImplementation(async () => {
        currentNow += 10 * 60_000
        return { deleted: true, cleanupKeys: [], readStateRevisions: [] }
      })
      await maintainAccounts(makeEnv(), undefined)
      expect(mocks.deleteChannelWithMedia).toHaveBeenCalledTimes(1)
    } finally {
      nowSpy.mockRestore()
    }
  })
})
