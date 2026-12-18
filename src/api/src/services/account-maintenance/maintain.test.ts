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
  scheduleWorkSessionClose: vi.fn(),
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

vi.mock("../work-thread", () => ({
  scheduleWorkSessionClose: mocks.scheduleWorkSessionClose,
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
    expect(mocks.scheduleWorkSessionClose).toHaveBeenCalledTimes(1)
    expect(mocks.scheduleWorkSessionClose).toHaveBeenCalledWith(
      expect.anything(),
      ctx,
      "mach_1",
      "wt_expired_1",
      { cleanupScratch: true },
    )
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
})
