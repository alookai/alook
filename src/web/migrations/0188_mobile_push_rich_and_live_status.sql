ALTER TABLE community_push_device
  ADD COLUMN capabilities INTEGER NOT NULL DEFAULT 0;

ALTER TABLE community_push_device
  ADD COLUMN live_activity_start_token_encrypted TEXT;

ALTER TABLE community_push_device
  ADD COLUMN live_activity_push_token_encrypted TEXT;

ALTER TABLE community_push_device
  ADD COLUMN live_activity_updated_at TEXT;

ALTER TABLE community_push_device
  ADD COLUMN direct_reply_token_hash TEXT;

ALTER TABLE community_push_device
  ADD COLUMN direct_reply_token_issued_at TEXT;
