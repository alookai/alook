CREATE TABLE community_bot_channel_follow (
  bot_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, channel_id)
);
CREATE INDEX idx_community_bot_channel_follow_channel_id
  ON community_bot_channel_follow(channel_id);
