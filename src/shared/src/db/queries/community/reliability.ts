import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, notExists, or, sql } from "drizzle-orm"
import type { Database } from "../.."
import { communityAttachment, communityMessageAttachment, communityUserMeme } from "../../community-schema"
import { communityPage } from "../../page-schema"
import {
  apiIdempotencyKey,
  communityMediaCleanupPending,
  communityQueueDlqRecord,
} from "../../reliability-schema"
import { isProtectedBuiltinMemeR2Key } from "../../../community/meme"
import { chunk, maxRowsPerInsert } from "../chunk"
import { jsonTextSet } from "../json-set"
import { runBatch, runChunkedBatchDynamic } from "../../batch"

export const MEDIA_CLEANUP_RETRY_BASE_MS = 5 * 60_000
export const MEDIA_CLEANUP_RETRY_MAX_MS = 24 * 60 * 60_000
export const MEDIA_CLEANUP_MAX_ATTEMPTS = 10
export const QUEUE_DLQ_RETENTION_MS = 14 * 24 * 60 * 60_000
export const ORPHAN_ATTACHMENT_GRACE_MS = 24 * 60 * 60_000
export const IDEMPOTENCY_LEASE_MS = 60_000
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000

export type OrphanAttachmentGcCursor = {
  createdAt: string
  id: string
}

export type AttachmentGcCandidate = {
  id: string
  r2Key: string
  thumbnailR2Key: string | null
  createdAt: string
}

export type PendingMediaCleanupRow = typeof communityMediaCleanupPending.$inferSelect
export type QueueDlqRecordRow = typeof communityQueueDlqRecord.$inferSelect

export type ClaimIdempotencyKeyResult =
  | { kind: "claimed" }
  | { kind: "in_progress" }
  | { kind: "conflict_mismatch" }
  | { kind: "replay"; statusCode: number; responseJson: string }

export function nextMediaCleanupRetryAt(attempts: number, nowMs: number): string {
  const exponent = Math.max(0, attempts - 1)
  const delayMs = Math.min(MEDIA_CLEANUP_RETRY_MAX_MS, MEDIA_CLEANUP_RETRY_BASE_MS * 2 ** exponent)
  return new Date(nowMs + delayMs).toISOString()
}

export interface QueueDlqMessageInput {
  id: string
  kind: string
  messageId: string
  targetId: string
  payloadJson: string
  createdAt?: string
}

export async function recordQueueDlqMessage(
  db: Database,
  input: QueueDlqMessageInput,
): Promise<{ inserted: boolean }> {
  const inserted = await db
    .insert(communityQueueDlqRecord)
    .values({
      id: input.id,
      kind: input.kind,
      messageId: input.messageId,
      targetId: input.targetId,
      payloadJson: input.payloadJson,
      createdAt: input.createdAt ?? new Date().toISOString(),
      replayedAt: null,
    })
    .onConflictDoNothing({ target: communityQueueDlqRecord.id })
    .returning({ id: communityQueueDlqRecord.id })
  return { inserted: inserted.length > 0 }
}

export async function recordQueueDlqMessagesBatch(
  db: Database,
  inputs: readonly QueueDlqMessageInput[],
): Promise<{ inserted: number }> {
  if (inputs.length === 0) return { inserted: 0 }
  const defaultCreatedAt = new Date().toISOString()
  const rowsPerInsert = maxRowsPerInsert(7)
  const statements = chunk([...inputs], rowsPerInsert).map((batch) =>
    db
      .insert(communityQueueDlqRecord)
      .values(
        batch.map((input) => ({
          id: input.id,
          kind: input.kind,
          messageId: input.messageId,
          targetId: input.targetId,
          payloadJson: input.payloadJson,
          createdAt: input.createdAt ?? defaultCreatedAt,
          replayedAt: null,
        })),
      )
      .onConflictDoNothing({ target: communityQueueDlqRecord.id })
      .returning({ id: communityQueueDlqRecord.id }),
  )
  const results = await runBatch(db, statements as [typeof statements[0], ...typeof statements])
  let inserted = 0
  for (const rows of results) inserted += rows.length
  return { inserted }
}

export async function listUnreplayedQueueDlqRecords(
  db: Database,
  limit = 50,
  beforeIso = new Date().toISOString(),
): Promise<QueueDlqRecordRow[]> {
  return db
    .select()
    .from(communityQueueDlqRecord)
    .where(and(isNull(communityQueueDlqRecord.replayedAt), lte(communityQueueDlqRecord.createdAt, beforeIso)))
    .orderBy(desc(communityQueueDlqRecord.createdAt), desc(communityQueueDlqRecord.id))
    .limit(limit)
}

