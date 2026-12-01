-- Partial composite index for top-level server channels ordered by position
-- (skips all threads/forum posts sharing server_id in community_channel)
CREATE INDEX IF NOT EXISTS idx_channel_server_top_position
  ON "community_channel" ("server_id", "position")
  WHERE "parent_channel_id" IS NULL;

-- Composite index for kind-filtered bot audit log cursor pagination without TEMP B-TREE
CREATE INDEX IF NOT EXISTS idx_bot_activity_event_bot_kind_created
  ON "community_bot_activity_event" ("bot_id", "kind", "created_at" DESC, "id" DESC);

-- Channel-scoped tag index so listDistinctTagsForChannel uses a covering index scan
-- instead of scanning every message in community_message for the channel
ALTER TABLE "community_message_tag"
  ADD COLUMN "channel_id" TEXT REFERENCES "community_channel"("id") ON DELETE CASCADE;

UPDATE "community_message_tag"
SET "channel_id" = (
  SELECT "channel_id" FROM "community_message"
  WHERE "community_message"."id" = "community_message_tag"."message_id"
)
WHERE "channel_id" IS NULL;

CREATE INDEX IF NOT EXISTS idx_message_tag_channel_tag
  ON "community_message_tag" ("channel_id", "tag");

-- Expression index for listChildChannels ordered by latest activity DESC without TEMP B-TREE
CREATE INDEX IF NOT EXISTS idx_channel_parent_activity
  ON "community_channel" ("parent_channel_id", coalesce("last_message_at", "created_at") DESC, "id" DESC)
  WHERE "parent_channel_id" IS NOT NULL;

-- Denormalize message created_at onto community_mention so listUnreadMentions streams
-- in created_at DESC order via index without materializing all unread mentions into a TEMP B-TREE
ALTER TABLE "community_mention"
  ADD COLUMN "created_at" TEXT;

UPDATE "community_mention"
SET "created_at" = (
  SELECT "created_at" FROM "community_message"
  WHERE "community_message"."id" = "community_mention"."message_id"
)
WHERE "created_at" IS NULL;

CREATE INDEX IF NOT EXISTS idx_mention_user_unread_created
  ON "community_mention" ("user_id", "created_at" DESC)
  WHERE "read" = 0;
