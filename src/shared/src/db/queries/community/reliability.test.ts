import type Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as coreSchema from "../../schema"
import * as communitySchema from "../../community-schema"
import * as pageSchema from "../../page-schema"
import * as reliabilitySchema from "../../reliability-schema"
import { createDb, type Database } from "../.."
import { createMigratedSqlite } from "../../__tests__/test-harness"
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  deletePendingMediaCleanupKeys,
  deleteUnboundOrphanAttachments,
  enqueuePendingMediaCleanupKeys,
  findBoundAttachmentIds,
  findReferencedAttachmentMediaKeys,
  listAttachmentGcPage,
  listDuePendingMediaCleanup,
  listUnreplayedQueueDlqRecords,
  markQueueDlqRecordReplayed,
  nextMediaCleanupRetryAt,
  pruneExpiredIdempotencyKeys,
  pruneExpiredQueueDlqRecords,
  recordQueueDlqMessage,
  recordQueueDlqMessagesBatch,
  releaseIdempotencyKey,
  reschedulePendingMediaCleanupKey,
} from "./reliability"

const schema = { ...coreSchema, ...communitySchema, ...pageSchema, ...reliabilitySchema }

function explainPlan(sqlite: Sqlite.Database, sqlText: string, params: unknown[] = []): string[] {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...params) as Array<{ detail: string }>
  return rows.map((row) => row.detail)
}

