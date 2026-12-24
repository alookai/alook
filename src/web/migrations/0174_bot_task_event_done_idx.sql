CREATE INDEX IF NOT EXISTS idx_bot_task_event_done_message_created
  ON community_bot_task_event (message_id, created_at DESC, id DESC)
  WHERE kind = 'done';
