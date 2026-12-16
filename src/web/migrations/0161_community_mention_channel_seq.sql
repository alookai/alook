-- Denormalize (channel_id, message_seq) onto community_mention so mentions-only
-- unread queries seek O(K_unread_mentions) via covering index
-- idx_mention_user_channel_seq instead of scanning O(M_unmentioned) messages.
ALTER TABLE community_mention ADD COLUMN channel_id TEXT;
ALTER TABLE community_mention ADD COLUMN message_seq INTEGER;

UPDATE community_mention
SET
  channel_id = m.channel_id,
  message_seq = m.seq
FROM community_message AS m
WHERE m.id = community_mention.message_id
  AND (community_mention.channel_id IS NULL OR community_mention.message_seq IS NULL);

-- Zero-downtime deploy safety & raw-SQL fixture compatibility: backfill
-- (channel_id, message_seq) whenever a writer omits either column. Zero
-- overhead once writers supply both columns.
CREATE TRIGGER IF NOT EXISTS trg_community_mention_fill_channel_seq
AFTER INSERT ON community_mention
WHEN NEW.channel_id IS NULL OR NEW.message_seq IS NULL
BEGIN
  UPDATE community_mention
  SET
    channel_id = COALESCE(NEW.channel_id, (SELECT channel_id FROM community_message WHERE id = NEW.message_id)),
    message_seq = COALESCE(NEW.message_seq, (SELECT seq FROM community_message WHERE id = NEW.message_id))
  WHERE id = NEW.id;
END;

CREATE INDEX IF NOT EXISTS idx_mention_user_channel_seq
  ON community_mention (user_id, channel_id, message_seq, message_id);
