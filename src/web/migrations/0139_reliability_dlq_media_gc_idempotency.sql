-- Additive reliability schema:
-- 1. Bounded indexed orphan-attachment GC cursor index
-- 2. R2 media cleanup retry queue
-- 3. Dead-letter queue audit/replay table
-- 4. Optional API Idempotency-Key table

CREATE INDEX IF NOT EXISTS idx_attachment_created_at
  ON community_attachment(created_at, id);

CREATE TABLE IF NOT EXISTS community_media_cleanup_pending (
  r2_key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_cleanup_next_retry
  ON community_media_cleanup_pending(next_retry_at, r2_key);

CREATE TABLE IF NOT EXISTS community_queue_dlq_record (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  message_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  replayed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_queue_dlq_created
  ON community_queue_dlq_record(created_at, id);

CREATE INDEX IF NOT EXISTS idx_queue_dlq_unreplayed
  ON community_queue_dlq_record(created_at, id)
  WHERE replayed_at IS NULL;

CREATE TABLE IF NOT EXISTS api_idempotency_key (
  scope_key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_idempotency_expires
  ON api_idempotency_key(expires_at, scope_key);
