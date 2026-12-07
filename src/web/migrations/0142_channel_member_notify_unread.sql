-- Track per-user thread unread candidacy on community_channel_member so
-- listParticipatingUnreadCandidateThreads reads O(unread notify threads) via
-- partial index instead of scanning every historical notify thread membership.
ALTER TABLE "community_channel_member" ADD COLUMN "has_unread" integer DEFAULT 1 NOT NULL;

UPDATE "community_channel_member"
SET "has_unread" = 0
WHERE "relation" = 'notify'
  AND EXISTS (
    SELECT 1
    FROM "community_read_state" rs
    INNER JOIN "community_message_seq" ms ON ms."channel_id" = "community_channel_member"."channel_id"
    WHERE rs."user_id" = "community_channel_member"."user_id"
      AND rs."channel_id" = "community_channel_member"."channel_id"
      AND rs."last_read_seq" IS NOT NULL
      AND rs."last_read_seq" >= ms."next_seq"
  );

CREATE INDEX IF NOT EXISTS idx_channel_member_user_notify_unread
  ON "community_channel_member" ("user_id", "channel_id")
  WHERE "relation" = 'notify' AND "has_unread" = 1;

-- Maintain has_unread atomically at the SQLite engine level so every write path
-- (message send, read/ack, mark-all-read, delete-message rewind, forum thread
-- creation, and thread joins) preserves zero-drift unread visibility.
CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_seq_insert
AFTER INSERT ON "community_message_seq"
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = 1
  WHERE "channel_id" = NEW."channel_id"
    AND "relation" = 'notify'
    AND "has_unread" = 0;
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_seq_update
AFTER UPDATE OF "next_seq" ON "community_message_seq"
WHEN NEW."next_seq" > OLD."next_seq"
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = 1
  WHERE "channel_id" = NEW."channel_id"
    AND "relation" = 'notify'
    AND "has_unread" = 0;
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_read_insert
AFTER INSERT ON "community_read_state"
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = CASE
    WHEN NEW."last_read_seq" IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM "community_message_seq" ms
        WHERE ms."channel_id" = NEW."channel_id"
          AND NEW."last_read_seq" >= ms."next_seq"
      )
    THEN 0
    ELSE 1
  END
  WHERE "channel_id" = NEW."channel_id"
    AND "user_id" = NEW."user_id"
    AND "relation" = 'notify'
    AND "has_unread" != CASE
      WHEN NEW."last_read_seq" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "community_message_seq" ms
          WHERE ms."channel_id" = NEW."channel_id"
            AND NEW."last_read_seq" >= ms."next_seq"
        )
      THEN 0
      ELSE 1
    END;
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_read_update
AFTER UPDATE OF "last_read_seq" ON "community_read_state"
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = CASE
    WHEN NEW."last_read_seq" IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM "community_message_seq" ms
        WHERE ms."channel_id" = NEW."channel_id"
          AND NEW."last_read_seq" >= ms."next_seq"
      )
    THEN 0
    ELSE 1
  END
  WHERE "channel_id" = NEW."channel_id"
    AND "user_id" = NEW."user_id"
    AND "relation" = 'notify'
    AND "has_unread" != CASE
      WHEN NEW."last_read_seq" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "community_message_seq" ms
          WHERE ms."channel_id" = NEW."channel_id"
            AND NEW."last_read_seq" >= ms."next_seq"
        )
      THEN 0
      ELSE 1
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
    AND "has_unread" = 0;
END;

CREATE TRIGGER IF NOT EXISTS trg_notify_unread_on_member_insert
AFTER INSERT ON "community_channel_member"
WHEN NEW."relation" = 'notify'
  AND NEW."has_unread" = 1
  AND EXISTS (
    SELECT 1
    FROM "community_read_state" rs
    INNER JOIN "community_message_seq" ms ON ms."channel_id" = NEW."channel_id"
    WHERE rs."user_id" = NEW."user_id"
      AND rs."channel_id" = NEW."channel_id"
      AND rs."last_read_seq" IS NOT NULL
      AND rs."last_read_seq" >= ms."next_seq"
  )
BEGIN
  UPDATE "community_channel_member"
  SET "has_unread" = 0
  WHERE "id" = NEW."id";
END;
