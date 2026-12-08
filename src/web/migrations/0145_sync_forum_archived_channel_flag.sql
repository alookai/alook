-- Backfill community_channel.archived = 1 for forum threads whose opener message
-- carries the canonical 'archived' tag.
-- Idempotent: re-running touches 0 rows, and trg_forum_post_count_channel_update
-- (0137) is a 0-delta no-op because the 'archived' tag already exists in
-- community_message_tag.
UPDATE "community_channel"
SET "archived" = 1
WHERE "type" = 'thread'
  AND "archived" = 0
  AND "parent_message_id" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM "community_message_tag" AS t
    WHERE t."message_id" = "community_channel"."parent_message_id"
      AND t."tag" = 'archived'
  );
