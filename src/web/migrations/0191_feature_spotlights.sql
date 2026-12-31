-- Post-update feature spotlight catalog & cross-device human dismissal state.
-- Additive-only migration.

CREATE TABLE IF NOT EXISTS feature_spotlights (
  id TEXT PRIMARY KEY CHECK (
    length(id) BETWEEN 1 AND 48
    AND id NOT GLOB '*[^a-z0-9_-]*'
    AND substr(id, 1, 1) GLOB '[a-z0-9]'
    AND id GLOB '*[a-z_-]*'
  ),
  release_version TEXT NOT NULL CHECK (
    length(release_version) BETWEEN 1 AND 32
    AND release_version NOT GLOB '*[^a-z0-9.-]*'
  ),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  priority INTEGER NOT NULL DEFAULT 100 CHECK (
    typeof(priority) = 'integer' AND priority BETWEEN 0 AND 10000
  ),
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (
    typeof(schema_version) = 'integer' AND schema_version = 1
  ),
  payload_json TEXT NOT NULL CHECK (
    length(CAST(payload_json AS BLOB)) BETWEEN 2 AND 16384
  ),
  published_at TEXT NOT NULL CHECK (length(published_at) BETWEEN 20 AND 40),
  expires_at TEXT NOT NULL CHECK (
    length(expires_at) BETWEEN 20 AND 40
    AND expires_at > published_at
  ),
  version INTEGER NOT NULL DEFAULT 1 CHECK (
    typeof(version) = 'integer' AND version >= 1
  ),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_feature_spotlights_status_priority
  ON feature_spotlights (status, priority DESC, published_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS community_user_spotlight_dismissal (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  spotlight_id TEXT NOT NULL REFERENCES feature_spotlights(id) ON DELETE CASCADE,
  action TEXT NOT NULL DEFAULT 'dismissed' CHECK (
    action IN ('dismissed', 'completed', 'cta_clicked')
  ),
  dismissed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, spotlight_id)
);

CREATE INDEX IF NOT EXISTS idx_spotlight_dismissal_user_time
  ON community_user_spotlight_dismissal (user_id, dismissed_at DESC, spotlight_id ASC);

CREATE INDEX IF NOT EXISTS idx_spotlight_dismissal_spotlight
  ON community_user_spotlight_dismissal (spotlight_id);
