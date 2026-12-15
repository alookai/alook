ALTER TABLE community_attachment ADD COLUMN display_mode TEXT;

CREATE TABLE community_user_meme (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL REFERENCES community_attachment(id) ON DELETE RESTRICT,
  source_hash TEXT NOT NULL,
  tag TEXT NOT NULL DEFAULT '',
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX uq_community_user_meme_owner_hash
  ON community_user_meme(owner_user_id, source_hash);

CREATE INDEX idx_community_user_meme_owner_order
  ON community_user_meme(owner_user_id, last_used_at DESC, created_at DESC);

CREATE INDEX idx_community_user_meme_attachment
  ON community_user_meme(attachment_id, owner_user_id);

DROP TRIGGER IF EXISTS delete_attachment_last_message_reference;

CREATE TRIGGER delete_attachment_last_message_reference
AFTER DELETE ON community_message_attachment
BEGIN
  DELETE FROM community_attachment
  WHERE id = OLD.attachment_id
    AND NOT EXISTS (
      SELECT 1 FROM community_message_attachment WHERE attachment_id = OLD.attachment_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM community_page WHERE archive_attachment_id = OLD.attachment_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM community_user_meme WHERE attachment_id = OLD.attachment_id
    );
END;
