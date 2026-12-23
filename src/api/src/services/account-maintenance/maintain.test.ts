import { WORK_THREAD_ARCHIVED_TTL_MS, WORK_THREAD_AUTO_ARCHIVE_TTL_MS, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { mockSharedDbQueries } from "../../routes/route-test-helpers"
import type { ApiEnv } from "../../types"

const mocks = vi.hoisted(() => ({
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
  listPendingAccountDeletions: vi.fn(async () => []),
  listPendingBillingOrdersForRecovery: vi.fn(async () => []),
  listBillingRecoveryPage: vi.fn(async () => []),
  listDuePendingMediaCleanup: vi.fn<(...args: unknown[]) => Promise<Array<{ r2Key: string; attempts: number }>>>(async () => []),
  findReferencedAttachmentMediaKeys: vi.fn<(...args: unknown[]) => Promise<Set<string>>>(async () => new Set()),
  deletePendingMediaCleanupKeys: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  reschedulePendingMediaCleanupKey: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  deleteCommunityMediaObjects: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  listAttachmentGcPage: vi.fn<(...args: unknown[]) => Promise<Array<{ id: string; r2Key: string; thumbnailR2Key: string | null; createdAt: string }>>>(async () => []),
  findBoundAttachmentIds: vi.fn<(...args: unknown[]) => Promise<Set<string>>>(async () => new Set()),
  deleteUnboundOrphanAttachments: vi.fn<(...args: unknown[]) => Promise<Array<{ id: string; r2Key: string; thumbnailR2Key: string | null }>>>(async () => []),
  pruneExpiredQueueDlqRecords: vi.fn(async () => 0),
  pruneExpiredIdempotencyKeys: vi.fn(async () => 0),
  listExpiredArchivedWorkThreads: vi.fn<(...args: unknown[]) => Promise<Array<{ channelId: string; ownerUserId: string; machineId: string | null }>>>(async () => []),
  listInactiveWorkThreadsForAutoArchive: vi.fn<(...args: unknown[]) => Promise<Array<{ channelId: string; ownerUserId: string; machineId: string | null }>>>(async () => []),
  autoArchiveInactiveWorkThread: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown> | null>>(async () => null),
  toWorkThreadSummary: vi.fn((record: Record<string, unknown>) => {
    const { ownerUserId: _owner, lastSettledTurnId: _settled, ...summary } = record
    return { ...summary, externalSessionId: record.externalSessionId ?? null }
  }),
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
  deleteCommunityMediaObjects: mocks.deleteCommunityMediaObjects,
}))

vi.mock("../ws-do-client", () => ({
  wsDoFetch: mocks.wsDoFetch,
}))

vi.mock("../fanout", () => ({
  broadcastToUserSafe: mocks.broadcastToUserSafe,
  broadcastDeliveriesSafe: mocks.broadcastDeliveriesSafe,
  fanOutToUsers: mocks.fanOutToUsers,
}))

vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    accountDeletion: { listPendingAccountDeletions: mocks.listPendingAccountDeletions },
    billing: {
      listPendingBillingOrdersForRecovery: mocks.listPendingBillingOrdersForRecovery,
      listBillingRecoveryPage: mocks.listBillingRecoveryPage,
    },
    reliability: {
      listDuePendingMediaCleanup: mocks.listDuePendingMediaCleanup,
      findReferencedAttachmentMediaKeys: mocks.findReferencedAttachmentMediaKeys,
      deletePendingMediaCleanupKeys: mocks.deletePendingMediaCleanupKeys,
      reschedulePendingMediaCleanupKey: mocks.reschedulePendingMediaCleanupKey,
      listAttachmentGcPage: mocks.listAttachmentGcPage,
      findBoundAttachmentIds: mocks.findBoundAttachmentIds,
      deleteUnboundOrphanAttachments: mocks.deleteUnboundOrphanAttachments,
      pruneExpiredQueueDlqRecords: mocks.pruneExpiredQueueDlqRecords,
      pruneExpiredIdempotencyKeys: mocks.pruneExpiredIdempotencyKeys,
    },
    communityWorkThread: {
      listExpiredArchivedWorkThreads: mocks.listExpiredArchivedWorkThreads,
      listInactiveWorkThreadsForAutoArchive: mocks.listInactiveWorkThreadsForAutoArchive,
      autoArchiveInactiveWorkThread: mocks.autoArchiveInactiveWorkThread,
      toWorkThreadSummary: mocks.toWorkThreadSummary,
    },
    communityChannel: { listChannelMemberUserIds: mocks.listChannelMemberUserIds },
    communityDeleteMedia: { deleteChannelWithMedia: mocks.deleteChannelWithMedia },
  }),
)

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
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([])
    mocks.listInactiveWorkThreadsForAutoArchive.mockResolvedValue([])
    mocks.autoArchiveInactiveWorkThread.mockResolvedValue(null)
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

  function resetMediaCleanupMocks(rows: Array<{ r2Key: string; attempts: number }>, referenced: string[] = []) {
    vi.clearAllMocks()
    mocks.listPendingAccountDeletions.mockResolvedValue([])
    mocks.listBillingRecoveryPage.mockResolvedValue([])
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([])
    mocks.listInactiveWorkThreadsForAutoArchive.mockResolvedValue([])
    mocks.listAttachmentGcPage.mockResolvedValue([])
    mocks.listDuePendingMediaCleanup.mockResolvedValueOnce(rows)
    mocks.findReferencedAttachmentMediaKeys.mockResolvedValueOnce(new Set(referenced))
  }

  it("batches unreferenced pending R2 deletes and falls back per-key with retry/exhaustion accounting on batch error", async () => {
    resetMediaCleanupMocks(
      [
        { r2Key: "att/ref.png", attempts: 0 },
        { r2Key: "att/a.png", attempts: 0 },
        { r2Key: "att/b.png", attempts: 1 },
      ],
      ["att/ref.png"],
    )
    await maintainAccounts(makeEnv(), undefined)

    expect(mocks.deleteCommunityMediaObjects).toHaveBeenCalledTimes(1)
    expect(mocks.deleteCommunityMediaObjects).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "media-bucket" }),
      ["att/a.png", "att/b.png"],
    )
    expect(mocks.deletePendingMediaCleanupKeys).toHaveBeenCalledWith(
      expect.anything(),
      ["att/ref.png", "att/a.png", "att/b.png"],
    )

    resetMediaCleanupMocks([
      { r2Key: "att/ok.png", attempts: 0 },
      { r2Key: "att/retry.png", attempts: 0 },
      { r2Key: "att/exhaust.png", attempts: 9 },
    ])
    mocks.deleteCommunityMediaObjects
      .mockRejectedValueOnce(new Error("batch fail"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("still failing"))
      .mockRejectedValueOnce(new Error("exhausted"))
    await maintainAccounts(makeEnv(), undefined)

    expect(mocks.deleteCommunityMediaObjects).toHaveBeenCalledTimes(4)
    expect(mocks.reschedulePendingMediaCleanupKey).toHaveBeenCalledTimes(1)
    expect(mocks.reschedulePendingMediaCleanupKey).toHaveBeenCalledWith(
      expect.anything(),
      "att/retry.png",
      expect.objectContaining({ attempts: 1 }),
    )
    expect(mocks.deletePendingMediaCleanupKeys).toHaveBeenCalledWith(
      expect.anything(),
      ["att/ok.png", "att/exhaust.png"],
    )
  })

  it("avoids double R2 delete on single-key failure, caps outage fallback probes, and flushes resolvedKeys on reschedule error/deadline", async () => {
    // 1. Single unreferenced key failing -> exactly 1 R2 delete attempt (no batch-then-fallback double call)
    resetMediaCleanupMocks([{ r2Key: "att/solo.png", attempts: 0 }])
    mocks.deleteCommunityMediaObjects.mockRejectedValueOnce(new Error("r2 single fail"))
    await maintainAccounts(makeEnv(), undefined)

    expect(mocks.deleteCommunityMediaObjects).toHaveBeenCalledTimes(1)
    expect(mocks.reschedulePendingMediaCleanupKey).toHaveBeenCalledTimes(1)
    expect(mocks.deletePendingMediaCleanupKeys).not.toHaveBeenCalled()

    // 2. Sustained R2 outage across 10 keys -> stops probing after 1 batch + 3 consecutive single failures (4 R2 calls total)
    resetMediaCleanupMocks(Array.from({ length: 10 }, (_, i) => ({ r2Key: `att/outage-${i}.png`, attempts: 0 })))
    mocks.deleteCommunityMediaObjects.mockRejectedValue(new Error("r2 outage"))
    await maintainAccounts(makeEnv(), undefined)

    expect(mocks.deleteCommunityMediaObjects).toHaveBeenCalledTimes(4)
    expect(mocks.reschedulePendingMediaCleanupKey).toHaveBeenCalledTimes(3)

    // 3. Already-resolved keys are flushed in finally even when reschedulePendingMediaCleanupKey throws
    resetMediaCleanupMocks(
      [
        { r2Key: "att/ref.png", attempts: 0 },
        { r2Key: "att/deleted-ok.png", attempts: 0 },
        { r2Key: "att/boom-reschedule.png", attempts: 0 },
        { r2Key: "att/unreached.png", attempts: 0 },
      ],
      ["att/ref.png"],
    )
    mocks.deleteCommunityMediaObjects
      .mockRejectedValueOnce(new Error("batch fail"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("single fail"))
    mocks.reschedulePendingMediaCleanupKey.mockRejectedValueOnce(new Error("d1 reschedule fail"))
    await maintainAccounts(makeEnv(), undefined)

    expect(mocks.deletePendingMediaCleanupKeys).toHaveBeenCalledWith(
      expect.anything(),
      ["att/ref.png", "att/deleted-ok.png"],
    )

    // 4. Deadline hit mid-fallback still flushes already-deleted keys and stops probing remaining rows
    resetMediaCleanupMocks([
      { r2Key: "att/first-ok.png", attempts: 0 },
      { r2Key: "att/past-deadline.png", attempts: 0 },
    ])
    let fakeNow = 1_000_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    try {
      mocks.deleteCommunityMediaObjects
        .mockRejectedValueOnce(new Error("batch fail"))
        .mockImplementationOnce(async () => { fakeNow += 5 * 60_000 })
      await maintainAccounts(makeEnv(), undefined)

      expect(mocks.deleteCommunityMediaObjects).toHaveBeenCalledTimes(2)
      expect(mocks.deletePendingMediaCleanupKeys).toHaveBeenCalledWith(
        expect.anything(),
        ["att/first-ok.png"],
      )
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("batches unbound orphan attachment deletes in one DB call, skips bound rows, and protects referenced R2 keys", async () => {
    vi.clearAllMocks()
    mocks.listPendingAccountDeletions.mockResolvedValue([])
    mocks.listBillingRecoveryPage.mockResolvedValue([])
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([])
    mocks.listInactiveWorkThreadsForAutoArchive.mockResolvedValue([])
    mocks.listDuePendingMediaCleanup.mockResolvedValue([])
    mocks.listAttachmentGcPage.mockResolvedValueOnce([
      { id: "att_bound", r2Key: "att/bound.png", thumbnailR2Key: null, createdAt: "2025-12-01T00:00:00.000Z" },
      { id: "att_orphan_1", r2Key: "att/o1.png", thumbnailR2Key: "att/o1-thumb.png", createdAt: "2025-12-01T00:01:00.000Z" },
      { id: "att_orphan_2", r2Key: "att/shared.png", thumbnailR2Key: null, createdAt: "2025-12-01T00:02:00.000Z" },
    ])
    mocks.findBoundAttachmentIds.mockResolvedValueOnce(new Set(["att_bound"]))
    mocks.deleteUnboundOrphanAttachments.mockResolvedValueOnce([
      { id: "att_orphan_1", r2Key: "att/o1.png", thumbnailR2Key: "att/o1-thumb.png" },
      { id: "att_orphan_2", r2Key: "att/shared.png", thumbnailR2Key: null },
    ])
    mocks.findReferencedAttachmentMediaKeys.mockResolvedValueOnce(new Set(["att/shared.png"]))

    await maintainAccounts(makeEnv(), undefined)

    expect(mocks.deleteUnboundOrphanAttachments).toHaveBeenCalledTimes(1)
    expect(mocks.deleteUnboundOrphanAttachments).toHaveBeenCalledWith(
      expect.anything(),
      ["att_orphan_1", "att_orphan_2"],
      expect.any(String),
    )
    expect(mocks.deleteCommunityMediaObjects).toHaveBeenCalledTimes(1)
    expect(mocks.deleteCommunityMediaObjects).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "media-bucket" }),
      ["att/o1.png", "att/o1-thumb.png"],
    )
  })

  it("purges expired ephemeral-transfer R2 blobs across paginated list pages while preserving active ones", async () => {
    vi.clearAllMocks()
    mocks.deleteCommunityMediaObjects.mockResolvedValue(undefined)
    mocks.listPendingAccountDeletions.mockResolvedValue([])
    mocks.listBillingRecoveryPage.mockResolvedValue([])
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([])
    mocks.listDuePendingMediaCleanup.mockResolvedValue([])
    mocks.listAttachmentGcPage.mockResolvedValue([])
    const now = Date.now()
    const env = makeEnv()
    const listMock = vi.fn()
      .mockResolvedValueOnce({
        objects: [
          { key: "ephemeral-transfer/tr_expired_p1", uploaded: new Date(now), customMetadata: { expiresAt: String(now - 1000) } },
          { key: "ephemeral-transfer/tr_active_p1", uploaded: new Date(now), customMetadata: { expiresAt: String(now + 60_000) } },
        ],
        truncated: true,
        cursor: "page_2_cursor",
      })
      .mockResolvedValueOnce({
        objects: [
          { key: "ephemeral-transfer/tr_old_p2", uploaded: new Date(now - 15 * 60_000) },
        ],
        truncated: false,
      })
    ;(env.COMMUNITY_MEDIA as unknown as { list: ReturnType<typeof vi.fn> }).list = listMock

    await maintainAccounts(env, undefined)

    expect(listMock).toHaveBeenCalledTimes(2)
    expect(listMock).toHaveBeenNthCalledWith(2, expect.objectContaining({ cursor: "page_2_cursor" }))
    expect(mocks.deleteCommunityMediaObjects).toHaveBeenNthCalledWith(1, env.COMMUNITY_MEDIA, ["ephemeral-transfer/tr_expired_p1"])
    expect(mocks.deleteCommunityMediaObjects).toHaveBeenNthCalledWith(2, env.COMMUNITY_MEDIA, ["ephemeral-transfer/tr_old_p2"])
  })
})

