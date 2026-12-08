-- Fix community_channel_member.has_unread drift on empty threads and deleted
-- tail messages by anchoring unread triggers to surviving community_message
-- rows instead of monotonic community_message_seq.next_seq.

DROP TRIGGER IF EXISTS trg_notify_unread_on_seq_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_seq_update;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_update;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_delete;
DROP TRIGGER IF EXISTS trg_notify_unread_on_member_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_message_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_message_delete;

-- Backfill all notify rows to exact surviving-message truth (clears stuck
-- has_unread = 1 on empty threads and threads whose tail message was deleted,
-- and repairs any missed 0 -> 1 rows).
UPDATE "community_channel_member"
SET "has_unread" = CASE
  WHEN EXISTS (
    SELECT 1
    FROM "community_message" m
    WHERE m."channel_id" = "community_channel_member"."channel_id"
      AND m."seq" > COALESCE((
        SELECT rs."last_read_seq"
        FROM "community_read_state" rs
        WHERE rs."user_id" = "community_channel_member"."user_id"
          AND rs."channel_id" = "community_channel_member"."channel_id"
      ), 0)
  )
  THEN 1
  ELSE 0
END
WHERE "relation" = 'notify'
  AND "has_unread" != CASE
    WHEN EXISTS (
      SELECT 1
      FROM "community_message" m
      WHERE m."channel_id" = "community_channel_member"."channel_id"
        AND m."seq" > COALESCE((
          SELECT rs."last_read_seq"
          FROM "community_read_state" rs
          WHERE rs."user_id" = "community_channel_member"."user_id"
            AND rs."channel_id" = "community_channel_member"."channel_id"
        ), 0)
    )
    THEN 1
    ELSE 0
  END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_message_insert
AFTER INSERT ON "community_message"
WHEN NEW."seq" > 0
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = 1
  WHERE "channel_id" = NEW."channel_id"
    AND "relation" = 'notify'
    AND "has_unread" = 0
    AND COALESCE((
      SELECT rs."last_read_seq"
      FROM "community_read_state" rs
      WHERE rs."user_id" = "community_channel_member"."user_id"
        AND rs."channel_id" = NEW."channel_id"
    ), 0) < NEW."seq";
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_message_delete
AFTER DELETE ON "community_message"
WHEN OLD."seq" > 0
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = 0
  WHERE "channel_id" = OLD."channel_id"
    AND "relation" = 'notify'
    AND "has_unread" = 1
    AND NOT EXISTS (
      SELECT 1
      FROM "community_message" m
      WHERE m."channel_id" = OLD."channel_id"
        AND m."seq" > COALESCE((
          SELECT rs."last_read_seq"
          FROM "community_read_state" rs
          WHERE rs."user_id" = "community_channel_member"."user_id"
            AND rs."channel_id" = OLD."channel_id"
        ), 0)
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_read_insert
AFTER INSERT ON "community_read_state"
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = CASE
    WHEN EXISTS (
      SELECT 1
      FROM "community_message" m
      WHERE m."channel_id" = NEW."channel_id"
        AND m."seq" > COALESCE(NEW."last_read_seq", 0)
    )
    THEN 1
    ELSE 0
  END
  WHERE "channel_id" = NEW."channel_id"
    AND "user_id" = NEW."user_id"
    AND "relation" = 'notify'
    AND "has_unread" != CASE
      WHEN EXISTS (
        SELECT 1
        FROM "community_message" m
        WHERE m."channel_id" = NEW."channel_id"
          AND m."seq" > COALESCE(NEW."last_read_seq", 0)
      )
      THEN 1
      ELSE 0
    END;
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_read_update
AFTER UPDATE OF "last_read_seq" ON "community_read_state"
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = CASE
    WHEN EXISTS (
      SELECT 1
      FROM "community_message" m
      WHERE m."channel_id" = NEW."channel_id"
        AND m."seq" > COALESCE(NEW."last_read_seq", 0)
    )
    THEN 1
    ELSE 0
  END
  WHERE "channel_id" = NEW."channel_id"
    AND "user_id" = NEW."user_id"
    AND "relation" = 'notify'
    AND "has_unread" != CASE
      WHEN EXISTS (
        SELECT 1
        FROM "community_message" m
        WHERE m."channel_id" = NEW."channel_id"
          AND m."seq" > COALESCE(NEW."last_read_seq", 0)
      )
      THEN 1
      ELSE 0
    END;
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_read_delete
AFTER DELETE ON "community_read_state"
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = 1
  WHERE "channel_id" = OLD."channel_id"
    AND "user_id" = OLD."user_id"
    AND "relation" = 'notify'
    AND "has_unread" = 0
    AND EXISTS (
      SELECT 1
      FROM "community_message" m
      WHERE m."channel_id" = OLD."channel_id"
        AND m."seq" > 0
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_member_insert
AFTER INSERT ON "community_channel_member"
WHEN NEW."relation" = 'notify'
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = CASE
    WHEN EXISTS (
      SELECT 1
      FROM "community_message" m
      WHERE m."channel_id" = NEW."channel_id"
        AND m."seq" > COALESCE((
          SELECT rs."last_read_seq"
          FROM "community_read_state" rs
          WHERE rs."user_id" = NEW."user_id"
            AND rs."channel_id" = NEW."channel_id"
        ), 0)
    )
    THEN 1
    ELSE 0
  END
  WHERE "id" = NEW."id"
    AND "has_unread" != CASE
      WHEN EXISTS (
        SELECT 1
        FROM "community_message" m
        WHERE m."channel_id" = NEW."channel_id"
          AND m."seq" > COALESCE((
            SELECT rs."last_read_seq"
            FROM "community_read_state" rs
            WHERE rs."user_id" = NEW."user_id"
              AND rs."channel_id" = NEW."channel_id"
          ), 0)
      )
      THEN 1
      ELSE 0
    END;
END;
