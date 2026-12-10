CREATE TABLE IF NOT EXISTS community_dm_pin (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
  pinned_at TEXT NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_community_dm_pin_channel
  ON community_dm_pin(channel_id);

CREATE INDEX IF NOT EXISTS idx_community_dm_pin_user_pinned
  ON community_dm_pin(user_id, pinned_at);
