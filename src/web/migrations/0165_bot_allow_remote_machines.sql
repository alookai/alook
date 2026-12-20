-- Per-bot opt-in/out for cross-machine remote local clone groups (default ON).
ALTER TABLE community_bot_binding ADD COLUMN allow_remote_machines INTEGER NOT NULL DEFAULT 1;