describe("maintainAccounts inactive work-thread 48-hour auto-archive", () => {
  const makeArchivedRecord = (overrides: Record<string, unknown> = {}) => ({
    channelId: "wt_inactive_1",
    ownerUserId: "u1",
    title: "Stale thread",
    projectId: null,
    machineId: "mach_1",
    cwd: null,
    gitBranch: null,
    runtime: "codex-app",
    model: null,
    effort: null,
    externalSessionId: null,
    status: "idle",
    activeTurnId: null,
    lastError: null,
    pinnedAt: null,
    archivedAt: "2026-12-24T01:17:00.000Z",
    queuedPrompts: [],
    lastUsage: null,
    totalUsage: null,
    lastMessageAt: "2026-12-20T00:00:00.000Z",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-24T01:17:00.000Z",
    ...overrides,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listPendingAccountDeletions.mockResolvedValue([])
    mocks.listPendingBillingOrdersForRecovery.mockResolvedValue([])
    mocks.listBillingRecoveryPage.mockResolvedValue([])
    mocks.listDuePendingMediaCleanup.mockResolvedValue([])
    mocks.listAttachmentGcPage.mockResolvedValue([])
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([])
    mocks.listInactiveWorkThreadsForAutoArchive.mockResolvedValue([])
    mocks.autoArchiveInactiveWorkThread.mockResolvedValue(null)
  })

  it("runs after 15d purge, uses 48h cutoff, closes session without scratch cleanup, emits WORK_THREAD_UPDATED + non-passive UNREAD_BUMP, and skips raced rows", async () => {
    const callOrder: string[] = []
    mocks.listExpiredArchivedWorkThreads.mockImplementationOnce(async () => {
      callOrder.push("purge")
      return []
    })
    const beforeMs = Date.now()
    mocks.listInactiveWorkThreadsForAutoArchive.mockImplementationOnce(async () => {
      callOrder.push("auto-archive")
      return [
        { channelId: "wt_inactive_1", ownerUserId: "u1", machineId: "mach_1" },
        { channelId: "wt_raced_active", ownerUserId: "u1", machineId: "mach_1" },
        { channelId: "wt_no_machine", ownerUserId: "u2", machineId: null },
      ]
    })
    mocks.autoArchiveInactiveWorkThread
      .mockResolvedValueOnce(makeArchivedRecord({ channelId: "wt_inactive_1", ownerUserId: "u1", machineId: "mach_1" }))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeArchivedRecord({ channelId: "wt_no_machine", ownerUserId: "u2", machineId: null }))

    const ctx = { waitUntil: vi.fn() }
    await maintainAccounts(makeEnv(), ctx)

    expect(callOrder).toEqual(["purge", "auto-archive"])
    expect(mocks.listInactiveWorkThreadsForAutoArchive).toHaveBeenCalledTimes(1)
    const [, cutoffIso, limit] = mocks.listInactiveWorkThreadsForAutoArchive.mock.calls[0] as unknown as [unknown, string, number]
    const cutoffMs = Date.parse(cutoffIso)
    expect(limit).toBe(50)
    expect(Math.abs((beforeMs - WORK_THREAD_AUTO_ARCHIVE_TTL_MS) - cutoffMs)).toBeLessThan(5_000)

    expect(mocks.autoArchiveInactiveWorkThread).toHaveBeenNthCalledWith(1, expect.anything(), {
      channelId: "wt_inactive_1",
      ownerUserId: "u1",
      cutoffIso,
    })
    expect(mocks.autoArchiveInactiveWorkThread).toHaveBeenNthCalledWith(2, expect.anything(), {
      channelId: "wt_raced_active",
      ownerUserId: "u1",
      cutoffIso,
    })
    expect(mocks.autoArchiveInactiveWorkThread).toHaveBeenNthCalledWith(3, expect.anything(), {
      channelId: "wt_no_machine",
      ownerUserId: "u2",
      cutoffIso,
    })

    // Only wt_inactive_1 (with machineId) dispatches work:session_close, and WITHOUT cleanupScratch
    expect(mocks.wsDoFetch).toHaveBeenCalledTimes(1)
    expect(mocks.wsDoFetch).toHaveBeenCalledWith(
      expect.anything(),
      "/community-machine/by-id/mach_1/work/command",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ type: "work:session_close", channelId: "wt_inactive_1" }),
      }),
      expect.objectContaining({ type: "work:session_close" }),
    )
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1)

    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      expect.objectContaining({
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId: "wt_inactive_1",
        thread: expect.objectContaining({ channelId: "wt_inactive_1", archivedAt: "2026-12-24T01:17:00.000Z" }),
      }),
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      {
        type: WS_EVENTS.UNREAD_BUMP,
        userId: "u1",
        channelId: "wt_inactive_1",
      },
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "u2",
      expect.objectContaining({
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId: "wt_no_machine",
      }),
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "u2",
      {
        type: WS_EVENTS.UNREAD_BUMP,
        userId: "u2",
        channelId: "wt_no_machine",
      },
    )

    // Concurrently modified thread emitted zero WS events
    for (const call of mocks.broadcastToUserSafe.mock.calls) {
      expect((call[2] as { channelId?: string }).channelId).not.toBe("wt_raced_active")
    }
  })

  it("handles empty lists, per-row errors, pass-level query errors, and deadline budgets cleanly", async () => {
    // 1. Empty batch short-circuits
    mocks.listInactiveWorkThreadsForAutoArchive.mockResolvedValueOnce([])
    await maintainAccounts(makeEnv(), undefined)
    expect(mocks.autoArchiveInactiveWorkThread).not.toHaveBeenCalled()

    // 2. Per-row error does not abort subsequent threads
    vi.clearAllMocks()
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([])
    mocks.listInactiveWorkThreadsForAutoArchive.mockResolvedValueOnce([
      { channelId: "wt_throws", ownerUserId: "u1", machineId: null },
      { channelId: "wt_ok", ownerUserId: "u1", machineId: null },
    ])
    mocks.autoArchiveInactiveWorkThread
      .mockRejectedValueOnce(new Error("transient D1 error"))
      .mockResolvedValueOnce(makeArchivedRecord({ channelId: "wt_ok", ownerUserId: "u1", machineId: null }))
    await maintainAccounts(makeEnv(), undefined)
    expect(mocks.autoArchiveInactiveWorkThread).toHaveBeenCalledTimes(2)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      expect.objectContaining({ type: WS_EVENTS.WORK_THREAD_UPDATED, channelId: "wt_ok" }),
    )

    // 3. Pass-level list failure is caught without aborting maintenance
    vi.clearAllMocks()
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([])
    mocks.listInactiveWorkThreadsForAutoArchive.mockRejectedValueOnce(new Error("index query failed"))
    await expect(maintainAccounts(makeEnv(), undefined)).resolves.toBeUndefined()

    // 4. Mid-batch deadline cutoff stops processing remaining inactive rows
    vi.clearAllMocks()
    mocks.listExpiredArchivedWorkThreads.mockResolvedValue([])
    let currentNow = 1_800_000_000_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow)
    try {
      mocks.listInactiveWorkThreadsForAutoArchive.mockResolvedValueOnce([
        { channelId: "wt_budget_1", ownerUserId: "u1", machineId: null },
        { channelId: "wt_budget_2", ownerUserId: "u1", machineId: null },
      ])
      mocks.autoArchiveInactiveWorkThread.mockImplementationOnce(async () => {
        currentNow += 10 * 60_000
        return makeArchivedRecord({ channelId: "wt_budget_1", ownerUserId: "u1", machineId: null })
      })
      await maintainAccounts(makeEnv(), undefined)
      expect(mocks.autoArchiveInactiveWorkThread).toHaveBeenCalledTimes(1)
    } finally {
      nowSpy.mockRestore()
    }

    // 5. Already-exhausted deadline from purge pass skips auto-archive pass completely
    vi.clearAllMocks()
    let exhaustedNow = 1_800_000_000_000
    const exhaustedSpy = vi.spyOn(Date, "now").mockImplementation(() => exhaustedNow)
    try {
      mocks.listExpiredArchivedWorkThreads.mockImplementationOnce(async () => {
        exhaustedNow += 10 * 60_000
        return []
      })
      await maintainAccounts(makeEnv(), undefined)
      expect(mocks.listInactiveWorkThreadsForAutoArchive).not.toHaveBeenCalled()
    } finally {
      exhaustedSpy.mockRestore()
    }
  })
})
