-- Covering index separating (user_id, relation='access') from historical
-- (user_id, relation='notify') thread memberships, enabling index-only scans
-- for both access checks and user-driven notify-thread enumeration.
CREATE INDEX IF NOT EXISTS idx_channel_member_user_relation_channel
  ON "community_channel_member" ("user_id", "relation", "channel_id");

-- Covering index for read-state cursor lookups so inbox candidate pruning
-- checks (user_id, channel_id, last_read_seq) without table lookups.
CREATE INDEX IF NOT EXISTS idx_read_state_user_channel_seq
  ON "community_read_state" ("user_id", "channel_id", "last_read_seq");

-- Incremental read-state delta sync: stamp each mutated community_read_state
-- row with the account's durable revision and track deletions via
-- full_sync_revision so steady-state reconciles read only changed channels
-- instead of scanning every historical read_state row for the user.
ALTER TABLE "community_read_state" ADD COLUMN "revision" integer DEFAULT 0 NOT NULL;

CREATE INDEX IF NOT EXISTS idx_read_state_user_revision
  ON "community_read_state" ("user_id", "revision");

ALTER TABLE "community_read_state_revision" ADD COLUMN "full_sync_revision" integer DEFAULT 0 NOT NULL;

-- Force any pre-migration client cursor to take one clean full snapshot before
-- entering incremental delta mode.
UPDATE "community_read_state_revision" SET "full_sync_revision" = "revision";

CREATE TRIGGER IF NOT EXISTS trg_read_state_stamp_rev_insert
AFTER INSERT ON "community_read_state"
BEGIN
  UPDATE "community_read_state"
  SET "revision" = COALESCE((
    SELECT "revision" FROM "community_read_state_revision" WHERE "user_id" = NEW."user_id"
  ), 0)
  WHERE "id" = NEW."id";
END;

CREATE TRIGGER IF NOT EXISTS trg_read_state_stamp_rev_update
AFTER UPDATE OF "last_read_seq", "last_read_message_id", "last_read_at" ON "community_read_state"
BEGIN
  UPDATE "community_read_state"
  SET "revision" = COALESCE((
    SELECT "revision" FROM "community_read_state_revision" WHERE "user_id" = NEW."user_id"
  ), 0)
  WHERE "id" = NEW."id";
END;

CREATE TRIGGER IF NOT EXISTS trg_read_state_full_sync_on_delete
AFTER DELETE ON "community_read_state"
BEGIN
  UPDATE "community_read_state_revision"
  SET "full_sync_revision" = MAX("full_sync_revision", "revision")
  WHERE "user_id" = OLD."user_id";
END;

-- Materialized O(1) unarchived forum post counts keyed by (server_id, channel_id).
-- Maintained atomically by triggers on community_channel and community_message_tag
-- so forum sidebar counts read O(forum channels) rows instead of scanning every
-- historical thread and probing community_message_tag per post.
CREATE TABLE IF NOT EXISTS "community_forum_post_count" (
  "server_id" text NOT NULL REFERENCES "community_server"("id") ON DELETE CASCADE,
  "channel_id" text NOT NULL REFERENCES "community_channel"("id") ON DELETE CASCADE,
  "unarchived_count" integer DEFAULT 0 NOT NULL,
  PRIMARY KEY ("server_id", "channel_id")
);

CREATE INDEX IF NOT EXISTS idx_community_forum_post_count_channel_id_lookup
  ON "community_forum_post_count" ("channel_id");

INSERT OR REPLACE INTO "community_forum_post_count" ("server_id", "channel_id", "unarchived_count")
SELECT
  c."server_id",
  c."parent_channel_id",
  COUNT(*)
FROM "community_channel" c
WHERE c."server_id" IS NOT NULL
  AND c."parent_channel_id" IS NOT NULL
  AND c."type" = 'thread'
  AND c."archived" = 0
  AND c."parent_message_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "community_message_tag" t
    WHERE t."message_id" = c."parent_message_id"
      AND t."tag" = 'archived'
  )
GROUP BY c."server_id", c."parent_channel_id";

CREATE TRIGGER IF NOT EXISTS trg_forum_post_count_channel_insert
AFTER INSERT ON "community_channel"
WHEN NEW."server_id" IS NOT NULL
  AND NEW."parent_channel_id" IS NOT NULL
  AND NEW."type" = 'thread'
  AND NEW."archived" = 0
  AND NEW."parent_message_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "community_message_tag"
    WHERE "message_id" = NEW."parent_message_id" AND "tag" = 'archived'
  )
BEGIN
  INSERT INTO "community_forum_post_count" ("server_id", "channel_id", "unarchived_count")
  VALUES (NEW."server_id", NEW."parent_channel_id", 1)
  ON CONFLICT ("server_id", "channel_id")
  DO UPDATE SET "unarchived_count" = "unarchived_count" + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_forum_post_count_channel_delete
