-- Unify bot bio storage onto community_user_profile.about_me while keeping
-- community_bot_binding.instruction mirrored for zero-downtime rollout safety.

INSERT INTO community_user_profile (user_id, about_me)
SELECT b.user_id, b.instruction
FROM community_bot_binding AS b
INNER JOIN user AS u ON u.id = b.user_id
WHERE u.isBot = 1
  AND b.instruction IS NOT NULL
  AND b.instruction <> ''
ON CONFLICT(user_id) DO UPDATE
SET about_me = excluded.about_me
WHERE community_user_profile.about_me IS NULL
   OR community_user_profile.about_me = '';

UPDATE community_bot_binding
SET instruction = (
  SELECT p.about_me
  FROM community_user_profile AS p
  WHERE p.user_id = community_bot_binding.user_id
)
WHERE EXISTS (
  SELECT 1
  FROM community_user_profile AS p
  WHERE p.user_id = community_bot_binding.user_id
    AND p.about_me IS NOT NULL
    AND p.about_me <> ''
    AND p.about_me <> community_bot_binding.instruction
);
