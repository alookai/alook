CREATE INDEX IF NOT EXISTS idx_mention_user_channel_unread_seq
  ON community_mention (user_id, channel_id, message_seq, id)
  WHERE read = 0;
