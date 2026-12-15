-- Per-channel default notification level (`NULL` = inherit server default).
-- Valid values when set: 'all' | 'mentions' | 'nothing'.
-- Precedence: user_channel > user_parent > user_server > channel_default > parent_default > server_default > 'all'.
ALTER TABLE community_channel ADD COLUMN default_notification_level TEXT;
