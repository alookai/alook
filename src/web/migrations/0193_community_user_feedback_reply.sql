ALTER TABLE community_user_feedback ADD COLUMN reply_text TEXT CHECK (reply_text IS NULL OR length(CAST(reply_text AS BLOB)) BETWEEN 1 AND 10240);
ALTER TABLE community_user_feedback ADD COLUMN replied_at TEXT;
ALTER TABLE community_user_feedback ADD COLUMN reply_read_at TEXT;
ALTER TABLE community_user_feedback ADD COLUMN reply_dismissed_at TEXT;
CREATE INDEX IF NOT EXISTS idx_user_feedback_user_replied
  ON community_user_feedback(user_id, replied_at DESC, id DESC)
  WHERE reply_text IS NOT NULL AND reply_dismissed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_feedback_created
  ON community_user_feedback(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_user_feedback_unreplied_created
  ON community_user_feedback(created_at DESC, id DESC)
  WHERE reply_text IS NULL;
