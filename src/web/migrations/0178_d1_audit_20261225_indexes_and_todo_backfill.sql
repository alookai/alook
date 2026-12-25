-- 2026-12-25 daily D1 audit fixes:
-- 1) Dedicated answered_at column + partial index on community_question_todo so
--    pending Decision Card queries stay O(1) without overloading dismissed_at
--    (keeps idx_community_question_todo_user_active intact for N <-> N+1 rolling deploys).
ALTER TABLE community_question_todo ADD COLUMN answered_at TEXT;

-- Backfill answered_at for historically answered todos using MIN(r.created_at || '')
-- to defeat SQLite's MIN/MAX index-substitution trap and stay O(1) via
-- idx_community_message_channel_reply_author.
UPDATE community_question_todo
SET answered_at = COALESCE(
  (
    SELECT MIN(r.created_at || '')
    FROM community_message AS r
    WHERE r.channel_id = community_question_todo.channel_id
      AND r.reply_to_id = community_question_todo.message_id
      AND r.author_id = community_question_todo.user_id
      AND r.deleted_at IS NULL
      AND COALESCE(r.type, 'default') != 'system'
  ),
  created_at
)
WHERE dismissed_at IS NULL
  AND answered_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM community_message AS r
    WHERE r.channel_id = community_question_todo.channel_id
      AND r.reply_to_id = community_question_todo.message_id
      AND r.author_id = community_question_todo.user_id
      AND r.deleted_at IS NULL
      AND COALESCE(r.type, 'default') != 'system'
  );

CREATE INDEX IF NOT EXISTS idx_community_question_todo_user_pending
  ON community_question_todo (user_id, created_at DESC, message_id DESC)
  WHERE dismissed_at IS NULL AND answered_at IS NULL;

-- 2) Covering index for community_bot_private_inbox retention & latest-delivery queries
--    (eliminates USE TEMP B-TREE FOR LAST TERM OF ORDER BY on ORDER BY created_at_ms DESC, id DESC).
DROP INDEX IF EXISTS idx_community_bot_private_inbox_source_created;
CREATE INDEX IF NOT EXISTS idx_community_bot_private_inbox_source_created
  ON community_bot_private_inbox (source_kind, source_id, created_at_ms DESC, id DESC);

-- 3) Covering index for ranked thread participants window query
--    (eliminates USE TEMP B-TREE FOR LAST 2 TERMS OF ORDER BY on PARTITION BY channel_id ORDER BY added_at, user_id).
CREATE INDEX IF NOT EXISTS idx_channel_member_channel_relation_added_user
  ON community_channel_member (channel_id, relation, added_at, user_id);
