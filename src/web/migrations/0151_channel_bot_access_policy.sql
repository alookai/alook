ALTER TABLE community_channel
  ADD COLUMN bot_access_policy TEXT NOT NULL DEFAULT 'all';
