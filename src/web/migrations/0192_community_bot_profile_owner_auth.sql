-- Additive durable owner-signed profile proof for bots (rename/create offline sync).
ALTER TABLE `community_bot_binding` ADD COLUMN `profile_owner_auth` text;
