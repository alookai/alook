-- Alook V2.1 Pure-Backend Messaging Kernel — Phase 1 (Expand)
-- Strict N <-> N+1 rolling-deploy safe: additive columns/table + idempotent backfill +
-- temporary monotonic bidirectional rolling bridge triggers (dropped in follow-up 0169).
-- Zero legacy tables or legacy triggers dropped in Phase 1.

ALTER TABLE "community_channel" ADD COLUMN "last_seq" integer NOT NULL DEFAULT 0;
ALTER TABLE "community_channel" ADD COLUMN "last_visible_seq" integer NOT NULL DEFAULT 0;

ALTER TABLE "community_message" ADD COLUMN "author_role" text NOT NULL DEFAULT 'member';
ALTER TABLE "community_message" ADD COLUMN "mention_ids_json" text;

CREATE TABLE IF NOT EXISTS "account_channel_cursor" (
  "account_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "channel_id" text NOT NULL REFERENCES "community_channel"("id") ON DELETE CASCADE,
  "participating" integer NOT NULL DEFAULT 0,
  "floor_seq" integer NOT NULL DEFAULT 0,
  "read_seq" integer NOT NULL DEFAULT 0,
  "read_message_id" text,
  "read_at" text,
  "has_unread" integer NOT NULL DEFAULT 0,
  "updated_rev" integer NOT NULL DEFAULT 0,
  PRIMARY KEY ("account_id", "channel_id")
);

CREATE INDEX IF NOT EXISTS "idx_cursor_account_unread"
  ON "account_channel_cursor" ("account_id", "channel_id")
  WHERE "participating" = 1 AND "has_unread" = 1;

CREATE INDEX IF NOT EXISTS "idx_cursor_channel_part_account"
  ON "account_channel_cursor" ("channel_id", "participating", "account_id");

CREATE INDEX IF NOT EXISTS "idx_cursor_account_rev"
  ON "account_channel_cursor" ("account_id", "updated_rev");

CREATE INDEX IF NOT EXISTS "idx_cursor_read_message_id"
  ON "account_channel_cursor" ("read_message_id")
  WHERE "read_message_id" IS NOT NULL;

-- 1a. Backfill community_channel.last_seq (monotonic full order) and last_visible_seq (non-deleted, non-system).
UPDATE "community_channel"
SET
  "last_seq" = MAX(
    "last_seq",
    COALESCE((SELECT s."next_seq" FROM "community_message_seq" s WHERE s."channel_id" = "community_channel"."id"), 0),
    COALESCE((SELECT MAX(m."seq") FROM "community_message" m WHERE m."channel_id" = "community_channel"."id"), 0)
  ),
  "last_visible_seq" = COALESCE((
    SELECT MAX(m."seq")
    FROM "community_message" m
    WHERE m."channel_id" = "community_channel"."id"
      AND m."deleted_at" IS NULL
      AND COALESCE(m."type", 'default') != 'system'
  ), 0);

-- 1b. Guarantee N <-> N+1 invariant: community_message_seq.next_seq >= community_channel.last_seq.
INSERT INTO "community_message_seq" ("channel_id", "next_seq")
SELECT "id", "last_seq"
FROM "community_channel"
WHERE "last_seq" > 0
ON CONFLICT ("channel_id") DO UPDATE SET
  "next_seq" = MAX("community_message_seq"."next_seq", excluded."next_seq");

-- 2. Backfill community_message.author_role for existing WorkThread agent turns and work-agent approval cards.
-- Scoped via work_thread_meta / work_thread channels to avoid scanning non-work messages.
UPDATE "community_message"
SET "author_role" = 'work_agent'
WHERE "author_role" != 'work_agent'
  AND "channel_id" IN (
    SELECT "channel_id" FROM "work_thread_meta"
    UNION
    SELECT "id" FROM "community_channel" WHERE "type" = 'work_thread'
  )
  AND (
    "client_nonce" GLOB 'srv:work-turn:*'
    OR (
      "embeds" IS NOT NULL
      AND json_valid("embeds") = 1
      AND json_type("embeds") = 'array'
      AND json_extract("embeds", '$[0].kind') = 'work_turn'
    )
    OR (
      "type" IN ('bot_creation_request', 'server_setup_request', 'bot_trigger_request')
      AND EXISTS (
        SELECT 1
        FROM "community_channel" c
        WHERE c."id" = "community_message"."channel_id"
          AND c."type" = 'work_thread'
          AND c."creator_id" = "community_message"."author_id"
      )
    )
  );

