-- Partial index for hourly 15-day TTL auto-purge of archived Workbench threads.
CREATE INDEX IF NOT EXISTS idx_work_thread_meta_archived_at
  ON work_thread_meta (archived_at, channel_id)
  WHERE archived_at IS NOT NULL;
