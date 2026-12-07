ALTER TABLE community_bot_channel_follow ADD COLUMN server_id TEXT;

UPDATE community_bot_channel_follow
SET server_id = (
  SELECT server_id
  FROM community_channel
  WHERE community_channel.id = community_bot_channel_follow.channel_id
)
WHERE server_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_bot_channel_follow_server
  ON community_bot_channel_follow(server_id, channel_id)
  WHERE server_id IS NOT NULL;