-- 3. Backfill community_message.mention_ids_json from existing direct community_mention rows.
UPDATE "community_message"
SET "mention_ids_json" = (
  SELECT json_group_array(uid)
  FROM (
    SELECT DISTINCT cm."user_id" AS uid
    FROM "community_mention" cm
    WHERE cm."message_id" = "community_message"."id"
      AND cm."kind" = 'mention'
    ORDER BY cm."user_id"
  )
)
WHERE "mention_ids_json" IS NULL
  AND "id" IN (
    SELECT DISTINCT cm."message_id"
    FROM "community_mention" cm
    WHERE cm."kind" = 'mention'
  );

-- 4a. Backfill participating rows from community_channel_member (notify threads + DM/group_dm/work_thread access).
-- Uses ORDER BY created_at DESC, seq DESC LIMIT 1 for deterministic tie-breaking on idx_message_channel_created.
INSERT INTO "account_channel_cursor" (
  "account_id", "channel_id", "participating", "floor_seq", "read_seq", "has_unread", "updated_rev"
)
SELECT
  cm."user_id",
  cm."channel_id",
  1,
  CASE
    WHEN c."type" IN ('thread', 'group_dm') AND cm."added_at" IS NOT NULL THEN COALESCE((
      SELECT m."seq"
      FROM "community_message" m
      WHERE m."channel_id" = cm."channel_id"
        AND m."created_at" < cm."added_at"
      ORDER BY m."created_at" DESC, m."seq" DESC
      LIMIT 1
    ), 0)
    ELSE 0
  END,
  0,
  0,
  0
FROM "community_channel_member" cm
INNER JOIN "community_channel" c ON c."id" = cm."channel_id"
INNER JOIN "user" u ON u."id" = cm."user_id"
WHERE cm."relation" = 'notify'
   OR (cm."relation" = 'access' AND c."type" IN ('dm', 'group_dm', 'work_thread'))
ON CONFLICT ("account_id", "channel_id") DO UPDATE SET
  "participating" = 1,
  "floor_seq" = CASE
    WHEN "account_channel_cursor"."floor_seq" > 0 AND excluded."floor_seq" > 0
      THEN MIN("account_channel_cursor"."floor_seq", excluded."floor_seq")
    ELSE MAX("account_channel_cursor"."floor_seq", excluded."floor_seq")
  END;

-- 4b. Backfill work_thread owner participating rows (owners may not hold an explicit channel_member row).
INSERT INTO "account_channel_cursor" (
  "account_id", "channel_id", "participating", "floor_seq", "read_seq", "has_unread", "updated_rev"
)
SELECT c."creator_id", c."id", 1, 0, 0, 0, 0
FROM "community_channel" c
INNER JOIN "user" u ON u."id" = c."creator_id"
WHERE c."type" = 'work_thread'
  AND c."creator_id" IS NOT NULL
ON CONFLICT ("account_id", "channel_id") DO UPDATE SET
  "participating" = 1,
  "floor_seq" = 0;

-- 4c. Backfill read cursors from community_read_state.
INSERT INTO "account_channel_cursor" (
  "account_id", "channel_id", "participating", "floor_seq", "read_seq", "read_message_id", "read_at", "has_unread", "updated_rev"
)
SELECT
  rs."user_id",
  rs."channel_id",
  0,
  0,
  rs."last_read_seq",
  rs."last_read_message_id",
  rs."last_read_at",
  0,
  rs."revision"
