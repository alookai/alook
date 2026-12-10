-- Add soft-delete tombstone timestamp to community_message and exclude
-- soft-deleted rows from community_channel_member.has_unread triggers.

ALTER TABLE "community_message" ADD COLUMN "deleted_at" text;

DROP TRIGGER IF EXISTS trg_notify_unread_on_message_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_message_delete;
DROP TRIGGER IF EXISTS trg_notify_unread_on_message_soft_delete;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_update;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_delete;
DROP TRIGGER IF EXISTS trg_notify_unread_on_member_insert;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_message_insert
AFTER INSERT ON "community_message"
WHEN NEW."seq" > 0 AND NEW."deleted_at" IS NULL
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
        AND m."deleted_at" IS NULL
        AND m."seq" > COALESCE((
          SELECT rs."last_read_seq"
          FROM "community_read_state" rs
          WHERE rs."user_id" = "community_channel_member"."user_id"
            AND rs."channel_id" = OLD."channel_id"
        ), 0)
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_message_soft_delete
AFTER UPDATE OF "deleted_at" ON "community_message"
WHEN OLD."deleted_at" IS NULL AND NEW."deleted_at" IS NOT NULL AND NEW."seq" > 0
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = 0
  WHERE "channel_id" = NEW."channel_id"
    AND "relation" = 'notify'
    AND "has_unread" = 1
    AND NOT EXISTS (
      SELECT 1
      FROM "community_message" m
      WHERE m."channel_id" = NEW."channel_id"
        AND m."deleted_at" IS NULL
        AND m."seq" > COALESCE((
          SELECT rs."last_read_seq"
          FROM "community_read_state" rs
          WHERE rs."user_id" = "community_channel_member"."user_id"
            AND rs."channel_id" = NEW."channel_id"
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
        AND m."deleted_at" IS NULL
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
          AND m."deleted_at" IS NULL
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
        AND m."deleted_at" IS NULL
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
          AND m."deleted_at" IS NULL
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
        AND m."deleted_at" IS NULL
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
        AND m."deleted_at" IS NULL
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
          AND m."deleted_at" IS NULL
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
