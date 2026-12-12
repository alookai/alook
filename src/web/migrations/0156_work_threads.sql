CREATE TABLE IF NOT EXISTS work_project (
  id TEXT PRIMARY KEY NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  machine_id TEXT REFERENCES community_machine(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  git_branch TEXT,
  default_runtime TEXT,
  default_model TEXT,
  default_effort TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_project_owner_updated
  ON work_project(owner_user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_work_project_machine
  ON work_project(machine_id)
  WHERE machine_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_work_project_owner_machine_cwd
  ON work_project(owner_user_id, machine_id, cwd)
  WHERE machine_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS work_thread_meta (
  channel_id TEXT PRIMARY KEY NOT NULL REFERENCES community_channel(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES work_project(id) ON DELETE SET NULL,
  machine_id TEXT REFERENCES community_machine(id) ON DELETE SET NULL,
  cwd TEXT,
  git_branch TEXT,
  runtime TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  external_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'waiting_input', 'failed')),
  active_turn_id TEXT,
  last_error TEXT,
  pinned_at TEXT,
  archived_at TEXT,
  queued_json TEXT,
  last_usage_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_thread_meta_owner_updated
  ON work_thread_meta(owner_user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_work_thread_meta_project
  ON work_thread_meta(project_id)
  WHERE project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_work_thread_meta_machine_status
  ON work_thread_meta(machine_id, status);
