-- Covering index separating (user_id, relation='access') from historical
-- (user_id, relation='notify') thread memberships, enabling index-only scans
-- for both access checks and user-driven notify-thread enumeration.
CREATE INDEX IF NOT EXISTS idx_channel_member_user_relation_channel
  ON "community_channel_member" ("user_id", "relation", "channel_id");

-- Covering index for read-state cursor lookups so inbox candidate pruning
-- checks (user_id, channel_id, last_read_seq) without table lookups.
CREATE INDEX IF NOT EXISTS idx_read_state_user_channel_seq
  ON "community_read_state" ("user_id", "channel_id", "last_read_seq");