AFTER DELETE ON "community_channel"
WHEN OLD."server_id" IS NOT NULL
  AND OLD."parent_channel_id" IS NOT NULL
  AND OLD."type" = 'thread'
  AND OLD."archived" = 0
  AND OLD."parent_message_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "community_message_tag"
    WHERE "message_id" = OLD."parent_message_id" AND "tag" = 'archived'
  )
BEGIN
  UPDATE "community_forum_post_count"
  SET "unarchived_count" = MAX(0, "unarchived_count" - 1)
  WHERE "server_id" = OLD."server_id" AND "channel_id" = OLD."parent_channel_id";
END;

CREATE TRIGGER IF NOT EXISTS trg_forum_post_count_channel_update
AFTER UPDATE OF "server_id", "parent_channel_id", "parent_message_id", "type", "archived" ON "community_channel"
BEGIN
  UPDATE "community_forum_post_count"
  SET "unarchived_count" = MAX(0, "unarchived_count" - 1)
  WHERE OLD."server_id" IS NOT NULL
    AND OLD."parent_channel_id" IS NOT NULL
    AND OLD."type" = 'thread'
    AND OLD."archived" = 0
    AND OLD."parent_message_id" IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM "community_message_tag"
      WHERE "message_id" = OLD."parent_message_id" AND "tag" = 'archived'
    )
    AND "server_id" = OLD."server_id"
    AND "channel_id" = OLD."parent_channel_id";

  INSERT INTO "community_forum_post_count" ("server_id", "channel_id", "unarchived_count")
  SELECT NEW."server_id", NEW."parent_channel_id", 1
  WHERE NEW."server_id" IS NOT NULL
    AND NEW."parent_channel_id" IS NOT NULL
    AND NEW."type" = 'thread'
    AND NEW."archived" = 0
    AND NEW."parent_message_id" IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM "community_message_tag"
      WHERE "message_id" = NEW."parent_message_id" AND "tag" = 'archived'
    )
  ON CONFLICT ("server_id", "channel_id")
  DO UPDATE SET "unarchived_count" = "unarchived_count" + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_forum_post_count_tag_insert
AFTER INSERT ON "community_message_tag"
WHEN NEW."tag" = 'archived'
BEGIN
  UPDATE "community_forum_post_count"
  SET "unarchived_count" = MAX(0, "unarchived_count" - 1)
  WHERE ("server_id", "channel_id") IN (
    SELECT "server_id", "parent_channel_id"
    FROM "community_channel"
    WHERE "parent_message_id" = NEW."message_id"
      AND "server_id" IS NOT NULL
      AND "parent_channel_id" IS NOT NULL
      AND "type" = 'thread'
      AND "archived" = 0
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_forum_post_count_tag_delete
AFTER DELETE ON "community_message_tag"
WHEN OLD."tag" = 'archived'
BEGIN
  INSERT INTO "community_forum_post_count" ("server_id", "channel_id", "unarchived_count")
  SELECT c."server_id", c."parent_channel_id", 1
  FROM "community_channel" c
  WHERE c."parent_message_id" = OLD."message_id"
    AND c."server_id" IS NOT NULL
    AND c."parent_channel_id" IS NOT NULL
    AND c."type" = 'thread'
    AND c."archived" = 0
    AND EXISTS (SELECT 1 FROM "community_channel" p WHERE p."id" = c."parent_channel_id")
    AND EXISTS (SELECT 1 FROM "community_server" s WHERE s."id" = c."server_id")
  ON CONFLICT ("server_id", "channel_id")
  DO UPDATE SET "unarchived_count" = "unarchived_count" + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_forum_post_count_tag_update
AFTER UPDATE OF "tag", "message_id" ON "community_message_tag"
WHEN OLD."tag" = 'archived' OR NEW."tag" = 'archived'
BEGIN
  INSERT INTO "community_forum_post_count" ("server_id", "channel_id", "unarchived_count")
  SELECT c."server_id", c."parent_channel_id", 1
  FROM "community_channel" c
  WHERE OLD."tag" = 'archived'
    AND c."parent_message_id" = OLD."message_id"
    AND c."server_id" IS NOT NULL
    AND c."parent_channel_id" IS NOT NULL
    AND c."type" = 'thread'
    AND c."archived" = 0
    AND EXISTS (SELECT 1 FROM "community_channel" p WHERE p."id" = c."parent_channel_id")
    AND EXISTS (SELECT 1 FROM "community_server" s WHERE s."id" = c."server_id")
  ON CONFLICT ("server_id", "channel_id")
  DO UPDATE SET "unarchived_count" = "unarchived_count" + 1;

  UPDATE "community_forum_post_count"
  SET "unarchived_count" = MAX(0, "unarchived_count" - 1)
  WHERE NEW."tag" = 'archived'
    AND ("server_id", "channel_id") IN (
      SELECT "server_id", "parent_channel_id"
      FROM "community_channel"
      WHERE "parent_message_id" = NEW."message_id"
        AND "server_id" IS NOT NULL
        AND "parent_channel_id" IS NOT NULL
        AND "type" = 'thread'
        AND "archived" = 0
    );
END;
