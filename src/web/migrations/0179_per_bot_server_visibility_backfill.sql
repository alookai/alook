-- Backfill each bot's own community_server_member row from its owner's
-- server-level hide_my_bots and allow_bot_in_private_without_owner values so
-- per-bot visibility starts with exact rollout parity (fail-closed 1/0 if owner
-- is absent). Uses index-driven user_id IN (...) and skips rows that already
-- match target flags to avoid scanning human rows or rewriting unchanged rows.
UPDATE community_server_member
SET
  hide_my_bots = COALESCE(
    (
      SELECT owner_sm.hide_my_bots
      FROM user AS bot_u
      INNER JOIN community_server_member AS owner_sm
        ON owner_sm.server_id = community_server_member.server_id
        AND owner_sm.user_id = bot_u.ownerUserId
      WHERE bot_u.id = community_server_member.user_id
        AND bot_u.isBot = 1
        AND bot_u.ownerUserId IS NOT NULL
    ),
    1
  ),
  allow_bot_in_private_without_owner = COALESCE(
    (
      SELECT owner_sm.allow_bot_in_private_without_owner
      FROM user AS bot_u
      INNER JOIN community_server_member AS owner_sm
        ON owner_sm.server_id = community_server_member.server_id
        AND owner_sm.user_id = bot_u.ownerUserId
      WHERE bot_u.id = community_server_member.user_id
        AND bot_u.isBot = 1
        AND bot_u.ownerUserId IS NOT NULL
    ),
    0
  )
WHERE user_id IN (
  SELECT id
  FROM user
  WHERE isBot = 1
)
  AND (
    hide_my_bots != COALESCE(
      (
        SELECT owner_sm.hide_my_bots
        FROM user AS bot_u
        INNER JOIN community_server_member AS owner_sm
          ON owner_sm.server_id = community_server_member.server_id
          AND owner_sm.user_id = bot_u.ownerUserId
        WHERE bot_u.id = community_server_member.user_id
          AND bot_u.isBot = 1
          AND bot_u.ownerUserId IS NOT NULL
      ),
      1
    )
    OR allow_bot_in_private_without_owner != COALESCE(
      (
        SELECT owner_sm.allow_bot_in_private_without_owner
        FROM user AS bot_u
        INNER JOIN community_server_member AS owner_sm
          ON owner_sm.server_id = community_server_member.server_id
          AND owner_sm.user_id = bot_u.ownerUserId
        WHERE bot_u.id = community_server_member.user_id
          AND bot_u.isBot = 1
          AND bot_u.ownerUserId IS NOT NULL
      ),
      0
    )
  );
