CREATE INDEX IF NOT EXISTS idx_channel_forum_created_all
  ON community_channel(parent_channel_id, created_at DESC, id DESC)
  WHERE type = 'thread' AND NOT (parent_message_id IS NULL);