FROM "community_read_state" rs
INNER JOIN "community_channel" c ON c."id" = rs."channel_id"
INNER JOIN "user" u ON u."id" = rs."user_id"
ON CONFLICT ("account_id", "channel_id") DO UPDATE SET
  "read_seq" = MAX("account_channel_cursor"."read_seq", excluded."read_seq"),
  "read_message_id" = CASE
    WHEN excluded."read_seq" >= "account_channel_cursor"."read_seq" THEN excluded."read_message_id"
    ELSE "account_channel_cursor"."read_message_id"
  END,
  "read_at" = CASE
    WHEN excluded."read_seq" >= "account_channel_cursor"."read_seq" THEN excluded."read_at"
    ELSE "account_channel_cursor"."read_at"
  END,
  "updated_rev" = MAX("account_channel_cursor"."updated_rev", excluded."updated_rev");

-- 4d. Compute exact has_unread for participating small-membership channels
-- (includes muted channels for passiveUnread discovery on GET /attention; excludes archived
-- channels/posts/work_threads, system, silent NO_REPLY turns, empty channels, and self-only tails).
UPDATE "account_channel_cursor"
SET "has_unread" = CASE
  WHEN "participating" = 1
    AND EXISTS (
      SELECT 1
      FROM "community_channel" c
      WHERE c."id" = "account_channel_cursor"."channel_id"
        AND c."type" IN ('dm', 'group_dm', 'thread', 'work_thread')
        AND COALESCE(c."archived", 0) = 0
        AND c."last_visible_seq" > 0
        AND c."last_visible_seq" > MAX("account_channel_cursor"."read_seq", "account_channel_cursor"."floor_seq")
        AND (
          c."type" != 'work_thread'
          OR NOT EXISTS (
            SELECT 1
            FROM "work_thread_meta" wtm
            WHERE wtm."channel_id" = c."id"
              AND wtm."archived_at" IS NOT NULL
          )
        )
        AND (
          c."parent_message_id" IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM "community_message_tag" t
            WHERE t."message_id" = c."parent_message_id"
              AND t."tag" = 'archived'
          )
        )
        AND EXISTS (
          SELECT 1
          FROM "community_message" m
          WHERE m."channel_id" = c."id"
            AND m."deleted_at" IS NULL
            AND COALESCE(m."type", 'default') != 'system'
            AND m."seq" > MAX("account_channel_cursor"."read_seq", "account_channel_cursor"."floor_seq")
            AND NOT (
              c."type" = 'work_thread'
              AND m."author_role" = 'work_agent'
              AND trim(COALESCE(m."content", ''), ' ' || char(9, 10, 13)) IN ('NO_REPLY', '`NO_REPLY`')
            )
            AND (
              m."author_id" != "account_channel_cursor"."account_id"
              OR (c."type" = 'work_thread' AND m."author_role" = 'work_agent')
            )
        )
    )
  THEN 1
  ELSE 0
END;

-- 5. Temporary monotonic (non-recursive) N <-> N+1 bidirectional rolling-deploy bridge triggers.
-- Keep v0.1.113 (community_message_seq / community_read_state / community_channel_member) and
-- v0.1.114 (community_channel.last_seq / last_visible_seq / account_channel_cursor / author_role)
-- 100% consistent with 0s downtime and instant rollback.
-- All 13 temporary bridge triggers (alongside the 12 legacy triggers and 2 legacy tables) are
-- dropped in the post-deploy 0169_messaging_kernel_drop.sql cleanup migration once 100% of Workers
-- run v0.1.114+.

