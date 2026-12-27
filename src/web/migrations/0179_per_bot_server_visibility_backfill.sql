-- Backfill each bot's own `community_server_member` row from its owner's row
-- in the same server; orphan bots without an owner membership fail closed (1, 0).
UPDATE community_server_member
SET
  hide_my_bots = COALESCE(src.owner_hide, 1),
  allow_bot_in_private_without_owner = COALESCE(src.owner_allow, 0)
FROM (
  SELECT
    bot_sm.id AS target_id,
    owner_sm.hide_my_bots AS owner_hide,
    owner_sm.allow_bot_in_private_without_owner AS owner_allow
  FROM user AS bot
  INNER JOIN community_server_member AS bot_sm ON bot_sm.user_id = bot.id
  LEFT JOIN community_server_member AS owner_sm
    ON owner_sm.server_id = bot_sm.server_id
   AND owner_sm.user_id = bot."ownerUserId"
  WHERE bot."isBot" = 1
) AS src
WHERE community_server_member.id = src.target_id
  AND (
    community_server_member.hide_my_bots IS NOT COALESCE(src.owner_hide, 1)
    OR community_server_member.allow_bot_in_private_without_owner IS NOT COALESCE(src.owner_allow, 0)
  );