export async function markQueueDlqRecordReplayed(
  db: Database,
  id: string,
  replayedAt = new Date().toISOString(),
): Promise<boolean> {
  const updated = await db
    .update(communityQueueDlqRecord)
    .set({ replayedAt })
    .where(and(eq(communityQueueDlqRecord.id, id), isNull(communityQueueDlqRecord.replayedAt)))
    .returning({ id: communityQueueDlqRecord.id })
  return updated.length > 0
}

export async function pruneExpiredQueueDlqRecords(
  db: Database,
  cutoffIso: string,
  limit = 200,
): Promise<number> {
  const expired = await db
    .select({ id: communityQueueDlqRecord.id })
    .from(communityQueueDlqRecord)
    .where(lt(communityQueueDlqRecord.createdAt, cutoffIso))
    .orderBy(asc(communityQueueDlqRecord.createdAt), asc(communityQueueDlqRecord.id))
    .limit(limit)
  if (expired.length === 0) return 0
  const ids = expired.map((row) => row.id)
  const deleted = await db
    .delete(communityQueueDlqRecord)
    .where(inArray(communityQueueDlqRecord.id, jsonTextSet(db, ids)))
    .returning({ id: communityQueueDlqRecord.id })
  return deleted.length
}

export async function enqueuePendingMediaCleanupKeys(
  db: Database,
  keys: readonly string[],
  input: { lastError?: string | null; nowIso?: string } = {},
): Promise<number> {
  const uniqueKeys = [...new Set(keys.filter((key) => key.length > 0 && !isProtectedBuiltinMemeR2Key(key)))]
  if (uniqueKeys.length === 0) return 0
  const nowIso = input.nowIso ?? new Date().toISOString()
  const lastError = input.lastError ?? null
  const statements = chunk(uniqueKeys, maxRowsPerInsert(5)).map((batch) =>
    db
      .insert(communityMediaCleanupPending)
      .values(
        batch.map((r2Key) => ({
          r2Key,
          attempts: 0,
          nextRetryAt: nowIso,
          lastError,
          createdAt: nowIso,
        })),
      )
      .onConflictDoNothing({ target: communityMediaCleanupPending.r2Key })
      .returning({ r2Key: communityMediaCleanupPending.r2Key }),
  )
  const results = (await runChunkedBatchDynamic(db, statements)) as Array<Array<{ r2Key: string }>>
  let insertedCount = 0
  for (const inserted of results) insertedCount += inserted.length
  return insertedCount
}

export async function listDuePendingMediaCleanup(
  db: Database,
  nowIso: string,
  limit = 200,
): Promise<PendingMediaCleanupRow[]> {
  return db
    .select()
    .from(communityMediaCleanupPending)
    .where(lte(communityMediaCleanupPending.nextRetryAt, nowIso))
    .orderBy(asc(communityMediaCleanupPending.nextRetryAt), asc(communityMediaCleanupPending.r2Key))
    .limit(limit)
}

export async function deletePendingMediaCleanupKeys(
  db: Database,
  r2Keys: readonly string[],
): Promise<number> {
  const uniqueKeys = [...new Set(r2Keys.filter((key) => key.length > 0))]
  if (uniqueKeys.length === 0) return 0
  const deleted = await db
    .delete(communityMediaCleanupPending)
    .where(inArray(communityMediaCleanupPending.r2Key, jsonTextSet(db, uniqueKeys)))
    .returning({ r2Key: communityMediaCleanupPending.r2Key })
  return deleted.length
}

export async function reschedulePendingMediaCleanupKey(
  db: Database,
  r2Key: string,
  next: { attempts: number; nextRetryAt: string; lastError: string | null },
): Promise<void> {
  await db
    .update(communityMediaCleanupPending)
    .set({
      attempts: next.attempts,
      nextRetryAt: next.nextRetryAt,
      lastError: next.lastError,
    })
    .where(eq(communityMediaCleanupPending.r2Key, r2Key))
}