CREATE TRIGGER IF NOT EXISTS trg_bridge_seq_legacy_to_channel_ins
AFTER INSERT ON "community_message_seq"
BEGIN
  UPDATE "community_channel"
  SET "last_seq" = NEW."next_seq"
  WHERE "id" = NEW."channel_id" AND "last_seq" < NEW."next_seq";
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_seq_legacy_to_channel_upd
AFTER UPDATE OF "next_seq" ON "community_message_seq"
WHEN NEW."next_seq" > OLD."next_seq"
BEGIN
  UPDATE "community_channel"
  SET "last_seq" = NEW."next_seq"
  WHERE "id" = NEW."channel_id" AND "last_seq" < NEW."next_seq";
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_seq_channel_to_legacy_upd
AFTER UPDATE OF "last_seq" ON "community_channel"
WHEN NEW."last_seq" > OLD."last_seq"
BEGIN
  INSERT INTO "community_message_seq" ("channel_id", "next_seq")
  VALUES (NEW."id", NEW."last_seq")
  ON CONFLICT ("channel_id") DO UPDATE SET
    "next_seq" = excluded."next_seq"
  WHERE "community_message_seq"."next_seq" < excluded."next_seq";
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_msg_work_role_ins
AFTER INSERT ON "community_message"
WHEN NEW."author_role" = 'member'
  AND (
    NEW."client_nonce" GLOB 'srv:work-turn:*'
    OR NEW."type" IN ('bot_creation_request', 'server_setup_request', 'bot_trigger_request')
    OR (json_valid(NEW."embeds") AND json_extract(NEW."embeds", '$[0].kind') = 'work_turn')
  )
  AND EXISTS (
    SELECT 1 FROM "community_channel" c
    WHERE c."id" = NEW."channel_id" AND c."type" = 'work_thread'
  )
