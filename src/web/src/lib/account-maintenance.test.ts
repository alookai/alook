import { beforeEach, describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({
  pending: vi.fn(),
  page: vi.fn(),
  touch: vi.fn(),
  remove: vi.fn(),
  reconcile: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  get: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  r2Delete: vi.fn(),
  listDueMedia: vi.fn(),
  findReferencedKeys: vi.fn(),
  deletePendingMedia: vi.fn(),
  reschedulePendingMedia: vi.fn(),
  enqueuePendingMedia: vi.fn(),
  listAttachmentPage: vi.fn(),
  findBoundAttachmentIds: vi.fn(),
  deleteUnboundOrphan: vi.fn(),
  pruneDlq: vi.fn(),
  pruneIdempotency: vi.fn(),
}))
vi.mock("@alook/shared", () => ({
  createLogger: () => ({ warn: mocks.warn, error: mocks.error }),
}))
vi.mock("@alook/shared/db", () => ({
  queries: {
    accountDeletion: { listPendingAccountDeletions: mocks.pending },
    billing: { listBillingRecoveryPage: mocks.page, recordBillingRecoveryAttempt: mocks.touch },
    reliability: {
      MEDIA_CLEANUP_MAX_ATTEMPTS: 10,
      ORPHAN_ATTACHMENT_GRACE_MS: 24 * 60 * 60_000,
      QUEUE_DLQ_RETENTION_MS: 14 * 24 * 60 * 60_000,
      nextMediaCleanupRetryAt: (attempts: number, nowMs: number) => new Date(nowMs + attempts * 60_000).toISOString(),
      listDuePendingMediaCleanup: mocks.listDueMedia,
      findReferencedAttachmentMediaKeys: mocks.findReferencedKeys,
      deletePendingMediaCleanupKeys: mocks.deletePendingMedia,
      reschedulePendingMediaCleanupKey: mocks.reschedulePendingMedia,
      enqueuePendingMediaCleanupKeys: mocks.enqueuePendingMedia,
      listAttachmentGcPage: mocks.listAttachmentPage,
      findBoundAttachmentIds: mocks.findBoundAttachmentIds,
      deleteUnboundOrphanAttachment: mocks.deleteUnboundOrphan,
      pruneExpiredQueueDlqRecords: mocks.pruneDlq,
      pruneExpiredIdempotencyKeys: mocks.pruneIdempotency,
    },
  },
}))
vi.mock("./db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("./account-deletion/execution", () => ({ executeAccountDeletion: mocks.remove }))
vi.mock("./billing/client", () => ({ billingClient: () => ({}) }))
vi.mock("./billing/reconcile", () => ({ reconcileBilling: mocks.reconcile }))
import { maintainAccounts, maintainReliabilityStorage } from "./account-maintenance"

const row = (userId: string, deletedAt: string | null = null, updatedAt = "2000-01-01") => ({ userId, deletedAt, updatedAt })
const env = (withMedia = false) => ({
  CACHE_KV: { get: mocks.get, put: mocks.put, delete: mocks.del },
  ...(withMedia ? { COMMUNITY_MEDIA: { delete: mocks.r2Delete } } : {}),
}) as unknown as Env
const run = () => maintainAccounts(env(), { waitUntil: vi.fn() })

describe("account recovery pass", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.pending.mockResolvedValue([])
    mocks.page.mockResolvedValue([])
    mocks.get.mockResolvedValue(null)
    mocks.put.mockResolvedValue(undefined)
    mocks.del.mockResolvedValue(undefined)
    mocks.r2Delete.mockResolvedValue(undefined)
    mocks.listDueMedia.mockResolvedValue([])
    mocks.findReferencedKeys.mockResolvedValue(new Set())
    mocks.deletePendingMedia.mockResolvedValue(0)
    mocks.reschedulePendingMedia.mockResolvedValue(undefined)
    mocks.enqueuePendingMedia.mockResolvedValue(0)
    mocks.listAttachmentPage.mockResolvedValue([])
    mocks.findBoundAttachmentIds.mockResolvedValue(new Set())
    mocks.deleteUnboundOrphan.mockResolvedValue(null)
    mocks.pruneDlq.mockResolvedValue(0)
    mocks.pruneIdempotency.mockResolvedValue(0)
  })
  it("reuses deletion and authoritative reconciliation and advances past a failed owner", async () => {
    mocks.pending.mockResolvedValue([{ id: "deleting" }])
    mocks.page.mockResolvedValueOnce([row("failed"), row("paid")])
    mocks.reconcile.mockRejectedValueOnce(new Error("Stripe outage")).mockResolvedValueOnce("applied")
    await run()
    expect(mocks.remove).toHaveBeenCalledOnce()
    expect(mocks.touch.mock.calls.map(call => call[1])).toEqual(["failed", "paid"])
    expect(mocks.reconcile).toHaveBeenCalledTimes(2)
    expect(mocks.warn).toHaveBeenCalledWith("billing_recovery_failed", { userId: "failed" })
    expect(JSON.parse(mocks.put.mock.calls[0][1])).toEqual({ userId: "paid", updatedAt: "2000-01-01" })
  })
  it("stops starting deletion work after its budget and still runs billing recovery", async () => {
    vi.useFakeTimers()
    try {
      mocks.pending.mockResolvedValue([{ id: "slow" }, { id: "later" }])
      mocks.remove.mockImplementation(async () => { vi.advanceTimersByTime(4 * 60_000); return { kind: "pending" } })
      mocks.page.mockResolvedValueOnce([row("paid")])
      await run()
      expect(mocks.remove).toHaveBeenCalledOnce()
      expect(mocks.reconcile).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })
  it("pages past deleted owners, resumes the saved cursor and never reconciles one owner twice", async () => {
    mocks.get.mockResolvedValue({ userId: "previous", updatedAt: "1999" })
    mocks.page.mockResolvedValueOnce(Array.from({ length: 25 }, (_, i) => row(`deleted${i}`, "2026-01-01")))
      .mockResolvedValueOnce([row("paid")]).mockResolvedValueOnce([row("paid", null, "2026-01-02")])
    await run()
    expect(mocks.page.mock.calls[0][1]).toEqual({ userId: "previous", updatedAt: "1999" })
    expect(mocks.page.mock.calls[1][1]).toEqual({ userId: "deleted24", updatedAt: "2000-01-01" })
    expect(mocks.touch.mock.calls.map(call => call[1])).toEqual(["paid"])
    expect(mocks.reconcile).toHaveBeenCalledOnce()
    expect(JSON.parse(mocks.put.mock.calls[0][1])).toEqual({ userId: "paid", updatedAt: "2026-01-02" })
  })
  it("caps the pass at 25 distinct owners and saves only the last visited candidate", async () => {
    mocks.page.mockResolvedValueOnce(Array.from({ length: 25 }, (_, i) => row(`paid${i}`)))
    await run()
    expect(mocks.touch).toHaveBeenCalledTimes(25)
    expect(mocks.page).toHaveBeenCalledOnce()
    expect(JSON.parse(mocks.put.mock.calls[0][1])).toEqual({ userId: "paid24", updatedAt: "2000-01-01" })
  })
  it("does not advance past unstarted work when the billing time budget expires", async () => {
    vi.useFakeTimers()
    try {
      mocks.page.mockResolvedValueOnce([row("slow"), row("later")])
      mocks.reconcile.mockImplementation(async () => { vi.advanceTimersByTime(4 * 60_000) })
      await run()
      expect(mocks.touch.mock.calls.map(call => call[1])).toEqual(["slow"])
      expect(JSON.parse(mocks.put.mock.calls[0][1])).toEqual({ userId: "slow", updatedAt: "2000-01-01" })
    } finally { vi.useRealTimers() }
  })
  it("restarts once from the beginning when a saved cursor is beyond the current data", async () => {
    mocks.get.mockResolvedValue({ userId: "old", updatedAt: "2099" })
    mocks.page.mockResolvedValueOnce([]).mockResolvedValueOnce([row("paid")])
    await run()
    expect(mocks.page.mock.calls.slice(0, 2).map(call => call[1])).toEqual([{ userId: "old", updatedAt: "2099" }, undefined])
    expect(mocks.reconcile).toHaveBeenCalledOnce()
  })
  it("keeps the old saved cursor if recording a DB attempt fails", async () => {
    mocks.page.mockResolvedValueOnce([row("paid")])
    mocks.touch.mockRejectedValueOnce(new Error("database unavailable"))
    await run()
    expect(mocks.reconcile).not.toHaveBeenCalled()
    expect(mocks.put).not.toHaveBeenCalled()
    expect(mocks.warn).toHaveBeenCalledWith("billing_recovery_failed", { userId: "paid" })
  })
  it("recovers without a cached cursor and keeps successful work when KV writes fail", async () => {
    mocks.get.mockRejectedValue(new Error("KV unavailable"))
    mocks.put.mockRejectedValue(new Error("KV unavailable"))
    mocks.page.mockResolvedValueOnce([row("paid")])
    await run()
    expect(mocks.reconcile).toHaveBeenCalledOnce()
    expect(mocks.warn).toHaveBeenCalledWith("billing_recovery_cursor_read_failed")
    expect(mocks.warn).toHaveBeenCalledWith("billing_recovery_cursor_write_failed")
  })

  it("retries pending R2 deletes with zero-ref guard, backs off failures, alerts on 10th attempt, and runs orphan GC + pruning", async () => {
    mocks.listDueMedia.mockResolvedValueOnce([
      { r2Key: "att/still-referenced", attempts: 0, nextRetryAt: "2026-01-01T00:00:00.000Z", lastError: "Error", createdAt: "2026-01-01T00:00:00.000Z" },
      { r2Key: "att/retry-ok", attempts: 1, nextRetryAt: "2026-01-01T00:00:00.000Z", lastError: "Error", createdAt: "2026-01-01T00:00:00.000Z" },
      { r2Key: "att/retry-backoff", attempts: 2, nextRetryAt: "2026-01-01T00:00:00.000Z", lastError: "Error", createdAt: "2026-01-01T00:00:00.000Z" },
      { r2Key: "att/retry-exhausted", attempts: 9, nextRetryAt: "2026-01-01T00:00:00.000Z", lastError: "Error", createdAt: "2026-01-01T00:00:00.000Z" },
    ])
    mocks.findReferencedKeys
      .mockResolvedValueOnce(new Set(["att/still-referenced"]))
      .mockResolvedValueOnce(new Set(["att/shared-sha"]))
    mocks.r2Delete
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("r2 transient"))
      .mockRejectedValueOnce(new Error("r2 permanent"))
      .mockResolvedValueOnce(undefined)

    mocks.listAttachmentPage.mockResolvedValueOnce([
      { id: "a-bound", r2Key: "att/bound", thumbnailR2Key: null, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "a-orphan", r2Key: "att/shared-sha", thumbnailR2Key: "att/orphan-thumb", createdAt: "2026-01-01T00:00:01.000Z" },
    ])
    mocks.findBoundAttachmentIds.mockResolvedValueOnce(new Set(["a-bound"]))
    mocks.deleteUnboundOrphan.mockResolvedValueOnce({
      id: "a-orphan",
      r2Key: "att/shared-sha",
      thumbnailR2Key: "att/orphan-thumb",
    })

    await maintainReliabilityStorage({} as never, env(true))

    expect(mocks.r2Delete).toHaveBeenNthCalledWith(1, ["att/retry-ok"])
    expect(mocks.r2Delete).toHaveBeenNthCalledWith(2, ["att/retry-backoff"])
    expect(mocks.r2Delete).toHaveBeenNthCalledWith(3, ["att/retry-exhausted"])
    expect(mocks.r2Delete).toHaveBeenNthCalledWith(4, ["att/orphan-thumb"])
    expect(mocks.reschedulePendingMedia).toHaveBeenCalledWith(
      {},
      "att/retry-backoff",
      expect.objectContaining({ attempts: 3, lastError: "Error" }),
    )
    expect(mocks.error).toHaveBeenCalledWith("community_media_cleanup_retry_exhausted", {
      r2Key: "att/retry-exhausted",
      attempts: 10,
      errorCategory: "Error",
    })
    expect(mocks.deletePendingMedia).toHaveBeenCalledWith(
      {},
      ["att/still-referenced", "att/retry-ok", "att/retry-exhausted"],
    )
    expect(mocks.deleteUnboundOrphan).toHaveBeenCalledTimes(1)
    expect(mocks.pruneDlq).toHaveBeenCalledOnce()
    expect(mocks.pruneIdempotency).toHaveBeenCalledOnce()
  })

  it("still cleans up already-deleted orphan R2 keys in finally when a later D1 delete throws mid-loop", async () => {
    mocks.listAttachmentPage.mockResolvedValueOnce([
      { id: "a-ok", r2Key: "att/deleted-before-throw", thumbnailR2Key: null, createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "a-boom", r2Key: "att/never-deleted", thumbnailR2Key: null, createdAt: "2026-01-01T00:00:01.000Z" },
    ])
    mocks.findBoundAttachmentIds.mockResolvedValueOnce(new Set())
    mocks.deleteUnboundOrphan
      .mockResolvedValueOnce({ id: "a-ok", r2Key: "att/deleted-before-throw", thumbnailR2Key: null })
      .mockRejectedValueOnce(new Error("D1 busy"))
    mocks.findReferencedKeys.mockResolvedValueOnce(new Set())

    await maintainReliabilityStorage({} as never, env(true))

    expect(mocks.r2Delete).toHaveBeenCalledWith(["att/deleted-before-throw"])
    expect(mocks.warn).toHaveBeenCalledWith("orphan_attachment_gc_pass_failed")
  })
})
