CREATE TABLE IF NOT EXISTS community_user_feedback (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CONSTRAINT user_feedback_text_bytes CHECK (length(CAST(text AS BLOB)) BETWEEN 1 AND 10240)
);
CREATE INDEX IF NOT EXISTS idx_user_feedback_user_created ON community_user_feedback(user_id, created_at);
