ALTER TABLE community_message_mark ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS community_bot_task_event (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES community_message(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_task_event_owner_kind_created ON community_bot_task_event(owner_user_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_task_event_message_created ON community_bot_task_event(message_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_bot_task_event_bot_message_created ON community_bot_task_event(bot_id, message_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_bot_task_event_channel_id ON community_bot_task_event(channel_id);
CREATE INDEX IF NOT EXISTS idx_message_channel_reply_seq ON community_message(channel_id, reply_to_id, seq DESC) WHERE reply_to_id IS NOT NULL;
