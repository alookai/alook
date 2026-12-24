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
}))

vi.mock("../db", () => ({
  getPrimaryDb: mocks.getPrimaryDb,
}))

vi.mock("../media-cleanup", () => ({
  communityMediaCleanupErrorCategory: vi.fn(() => "unknown"),
  deleteCommunityMediaObjects: mocks.deleteCommunityMediaObjects,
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

describe("maintainAccounts reliability storage maintenance", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listPendingAccountDeletions.mockResolvedValue([])
    mocks.listPendingBillingOrdersForRecovery.mockResolvedValue([])
    mocks.listDuePendingMediaCleanup.mockResolvedValue([])
    mocks.listAttachmentGcPage.mockResolvedValue([])
  })

  function resetMediaCleanupMocks(rows: Array<{ r2Key: string; attempts: number }>, referenced: string[] = []) {
    vi.clearAllMocks()
    mocks.listPendingAccountDeletions.mockResolvedValue([])
    mocks.listBillingRecoveryPage.mockResolvedValue([])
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
