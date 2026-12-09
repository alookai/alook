-- Server permissions system: additive policy columns + idempotent bot-owner private-channel backfill.
ALTER TABLE community_server
  ADD COLUMN invite_policy TEXT NOT NULL DEFAULT 'everyone';
ALTER TABLE community_server
  ADD COLUMN private_channel_create_policy TEXT NOT NULL DEFAULT 'everyone';
ALTER TABLE community_server
  ADD COLUMN default_notification_level TEXT NOT NULL DEFAULT 'all';
ALTER TABLE community_server
  ADD COLUMN theme TEXT;

ALTER TABLE community_channel
  ADD COLUMN posting_policy TEXT NOT NULL DEFAULT 'everyone';

ALTER TABLE community_server_member
  ADD COLUMN allow_bot_in_private_without_owner INTEGER NOT NULL DEFAULT 0;

-- Backfill: when allow_bot_in_private_without_owner defaults to 0, add active
-- bot owners to existing private top-level channels where their bots are already
-- members (has_unread = 0; never inserts message rows).
INSERT OR IGNORE INTO community_channel_member (
  id,
  channel_id,
  user_id,
  relation,
  source,
  added_by,
  added_at,
  has_unread
)
SELECT
  'mig0147_' || lower(hex(randomblob(8))),
  ch.id,
  bot_user.ownerUserId,
  'access',
  'added',
  NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  0
FROM community_channel_member AS bot_cm
INNER JOIN community_channel AS ch
  ON ch.id = bot_cm.channel_id
INNER JOIN community_category AS cat
  ON cat.id = ch.category_id
INNER JOIN user AS bot_user
  ON bot_user.id = bot_cm.user_id
INNER JOIN user AS owner_user
  ON owner_user.id = bot_user.ownerUserId
INNER JOIN community_server_member AS owner_sm
  ON owner_sm.server_id = ch.server_id
 AND owner_sm.user_id = bot_user.ownerUserId
WHERE bot_cm.relation = 'access'
  AND ch.server_id IS NOT NULL
  AND ch.parent_channel_id IS NULL
  AND cat.private = 1
  AND bot_user.isBot = 1
  AND bot_user.deletedAt IS NULL
  AND bot_user.ownerUserId IS NOT NULL
  AND owner_user.isBot = 0
  AND owner_user.deletedAt IS NULL
  AND (ch.creator_id IS NULL OR ch.creator_id != bot_user.ownerUserId)
  AND NOT EXISTS (
    SELECT 1
    FROM community_channel_member AS existing_owner_cm
    WHERE existing_owner_cm.channel_id = ch.id
      AND existing_owner_cm.user_id = bot_user.ownerUserId
      AND existing_owner_cm.relation = 'access'
  )
GROUP BY ch.id, bot_user.ownerUserId;
