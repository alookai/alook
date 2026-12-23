-- Partial index for hourly 48-hour inactivity auto-archive of unpinned active Workbench threads.
CREATE INDEX IF NOT EXISTS idx_work_thread_meta_auto_archive
  ON work_thread_meta (updated_at, channel_id)
  WHERE archived_at IS NULL AND pinned_at IS NULL;