BEGIN
  UPDATE "community_message"
  SET "author_role" = 'work_agent'
  WHERE "id" = NEW."id" AND "author_role" = 'member';
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_msg_visible_seq_ins
AFTER INSERT ON "community_message"
WHEN NEW."deleted_at" IS NULL AND COALESCE(NEW."type", 'default') != 'system' AND NEW."seq" > 0
BEGIN
  UPDATE "community_channel"
  SET "last_visible_seq" = NEW."seq"
  WHERE "id" = NEW."channel_id" AND "last_visible_seq" < NEW."seq";

  UPDATE "account_channel_cursor"
  SET "has_unread" = 1
  WHERE "channel_id" = NEW."channel_id"
    AND "participating" = 1
    AND "has_unread" = 0
    AND MAX("read_seq", "floor_seq") < NEW."seq"
    AND (
      "account_id" != NEW."author_id"
      OR (
        (SELECT c."type" FROM "community_channel" c WHERE c."id" = NEW."channel_id") = 'work_thread'
        AND (
          NEW."author_role" = 'work_agent'
          OR NEW."client_nonce" GLOB 'srv:work-turn:*'
          OR NEW."type" IN ('bot_creation_request', 'server_setup_request', 'bot_trigger_request')
          OR (json_valid(NEW."embeds") AND json_extract(NEW."embeds", '$[0].kind') = 'work_turn')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM "community_channel" c
      WHERE c."id" = NEW."channel_id"
        AND c."archived" = 0
        AND (
          c."parent_message_id" IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM "community_message_tag" t
            WHERE t."message_id" = c."parent_message_id" AND t."tag" = 'archived'
          )
        )
        AND NOT (
          c."type" = 'work_thread'
          AND (
            NEW."author_role" = 'work_agent'
            OR NEW."client_nonce" GLOB 'srv:work-turn:*'
            OR (json_valid(NEW."embeds") AND json_extract(NEW."embeds", '$[0].kind') = 'work_turn')
          )
          AND trim(COALESCE(NEW."content", ''), ' ' || char(9, 10, 13)) IN ('NO_REPLY', '`NO_REPLY`')
        )
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_msg_soft_del_upd
AFTER UPDATE OF "deleted_at" ON "community_message"
WHEN OLD."deleted_at" IS NULL AND NEW."deleted_at" IS NOT NULL
BEGIN
  UPDATE "community_channel"
  SET "last_visible_seq" = COALESCE((
    SELECT MAX(m."seq") FROM "community_message" m
    WHERE m."channel_id" = NEW."channel_id"
      AND m."deleted_at" IS NULL
      AND COALESCE(m."type", 'default') != 'system'
  ), 0)
  WHERE "id" = NEW."channel_id" AND "last_visible_seq" = NEW."seq";

  UPDATE "account_channel_cursor"
  SET "has_unread" = 0
  WHERE "channel_id" = NEW."channel_id"
    AND "participating" = 1
    AND "has_unread" = 1
    AND MAX("read_seq", "floor_seq") >= COALESCE((
      SELECT c."last_visible_seq" FROM "community_channel" c WHERE c."id" = NEW."channel_id"
    ), 0);
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_msg_hard_del
AFTER DELETE ON "community_message"
WHEN OLD."deleted_at" IS NULL AND COALESCE(OLD."type", 'default') != 'system'
BEGIN
  UPDATE "community_channel"
  SET "last_visible_seq" = COALESCE((
    SELECT MAX(m."seq") FROM "community_message" m
    WHERE m."channel_id" = OLD."channel_id"
      AND m."deleted_at" IS NULL
      AND COALESCE(m."type", 'default') != 'system'
  ), 0)
  WHERE "id" = OLD."channel_id" AND "last_visible_seq" = OLD."seq";

  UPDATE "account_channel_cursor"
  SET "has_unread" = 0
  WHERE "channel_id" = OLD."channel_id"
    AND "participating" = 1
    AND "has_unread" = 1
    AND MAX("read_seq", "floor_seq") >= COALESCE((
      SELECT c."last_visible_seq" FROM "community_channel" c WHERE c."id" = OLD."channel_id"
    ), 0);
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_channel_member_ins
AFTER INSERT ON "community_channel_member"
WHEN NEW."relation" IN ('notify', 'access')
BEGIN
  INSERT INTO "account_channel_cursor" (
    "account_id", "channel_id", "participating", "floor_seq",
    "read_seq", "read_message_id", "read_at", "has_unread", "updated_rev"
  )
  SELECT
    NEW."user_id",
    NEW."channel_id",
    1,
    CASE
      WHEN c."type" IN ('dm', 'work_thread') THEN 0
      WHEN NEW."relation" = 'notify' AND NEW."source" = 'mention'
        THEN MAX(COALESCE(c."last_seq", 0) - 1, 0)
      ELSE COALESCE(c."last_seq", 0)
    END,
    0,
    NULL,
    NULL,
    CASE
      WHEN c."type" IN ('dm', 'work_thread') AND c."last_visible_seq" > 0
        THEN 1
      WHEN NEW."relation" = 'notify'
        AND NEW."source" = 'mention'
        AND c."last_visible_seq" > 0
        THEN 1
      ELSE 0
    END,
    0
  FROM "community_channel" c
  WHERE c."id" = NEW."channel_id"
    AND (
      (c."type" = 'thread' AND NEW."relation" = 'notify')
      OR (c."type" IN ('dm', 'group_dm', 'work_thread') AND NEW."relation" = 'access')
    )
  ON CONFLICT ("account_id", "channel_id") DO UPDATE SET
    "participating" = 1,
    "floor_seq" = excluded."floor_seq",
    "has_unread" = CASE
      WHEN excluded."has_unread" = 1 THEN 1
      ELSE "account_channel_cursor"."has_unread"
    END
  WHERE "account_channel_cursor"."participating" = 0;
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_channel_member_del
AFTER DELETE ON "community_channel_member"
WHEN OLD."relation" IN ('notify', 'access')
BEGIN
  UPDATE "account_channel_cursor"
  SET "participating" = 0, "has_unread" = 0
  WHERE "account_id" = OLD."user_id"
    AND "channel_id" = OLD."channel_id"
    AND "participating" = 1
    AND EXISTS (
      SELECT 1 FROM "community_channel" c
      WHERE c."id" = OLD."channel_id"
        AND (
          (c."type" = 'thread' AND OLD."relation" = 'notify')
          OR (c."type" IN ('dm', 'group_dm', 'work_thread') AND OLD."relation" = 'access')
        )
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_work_thread_ch_ins
AFTER INSERT ON "community_channel"
WHEN NEW."type" = 'work_thread' AND NEW."creator_id" IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO "account_channel_cursor" (
    "account_id", "channel_id", "participating", "floor_seq",
    "read_seq", "read_message_id", "read_at", "has_unread", "updated_rev"
  )
  VALUES (NEW."creator_id", NEW."id", 1, 0, 0, NULL, NULL, 0, 0);
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_cursor_to_read_state_ins
AFTER INSERT ON "account_channel_cursor"
WHEN NEW."read_seq" > 0 AND NEW."read_message_id" IS NOT NULL
BEGIN
  INSERT INTO "community_read_state" (
    "id", "user_id", "channel_id", "last_read_at", "last_read_message_id", "last_read_seq", "revision"
  )
  VALUES (
    NEW."account_id" || ':' || NEW."channel_id",
    NEW."account_id",
    NEW."channel_id",
    COALESCE(NEW."read_at", ''),
    NEW."read_message_id",
    NEW."read_seq",
    NEW."updated_rev"
  )
  ON CONFLICT ("user_id", "channel_id") DO UPDATE SET
    "last_read_at" = excluded."last_read_at",
    "last_read_message_id" = excluded."last_read_message_id",
    "last_read_seq" = excluded."last_read_seq",
    "revision" = MAX("community_read_state"."revision", excluded."revision")
  WHERE "community_read_state"."last_read_seq" < excluded."last_read_seq";
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_cursor_to_read_state_upd
AFTER UPDATE OF "read_seq", "read_message_id", "read_at" ON "account_channel_cursor"
WHEN NEW."read_seq" > OLD."read_seq" AND NEW."read_message_id" IS NOT NULL
BEGIN
  INSERT INTO "community_read_state" (
    "id", "user_id", "channel_id", "last_read_at", "last_read_message_id", "last_read_seq", "revision"
  )
  VALUES (
    NEW."account_id" || ':' || NEW."channel_id",
    NEW."account_id",
    NEW."channel_id",
    COALESCE(NEW."read_at", ''),
    NEW."read_message_id",
    NEW."read_seq",
    NEW."updated_rev"
  )
  ON CONFLICT ("user_id", "channel_id") DO UPDATE SET
    "last_read_at" = excluded."last_read_at",
    "last_read_message_id" = excluded."last_read_message_id",
    "last_read_seq" = excluded."last_read_seq",
    "revision" = MAX("community_read_state"."revision", excluded."revision")
  WHERE "community_read_state"."last_read_seq" < excluded."last_read_seq";
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_cursor_to_read_state_rewind
AFTER UPDATE OF "read_seq" ON "account_channel_cursor"
WHEN NEW."read_seq" < OLD."read_seq"
BEGIN
  DELETE FROM "community_read_state"
  WHERE "user_id" = NEW."account_id"
    AND "channel_id" = NEW."channel_id"
    AND (NEW."read_seq" <= 0 OR NEW."read_message_id" IS NULL);

  UPDATE "community_read_state"
  SET "last_read_seq" = NEW."read_seq",
      "last_read_message_id" = NEW."read_message_id",
      "last_read_at" = COALESCE(NEW."read_at", '')
  WHERE "user_id" = NEW."account_id"
    AND "channel_id" = NEW."channel_id"
    AND NEW."read_seq" > 0
    AND NEW."read_message_id" IS NOT NULL
    AND "last_read_seq" > NEW."read_seq";
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_read_state_to_cursor_ins
AFTER INSERT ON "community_read_state"
WHEN NEW."last_read_seq" > 0 AND NEW."last_read_message_id" IS NOT NULL
BEGIN
  INSERT INTO "account_channel_cursor" (
    "account_id", "channel_id", "participating", "floor_seq",
    "read_seq", "read_message_id", "read_at", "has_unread", "updated_rev"
  )
  SELECT
    NEW."user_id",
    NEW."channel_id",
    CASE
      WHEN c."type" IN ('dm', 'group_dm', 'work_thread') THEN 1
      WHEN c."type" = 'thread' AND EXISTS (
        SELECT 1 FROM "community_channel_member" cm
        WHERE cm."channel_id" = c."id" AND cm."user_id" = NEW."user_id" AND cm."relation" = 'notify'
      ) THEN 1
      ELSE 0
    END,
    0,
    NEW."last_read_seq",
    NEW."last_read_message_id",
    NEW."last_read_at",
    CASE
      WHEN (
        c."type" IN ('dm', 'group_dm', 'work_thread')
        OR (c."type" = 'thread' AND EXISTS (
          SELECT 1 FROM "community_channel_member" cm
          WHERE cm."channel_id" = c."id" AND cm."user_id" = NEW."user_id" AND cm."relation" = 'notify'
        ))
      ) AND c."last_visible_seq" > NEW."last_read_seq"
      THEN 1
      ELSE 0
    END,
    MAX(
      NEW."revision",
      COALESCE((
        SELECT r."revision" FROM "community_read_state_revision" r WHERE r."user_id" = NEW."user_id"
      ), 0)
    )
  FROM "community_channel" c
  WHERE c."id" = NEW."channel_id"
  ON CONFLICT ("account_id", "channel_id") DO UPDATE SET
    "read_seq" = excluded."read_seq",
    "read_message_id" = excluded."read_message_id",
    "read_at" = excluded."read_at",
    "has_unread" = CASE
      WHEN "account_channel_cursor"."participating" = 0 THEN 0
      WHEN MAX(excluded."read_seq", "account_channel_cursor"."floor_seq") >= COALESCE((
        SELECT ch."last_visible_seq" FROM "community_channel" ch WHERE ch."id" = excluded."channel_id"
      ), 0) THEN 0
      ELSE "account_channel_cursor"."has_unread"
    END,
    "updated_rev" = MAX("account_channel_cursor"."updated_rev", excluded."updated_rev")
  WHERE "account_channel_cursor"."read_seq" < excluded."read_seq";
END;

CREATE TRIGGER IF NOT EXISTS trg_bridge_read_state_to_cursor_upd
AFTER UPDATE OF "last_read_seq", "last_read_message_id", "last_read_at" ON "community_read_state"
WHEN NEW."last_read_seq" > OLD."last_read_seq" AND NEW."last_read_message_id" IS NOT NULL
BEGIN
  INSERT INTO "account_channel_cursor" (
    "account_id", "channel_id", "participating", "floor_seq",
    "read_seq", "read_message_id", "read_at", "has_unread", "updated_rev"
  )
  SELECT
    NEW."user_id",
    NEW."channel_id",
    CASE
      WHEN c."type" IN ('dm', 'group_dm', 'work_thread') THEN 1
      WHEN c."type" = 'thread' AND EXISTS (
        SELECT 1 FROM "community_channel_member" cm
        WHERE cm."channel_id" = c."id" AND cm."user_id" = NEW."user_id" AND cm."relation" = 'notify'
      ) THEN 1
      ELSE 0
    END,
    0,
    NEW."last_read_seq",
    NEW."last_read_message_id",
    NEW."last_read_at",
    CASE
      WHEN (
        c."type" IN ('dm', 'group_dm', 'work_thread')
        OR (c."type" = 'thread' AND EXISTS (
          SELECT 1 FROM "community_channel_member" cm
          WHERE cm."channel_id" = c."id" AND cm."user_id" = NEW."user_id" AND cm."relation" = 'notify'
        ))
      ) AND c."last_visible_seq" > NEW."last_read_seq"
      THEN 1
      ELSE 0
    END,
    MAX(
      NEW."revision",
      COALESCE((
        SELECT r."revision" FROM "community_read_state_revision" r WHERE r."user_id" = NEW."user_id"
      ), 0)
    )
  FROM "community_channel" c
  WHERE c."id" = NEW."channel_id"
  ON CONFLICT ("account_id", "channel_id") DO UPDATE SET
    "read_seq" = excluded."read_seq",
    "read_message_id" = excluded."read_message_id",
    "read_at" = excluded."read_at",
    "has_unread" = CASE
      WHEN "account_channel_cursor"."participating" = 0 THEN 0
      WHEN MAX(excluded."read_seq", "account_channel_cursor"."floor_seq") >= COALESCE((
        SELECT ch."last_visible_seq" FROM "community_channel" ch WHERE ch."id" = excluded."channel_id"
      ), 0) THEN 0
      ELSE "account_channel_cursor"."has_unread"
    END,
    "updated_rev" = MAX("account_channel_cursor"."updated_rev", excluded."updated_rev")
  WHERE "account_channel_cursor"."read_seq" < excluded."read_seq";
END;
