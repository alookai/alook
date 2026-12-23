-- Alook V2.1 Pure-Backend Messaging Kernel — Phase 2 (Drop Legacy Bridge)
-- Runs after 100% of Workers run v0.1.114+ (zero live readers/writers on
-- community_message_seq, community_read_state, or idx_channel_member_user_notify_unread).
-- Note: community_channel_member.has_unread column (DEFAULT 1) is intentionally retained
-- until a post-v0.1.115 cleanup so in-flight v0.1.114 Workers remain rolling-deploy safe.

-- 1. Drop all 15 temporary 0168 rolling-deploy bridge triggers first.
DROP TRIGGER IF EXISTS trg_bridge_seq_legacy_to_channel_ins;
DROP TRIGGER IF EXISTS trg_bridge_seq_legacy_to_channel_upd;
DROP TRIGGER IF EXISTS trg_bridge_seq_channel_to_legacy_upd;
DROP TRIGGER IF EXISTS trg_bridge_msg_work_role_ins;
DROP TRIGGER IF EXISTS trg_bridge_msg_visible_seq_ins;
DROP TRIGGER IF EXISTS trg_bridge_msg_soft_del_upd;
DROP TRIGGER IF EXISTS trg_bridge_msg_hard_del;
DROP TRIGGER IF EXISTS trg_bridge_channel_member_ins;
DROP TRIGGER IF EXISTS trg_bridge_channel_member_del;
DROP TRIGGER IF EXISTS trg_bridge_work_thread_ch_ins;
DROP TRIGGER IF EXISTS trg_bridge_cursor_to_read_state_ins;
DROP TRIGGER IF EXISTS trg_bridge_cursor_to_read_state_upd;
DROP TRIGGER IF EXISTS trg_bridge_cursor_to_read_state_rewind;
DROP TRIGGER IF EXISTS trg_bridge_read_state_to_cursor_ins;
DROP TRIGGER IF EXISTS trg_bridge_read_state_to_cursor_upd;

-- 2. Drop all legacy community_read_state (0137) and community_channel_member.has_unread (0142/0144/0152) triggers.
DROP TRIGGER IF EXISTS trg_read_state_stamp_rev_insert;
DROP TRIGGER IF EXISTS trg_read_state_stamp_rev_update;
DROP TRIGGER IF EXISTS trg_read_state_full_sync_on_delete;
DROP TRIGGER IF EXISTS trg_notify_unread_on_seq_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_seq_update;
DROP TRIGGER IF EXISTS trg_notify_unread_on_message_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_message_delete;
DROP TRIGGER IF EXISTS trg_notify_unread_on_message_soft_delete;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_insert;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_update;
DROP TRIGGER IF EXISTS trg_notify_unread_on_read_delete;
DROP TRIGGER IF EXISTS trg_notify_unread_on_member_insert;

-- 3. Drop retired partial index on community_channel_member.has_unread (replaced by idx_cursor_account_unread).
DROP INDEX IF EXISTS "idx_channel_member_user_notify_unread";

-- 4. Drop both retired legacy tables (community_read_state_revision remains live).
DROP TABLE IF EXISTS "community_message_seq";
DROP TABLE IF EXISTS "community_read_state";
