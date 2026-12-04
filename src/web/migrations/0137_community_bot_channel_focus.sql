CREATE TABLE community_bot_channel_focus (
  bot_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, channel_id)
);
CREATE INDEX idx_community_bot_channel_focus_channel_id
  ON community_bot_channel_focus(channel_id);