export async function findReferencedAttachmentMediaKeys(
  db: Database,
  r2Keys: readonly string[],
): Promise<Set<string>> {
  const referenced = new Set<string>()
  const queryKeys: string[] = []
  for (const key of new Set(r2Keys.filter((k) => k.length > 0))) {
    if (isProtectedBuiltinMemeR2Key(key)) referenced.add(key)
    else queryKeys.push(key)
  }
  if (queryKeys.length === 0) return referenced
  const [byMain, byThumb] = await runBatch(db, [
    db
      .selectDistinct({ key: communityAttachment.r2Key })
      .from(communityAttachment)
      .where(inArray(communityAttachment.r2Key, jsonTextSet(db, queryKeys))),
    db
      .selectDistinct({ key: communityAttachment.thumbnailR2Key })
      .from(communityAttachment)
      .where(inArray(communityAttachment.thumbnailR2Key, jsonTextSet(db, queryKeys))),
  ])
  for (const row of byMain) referenced.add(row.key)
  for (const row of byThumb) {
    if (row.key !== null) referenced.add(row.key)
  }
  return referenced
}

export async function listAttachmentGcPage(
  db: Database,
  cutoffIso: string,
  cursor?: OrphanAttachmentGcCursor,
  limit = 200,
): Promise<AttachmentGcCandidate[]> {
  const whereClause = cursor
    ? and(
        lt(communityAttachment.createdAt, cutoffIso),
        gte(communityAttachment.createdAt, cursor.createdAt),
        or(
          gt(communityAttachment.createdAt, cursor.createdAt),
          and(
            eq(communityAttachment.createdAt, cursor.createdAt),
            gt(communityAttachment.id, cursor.id),
          ),
        ),
      )
    : lt(communityAttachment.createdAt, cutoffIso)

  return db
    .select({
      id: communityAttachment.id,
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
      createdAt: communityAttachment.createdAt,
    })
    .from(communityAttachment)
    .where(whereClause)
    .orderBy(asc(communityAttachment.createdAt), asc(communityAttachment.id))
    .limit(limit)
}

export async function findBoundAttachmentIds(
  db: Database,
  attachmentIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(attachmentIds.filter((id) => id.length > 0))]
  if (uniqueIds.length === 0) return new Set()
  const [messageRows, pageRows, memeRows] = await runBatch(db, [
    db
      .selectDistinct({ id: communityMessageAttachment.attachmentId })
      .from(communityMessageAttachment)
      .where(inArray(communityMessageAttachment.attachmentId, jsonTextSet(db, uniqueIds))),
    db
      .select({ id: communityPage.archiveAttachmentId })
      .from(communityPage)
      .where(inArray(communityPage.archiveAttachmentId, jsonTextSet(db, uniqueIds))),
    db
      .selectDistinct({ id: communityUserMeme.attachmentId })
      .from(communityUserMeme)
      .where(inArray(communityUserMeme.attachmentId, jsonTextSet(db, uniqueIds))),
  ])
  const bound = new Set<string>()
  for (const row of messageRows) bound.add(row.id)
  for (const row of pageRows) bound.add(row.id)
  for (const row of memeRows) bound.add(row.id)
  return bound
}

export function unreferencedAttachmentPredicate(db: Database) {
  return and(
    notExists(
      db
        .select({ one: sql<number>`1` })
        .from(communityMessageAttachment)
        .where(eq(communityMessageAttachment.attachmentId, communityAttachment.id)),
    ),
    notExists(
      db
        .select({ one: sql<number>`1` })
        .from(communityPage)
        .where(eq(communityPage.archiveAttachmentId, communityAttachment.id)),
    ),
    notExists(
      db
        .select({ one: sql<number>`1` })
        .from(communityUserMeme)
        .where(eq(communityUserMeme.attachmentId, communityAttachment.id)),
    ),
  )!
}

export async function deleteUnboundOrphanAttachments(
  db: Database,
  attachmentIds: readonly string[],
  cutoffIso: string,
): Promise<Array<{ id: string; r2Key: string; thumbnailR2Key: string | null }>> {
  const uniqueIds = [...new Set(attachmentIds.filter((id) => id.length > 0))]
  if (uniqueIds.length === 0) return []
  return db
    .delete(communityAttachment)
    .where(
      and(
        inArray(communityAttachment.id, jsonTextSet(db, uniqueIds)),
        lt(communityAttachment.createdAt, cutoffIso),
        unreferencedAttachmentPredicate(db),
      ),
    )
    .returning({
      id: communityAttachment.id,
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
    })
}

