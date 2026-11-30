PRAGMA defer_foreign_keys = ON;

ALTER TABLE community_page
  ADD COLUMN owner_user_id TEXT REFERENCES user(id) ON DELETE CASCADE;

UPDATE community_page
SET owner_user_id = COALESCE(
  (SELECT u."ownerUserId" FROM user u WHERE u.id = community_page.bot_id),
  community_page.bot_id
);

ALTER TABLE community_page
  ADD COLUMN bot_id_creator TEXT REFERENCES user(id) ON DELETE SET NULL;

UPDATE community_page
SET bot_id_creator = bot_id;

DROP INDEX IF EXISTS idx_community_page_bot_id;
ALTER TABLE community_page DROP COLUMN bot_id;
ALTER TABLE community_page RENAME COLUMN bot_id_creator TO bot_id;

ALTER TABLE community_page
  ADD COLUMN public_share_token TEXT;

CREATE INDEX idx_community_page_owner_user_id
  ON community_page(owner_user_id, created_at, id);
CREATE INDEX idx_community_page_bot_id
  ON community_page(bot_id, created_at, id);
CREATE UNIQUE INDEX uq_community_page_public_share_token
  ON community_page(public_share_token)
  WHERE public_share_token IS NOT NULL;
