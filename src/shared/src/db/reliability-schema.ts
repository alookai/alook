import { sql } from "drizzle-orm"
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const communityMediaCleanupPending = sqliteTable(
  "community_media_cleanup_pending",
  {
    r2Key: text("r2_key").primaryKey(),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: text("next_retry_at").notNull(),
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("idx_media_cleanup_next_retry").on(t.nextRetryAt, t.r2Key),
  ],
)

export const communityQueueDlqRecord = sqliteTable(
  "community_queue_dlq_record",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    messageId: text("message_id").notNull(),
    targetId: text("target_id").notNull(),
    payloadJson: text("payload_json").notNull(),
    createdAt: text("created_at").notNull(),
    replayedAt: text("replayed_at"),
  },
  (t) => [
    index("idx_queue_dlq_created").on(t.createdAt, t.id),
    index("idx_queue_dlq_unreplayed").on(t.createdAt, t.id).where(sql`${t.replayedAt} IS NULL`),
  ],
)

export const apiIdempotencyKey = sqliteTable(
  "api_idempotency_key",
  {
    scopeKey: text("scope_key").primaryKey(),
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code").notNull(),
    responseJson: text("response_json").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [
    index("idx_api_idempotency_expires").on(t.expiresAt, t.scopeKey),
  ],
)
