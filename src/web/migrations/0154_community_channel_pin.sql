CREATE TABLE IF NOT EXISTS community_channel_pin (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
  pinned_at TEXT NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_community_channel_pin_channel
  ON community_channel_pin(channel_id);

CREATE INDEX IF NOT EXISTS idx_community_channel_pin_user_pinned
  ON community_channel_pin(user_id, pinned_at);

INSERT OR IGNORE INTO community_channel_pin (user_id, channel_id, pinned_at)
SELECT user_id, channel_id, pinned_at FROM community_dm_pin;
