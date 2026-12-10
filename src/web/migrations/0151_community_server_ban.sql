CREATE TABLE IF NOT EXISTS community_server_ban (
  server_id TEXT NOT NULL REFERENCES community_server(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  banned_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (server_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_community_server_ban_server_created
  ON community_server_ban(server_id, created_at DESC, user_id DESC);

CREATE INDEX IF NOT EXISTS idx_community_server_ban_banned_by_lookup
  ON community_server_ban(banned_by);

CREATE INDEX IF NOT EXISTS idx_community_server_ban_user_lookup
  ON community_server_ban(user_id);
