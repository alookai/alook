ALTER TABLE community_message_mark ADD COLUMN following INTEGER NOT NULL DEFAULT 1;
CREATE INDEX idx_mark_user_following_channel ON community_message_mark(user_id, following, channel_id);