async function tryInsertIdempotencyPlaceholder(
  db: Database,
  input: { scopeKey: string; requestHash: string; leaseExpiresAt: string },
): Promise<boolean> {
  const inserted = await db
    .insert(apiIdempotencyKey)
    .values({
      scopeKey: input.scopeKey,
      requestHash: input.requestHash,
      statusCode: 0,
      responseJson: "",
      expiresAt: input.leaseExpiresAt,
    })
    .onConflictDoNothing({ target: apiIdempotencyKey.scopeKey })
    .returning({ scopeKey: apiIdempotencyKey.scopeKey })
  return inserted.length > 0
}

async function findIdempotencyRecord(db: Database, scopeKey: string) {
  const [row] = await db
    .select()
    .from(apiIdempotencyKey)
    .where(eq(apiIdempotencyKey.scopeKey, scopeKey))
    .limit(1)
  return row
}

export async function claimIdempotencyKey(
  db: Database,
  input: {
    scopeKey: string
    requestHash: string
    nowIso: string
    leaseExpiresAt: string
  },
): Promise<ClaimIdempotencyKeyResult> {
  if (await tryInsertIdempotencyPlaceholder(db, input)) {
    return { kind: "claimed" }
  }

  let existing = await findIdempotencyRecord(db, input.scopeKey)

  if (!existing || existing.expiresAt <= input.nowIso) {
    if (existing) {
      await db
        .delete(apiIdempotencyKey)
        .where(
          and(
            eq(apiIdempotencyKey.scopeKey, input.scopeKey),
            lte(apiIdempotencyKey.expiresAt, input.nowIso),
          ),
        )
    }
    if (await tryInsertIdempotencyPlaceholder(db, input)) {
      return { kind: "claimed" }
    }
    existing = await findIdempotencyRecord(db, input.scopeKey)
  }

  if (!existing) {
    return { kind: "in_progress" }
  }
  if (existing.requestHash !== input.requestHash) {
    return { kind: "conflict_mismatch" }
  }
  if (existing.statusCode === 0) {
    return { kind: "in_progress" }
  }
  return {
    kind: "replay",
    statusCode: existing.statusCode,
    responseJson: existing.responseJson,
  }
}

export async function completeIdempotencyKey(
  db: Database,
  input: {
    scopeKey: string
    requestHash: string
    leaseExpiresAt: string
    statusCode: number
    responseJson: string
    expiresAt: string
  },
): Promise<boolean> {
  const updated = await db
    .update(apiIdempotencyKey)
    .set({
      statusCode: input.statusCode,
      responseJson: input.responseJson,
      expiresAt: input.expiresAt,
    })
    .where(
      and(
        eq(apiIdempotencyKey.scopeKey, input.scopeKey),
        eq(apiIdempotencyKey.statusCode, 0),
        eq(apiIdempotencyKey.requestHash, input.requestHash),
        eq(apiIdempotencyKey.expiresAt, input.leaseExpiresAt),
      ),
    )
    .returning({ scopeKey: apiIdempotencyKey.scopeKey })
  return updated.length > 0
}

export async function releaseIdempotencyKey(
  db: Database,
  input: {
    scopeKey: string
    requestHash: string
    leaseExpiresAt: string
  },
): Promise<void> {
  await db
    .delete(apiIdempotencyKey)
    .where(
      and(
        eq(apiIdempotencyKey.scopeKey, input.scopeKey),
        eq(apiIdempotencyKey.statusCode, 0),
        eq(apiIdempotencyKey.requestHash, input.requestHash),
        eq(apiIdempotencyKey.expiresAt, input.leaseExpiresAt),
      ),
    )
}

export async function pruneExpiredIdempotencyKeys(
  db: Database,
  nowIso: string,
  limit = 200,
): Promise<number> {
  const expired = await db
    .select({ scopeKey: apiIdempotencyKey.scopeKey })
    .from(apiIdempotencyKey)
    .where(lte(apiIdempotencyKey.expiresAt, nowIso))
    .orderBy(asc(apiIdempotencyKey.expiresAt), asc(apiIdempotencyKey.scopeKey))
    .limit(limit)
  if (expired.length === 0) return 0
  const scopeKeys = expired.map((row) => row.scopeKey)
  const deleted = await db
    .delete(apiIdempotencyKey)
    .where(inArray(apiIdempotencyKey.scopeKey, jsonTextSet(db, scopeKeys)))
    .returning({ scopeKey: apiIdempotencyKey.scopeKey })
  return deleted.length
}