function seedUserAndChannel(sqlite: Sqlite.Database) {
  const now = "2026-01-01T00:00:00.000Z"
  sqlite.prepare(
    "INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot) VALUES (?, ?, ?, 1, 0, ?, ?, 0)",
  ).run("u1", "Alice", "alice@example.com", now, now)
  sqlite.prepare(
    "INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run("s1", "demo", "0001", "u1", now)
  sqlite.prepare(
    "INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES (?, ?, ?, 'text', ?)",
  ).run("c1", "s1", "general", now)
  sqlite.prepare(
    "INSERT INTO community_message (id, channel_id, seq, author_id, content, type, created_at) VALUES (?, ?, 1, ?, 'hi', 'default', ?)",
  ).run("m1", "c1", "u1", now)
}

describe("reliability D1 queries (migration 0139)", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = createMigratedSqlite()
    db = drizzle(sqlite, { schema }) as unknown as Database
    seedUserAndChannel(sqlite)
  })

  afterEach(() => {
    sqlite.close()
  })

  it("records, deduplicates, lists unreplayed, marks replayed, and prunes DLQ records", async () => {
    const first = await recordQueueDlqMessage(db, {
      id: "dlq-1",
      kind: "bot-wake",
      messageId: "m1",
      targetId: "b1",
      payloadJson: '{"kind":"bot-wake"}',
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    const duplicate = await recordQueueDlqMessage(db, {
      id: "dlq-1",
      kind: "bot-wake",
      messageId: "m1",
      targetId: "b1",
      payloadJson: '{"kind":"bot-wake"}',
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    await recordQueueDlqMessage(db, {
      id: "dlq-2",
      kind: "mobile-push",
      messageId: "m2",
      targetId: "u1",
      payloadJson: '{"kind":"mobile-push"}',
      createdAt: "2026-01-20T00:00:00.000Z",
    })

    expect(first.inserted).toBe(true)
    expect(duplicate.inserted).toBe(false)
    expect((await listUnreplayedQueueDlqRecords(db)).map((r) => r.id)).toEqual(["dlq-2", "dlq-1"])

    expect(await markQueueDlqRecordReplayed(db, "dlq-2", "2026-01-21T00:00:00.000Z")).toBe(true)
    expect(await markQueueDlqRecordReplayed(db, "dlq-2", "2026-01-22T00:00:00.000Z")).toBe(false)
    expect((await listUnreplayedQueueDlqRecords(db)).map((r) => r.id)).toEqual(["dlq-1"])

    const pruned = await pruneExpiredQueueDlqRecords(db, "2026-01-10T00:00:00.000Z", 200)
    expect(pruned).toBe(1)
    const remaining = sqlite.prepare("SELECT id FROM community_queue_dlq_record").all()
    expect(remaining).toEqual([{ id: "dlq-2" }])
  })

  it("batches DLQ inserts across chunks with dedup and keeps createDb fullSchema + lazy query intact", async () => {
    expect(await recordQueueDlqMessagesBatch(db, [])).toEqual({ inserted: 0 })
    const single = await recordQueueDlqMessagesBatch(db, [
      {
        id: "batch-single-1",
        kind: "mobile-push",
        messageId: "m-s1",
        targetId: "u-s1",
        payloadJson: '{"kind":"mobile-push"}',
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ])
    expect(single).toEqual({ inserted: 1 })

    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `batch-dlq-${i}`,
      kind: "bot-wake",
      messageId: `m-${i}`,
      targetId: `b-${i}`,
      payloadJson: `{"idx":${i}}`,
      createdAt: "2026-01-02T00:00:00.000Z",
    }))
    // Test multi-chunk runBatch path (> maxRowsPerInsert(7) = 14) + idempotent replay
    expect(await recordQueueDlqMessagesBatch(db, many)).toEqual({ inserted: 20 })
    expect(await recordQueueDlqMessagesBatch(db, many)).toEqual({ inserted: 0 })

    // Verify createDb exposes fullSchema immediately and lazily materializes db.query on access
    const stubD1 = {
      prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }),
      batch: async () => [],
    } as unknown as Parameters<typeof createDb>[0]
    const lightweightDb = createDb(stubD1)
    expect(Object.hasOwn(lightweightDb._.fullSchema, "communityQueueDlqRecord")).toBe(true)
    expect(lightweightDb.query.communityQueueDlqRecord).toBeDefined()
    expect(lightweightDb.query.communityQueueDlqRecord).toBe(lightweightDb.query.communityQueueDlqRecord)
  })

  it("enqueues, reschedules with exponential backoff, and deletes pending R2 cleanup keys", async () => {
    const inserted = await enqueuePendingMediaCleanupKeys(db, ["k1", "k2", "k1"], {
      lastError: "Error",
      nowIso: "2026-01-01T00:00:00.000Z",
    })
    expect(inserted).toBe(2)

    const due = await listDuePendingMediaCleanup(db, "2026-01-01T00:00:00.000Z", 200)
    expect(due.map((r) => r.r2Key)).toEqual(["k1", "k2"])

    const retryAt = nextMediaCleanupRetryAt(2, Date.parse("2026-01-01T00:00:00.000Z"))
    expect(retryAt).toBe("2026-01-01T00:10:00.000Z")
    await reschedulePendingMediaCleanupKey(db, "k1", {
      attempts: 2,
      nextRetryAt: retryAt,
      lastError: "Error",
    })

    const dueAfterReschedule = await listDuePendingMediaCleanup(db, "2026-01-01T00:05:00.000Z", 200)
    expect(dueAfterReschedule.map((r) => r.r2Key)).toEqual(["k2"])

    expect(await deletePendingMediaCleanupKeys(db, ["k1", "k2"])).toBe(2)
    expect(await listDuePendingMediaCleanup(db, "2099-01-01T00:00:00.000Z", 200)).toEqual([])
  })

  it("excludes message attachments and page archives from orphan GC and protects sha256-shared R2 keys", async () => {
    const oldTime = "2026-01-01T00:00:00.000Z"
    const newTime = "2026-01-03T00:00:00.000Z"
    const cutoff = "2026-01-02T00:00:00.000Z"

    const insertAtt = sqlite.prepare(
      "INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, created_at) VALUES (?, 'u1', ?, ?, 'f.bin', ?)",
    )
    insertAtt.run("att-msg", "att/msg-key", null, oldTime)
    insertAtt.run("att-page", "att/page-key", null, oldTime)
    insertAtt.run("att-meme", "att/meme-key", "att/meme-thumb", oldTime)
    insertAtt.run("att-orphan-shared", "att/shared-sha", "att/orphan-thumb", oldTime)
    insertAtt.run("att-live-shared", "att/shared-sha", "att/live-thumb", newTime)
    insertAtt.run("att-orphan-unique", "att/unique-key", "att/live-thumb", oldTime)

    sqlite.prepare(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('m1', 'att-msg', 0)",
    ).run()
    sqlite.prepare(
      "INSERT INTO community_page (id, artifact_id, archive_attachment_id, owner_user_id, type, title, created_at) VALUES ('p1', 'art1', 'att-page', 'u1', 'html', 'Doc', ?)",
    ).run(oldTime)
    sqlite.prepare(
      "INSERT INTO community_user_meme (id, owner_user_id, attachment_id, source_hash, tag, created_at) VALUES ('meme1', 'u1', 'att-meme', 'hash1', 'cat', 1000)",
    ).run()

    const page1 = await listAttachmentGcPage(db, cutoff, undefined, 2)
    expect(page1.map((r) => r.id)).toEqual(["att-meme", "att-msg"])
    const page2 = await listAttachmentGcPage(db, cutoff, { createdAt: page1[1]!.createdAt, id: page1[1]!.id }, 3)
    expect(page2.map((r) => r.id)).toEqual(["att-orphan-shared", "att-orphan-unique", "att-page"])

    const allOldIds = [...page1, ...page2].map((r) => r.id)
    const bound = await findBoundAttachmentIds(db, allOldIds)
    expect([...bound].sort()).toEqual(["att-meme", "att-msg", "att-page"])

    // Even if someone passes bound or newer rows alongside unbound orphans, atomic SQL refuses bound/newer rows and deletes only unbound orphans in 1 statement
    const deleted = await deleteUnboundOrphanAttachments(
      db,
      ["att-msg", "att-page", "att-meme", "att-live-shared", "att-orphan-shared", "att-orphan-unique", "att-orphan-shared"],
      cutoff,
    )
    expect(deleted.map((row) => row.id).sort()).toEqual(["att-orphan-shared", "att-orphan-unique"])
    expect(await deleteUnboundOrphanAttachments(db, ["att-msg", "att-page", "att-meme", "att-live-shared"], cutoff)).toEqual([])
    expect(await deleteUnboundOrphanAttachments(db, [], cutoff)).toEqual([])

    // att/shared-sha and att/live-thumb are still referenced by att-live-shared (main & thumbnail);
    // protected builtin-memes/* keys are always treated as referenced and never enqueued for deletion.
    const referenced = await findReferencedAttachmentMediaKeys(db, [
      "att/shared-sha",
      "att/orphan-thumb",
      "att/unique-key",
      "att/live-thumb",
      "builtin-memes/alook-cooking.webp",
      "builtin-memes/alook-cooking.gif",
    ])
    expect([...referenced].sort()).toEqual([
      "att/live-thumb",
      "att/shared-sha",
      "builtin-memes/alook-cooking.gif",
      "builtin-memes/alook-cooking.webp",
    ])
    expect(
      await enqueuePendingMediaCleanupKeys(
        db,
        ["builtin-memes/alook-cooking.webp", "builtin-memes/alook-cooking.gif"],
        {
          lastError: "Error",
          nowIso: oldTime,
        },
      ),
    ).toBe(0)
  })

  it("handles Idempotency-Key claim, lease fencing, completion, release, takeover, and pruning", async () => {
    const now = "2026-01-01T00:00:00.000Z"
    const lease1 = "2026-01-01T00:01:00.000Z"
    const afterExpiry = "2026-01-01T00:02:00.000Z"
    const lease2 = "2026-01-01T00:03:00.000Z"

    expect(
      await claimIdempotencyKey(db, { scopeKey: "k1", requestHash: "h1", nowIso: now, leaseExpiresAt: lease1 }),
    ).toEqual({ kind: "claimed" })
    expect(
      await claimIdempotencyKey(db, { scopeKey: "k1", requestHash: "h1", nowIso: now, leaseExpiresAt: lease1 }),
    ).toEqual({ kind: "in_progress" })
    expect(
      await claimIdempotencyKey(db, { scopeKey: "k1", requestHash: "h2", nowIso: now, leaseExpiresAt: lease1 }),
    ).toEqual({ kind: "conflict_mismatch" })

    // Lease 1 expires and Lease 2 takes over
    expect(
      await claimIdempotencyKey(db, { scopeKey: "k1", requestHash: "h2", nowIso: afterExpiry, leaseExpiresAt: lease2 }),
    ).toEqual({ kind: "claimed" })

    // Stale Lease 1 cannot complete or release Lease 2's active lock
    expect(
      await completeIdempotencyKey(db, {
        scopeKey: "k1",
        requestHash: "h1",
        leaseExpiresAt: lease1,
        statusCode: 201,
        responseJson: '{"stale":true}',
        expiresAt: "2026-01-02T00:00:00.000Z",
      }),
    ).toBe(false)
    await releaseIdempotencyKey(db, { scopeKey: "k1", requestHash: "h1", leaseExpiresAt: lease1 })
    expect(
      await claimIdempotencyKey(db, { scopeKey: "k1", requestHash: "h2", nowIso: afterExpiry, leaseExpiresAt: lease2 }),
    ).toEqual({ kind: "in_progress" })

    // Lease 2 releases cleanly, reclaims, completes, and replays
    await releaseIdempotencyKey(db, { scopeKey: "k1", requestHash: "h2", leaseExpiresAt: lease2 })
    expect(
      await claimIdempotencyKey(db, { scopeKey: "k1", requestHash: "h1", nowIso: afterExpiry, leaseExpiresAt: lease2 }),
    ).toEqual({ kind: "claimed" })

    expect(
      await completeIdempotencyKey(db, {
        scopeKey: "k1",
        requestHash: "h1",
        leaseExpiresAt: lease2,
        statusCode: 201,
        responseJson: '{"id":"1"}',
        expiresAt: "2026-01-02T00:00:00.000Z",
      }),
    ).toBe(true)

    expect(
      await claimIdempotencyKey(db, { scopeKey: "k1", requestHash: "h1", nowIso: afterExpiry, leaseExpiresAt: lease2 }),
    ).toEqual({ kind: "replay", statusCode: 201, responseJson: '{"id":"1"}' })

    // After expiration, prune removes it
    expect(await pruneExpiredIdempotencyKeys(db, "2026-01-03T00:00:00.000Z", 200)).toBe(1)
  })

  it("emits indexed plans from actual query functions (zero table scans) and scales O(batch) at 1x vs 10x", async () => {
    const captured: Array<{ query: string; params: unknown[] }> = []
    const loggedDb = drizzle(sqlite, {
      schema,
      logger: {
        logQuery(query, params) {
          captured.push({ query, params })
        },
      },
    }) as unknown as Database

    const capturePlansFor = async (fn: () => Promise<unknown>) => {
      const start = captured.length
      await fn()
      return captured.slice(start).map((entry) => ({
        query: entry.query,
        plan: explainPlan(sqlite, entry.query, entry.params).join(" "),
      }))
    }

    const gcPlans = await capturePlansFor(() =>
      listAttachmentGcPage(loggedDb, "2026-01-02T00:00:00.000Z", { createdAt: "2026-01-01T00:00:00.000Z", id: "a0" }, 200),
    )
    expect(gcPlans[0]!.plan).toContain("idx_attachment_created_at")
    expect(gcPlans[0]!.plan).not.toContain("SCAN community_attachment")

    const pendingPlans = await capturePlansFor(() =>
      listDuePendingMediaCleanup(loggedDb, "2026-01-02T00:00:00.000Z", 200),
    )
    expect(pendingPlans[0]!.plan).toContain("idx_media_cleanup_next_retry")
    expect(pendingPlans[0]!.plan).not.toContain("SCAN community_media_cleanup_pending")

    const dlqUnreplayedPlans = await capturePlansFor(() =>
      listUnreplayedQueueDlqRecords(loggedDb, 50, "2026-01-02T00:00:00.000Z"),
    )
    expect(dlqUnreplayedPlans[0]!.plan).toContain("SEARCH community_queue_dlq_record USING INDEX idx_queue_dlq_unreplayed")

    const dlqPrunePlans = await capturePlansFor(() =>
      pruneExpiredQueueDlqRecords(loggedDb, "2026-01-02T00:00:00.000Z", 200),
    )
    expect(dlqPrunePlans[0]!.plan).toContain("SEARCH community_queue_dlq_record USING COVERING INDEX idx_queue_dlq_created")

    const idempPrunePlans = await capturePlansFor(() =>
      pruneExpiredIdempotencyKeys(loggedDb, "2026-01-02T00:00:00.000Z", 200),
    )
    expect(idempPrunePlans[0]!.plan).toContain("SEARCH api_idempotency_key USING COVERING INDEX idx_api_idempotency_expires")

    // 1x (500 bound rows) vs 10x (5,000 bound rows) O(batch) verification
    const seedBound = (start: number, count: number) => {
      const insertAtt = sqlite.prepare(
        "INSERT INTO community_attachment (id, uploader_id, r2_key, filename, created_at) VALUES (?, 'u1', ?, 'b.bin', ?)",
      )
      const insertBind = sqlite.prepare(
        "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('m1', ?, ?)",
      )
      const tx = sqlite.transaction(() => {
        for (let i = start; i < start + count; i++) {
          const id = `bound-${String(i).padStart(6, "0")}`
          const ts = new Date(Date.parse("2025-01-01T00:00:00.000Z") + i * 1000).toISOString()
          insertAtt.run(id, `att/${id}`, ts)
          insertBind.run(id, i + 1)
        }
      })
      tx()
    }

    seedBound(0, 500)
    const page1x = await listAttachmentGcPage(db, "2026-01-02T00:00:00.000Z", undefined, 200)
    const bound1x = await findBoundAttachmentIds(db, page1x.map((r) => r.id))
    expect(page1x).toHaveLength(200)
    expect(bound1x.size).toBe(200)

    seedBound(500, 4500)
    const cursor = { createdAt: page1x[199]!.createdAt, id: page1x[199]!.id }
    const page10x = await listAttachmentGcPage(db, "2026-01-02T00:00:00.000Z", cursor, 200)
    const bound10x = await findBoundAttachmentIds(db, page10x.map((r) => r.id))
    expect(page10x).toHaveLength(200)
    expect(page10x[0]!.id).toBe("bound-000200")
    expect(bound10x.size).toBe(200)
  })

  it("batches multi-chunk enqueuePendingMediaCleanupKeys with dedup and conflict ignore", async () => {
    const keys = Array.from({ length: 45 }, (_, i) => `attachments/chunk-${i}`)
    const first = await enqueuePendingMediaCleanupKeys(db, [...keys, keys[0]!, ""], {
      nowIso: "2026-01-01T00:00:00.000Z",
      lastError: "r2_timeout",
    })
    expect(first).toBe(45)
    const duplicate = await enqueuePendingMediaCleanupKeys(db, keys.slice(0, 10), {
      nowIso: "2026-01-01T00:00:00.000Z",
    })
    expect(duplicate).toBe(0)
  })
})
