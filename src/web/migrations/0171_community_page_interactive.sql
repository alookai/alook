CREATE TABLE IF NOT EXISTS community_page_state (
  page_id TEXT PRIMARY KEY REFERENCES community_page(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
