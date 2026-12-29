CREATE TABLE IF NOT EXISTS partner_theme_packs (
  id TEXT PRIMARY KEY NOT NULL,
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  sort_order INTEGER NOT NULL DEFAULT 100,
  schema_version INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  eligible_server_ids_json TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CONSTRAINT ck_partner_theme_packs_id CHECK (
    length(id) BETWEEN 1 AND 64
    AND id NOT GLOB '*[^a-z0-9_-]*'
    AND substr(id, 1, 1) GLOB '[a-z0-9]'
  ),
  CONSTRAINT ck_partner_theme_packs_label CHECK (
    length(label) BETWEEN 1 AND 64
    AND length(trim(label)) >= 1
  ),
  CONSTRAINT ck_partner_theme_packs_description CHECK (
    length(description) <= 200
  ),
  CONSTRAINT ck_partner_theme_packs_status CHECK (
    status IN ('draft', 'active', 'archived')
  ),
  CONSTRAINT ck_partner_theme_packs_sort_order CHECK (
    typeof(sort_order) = 'integer' AND sort_order BETWEEN 0 AND 10000
  ),
  CONSTRAINT ck_partner_theme_packs_schema_version CHECK (
    typeof(schema_version) = 'integer' AND schema_version = 1
  ),
  CONSTRAINT ck_partner_theme_packs_config_json CHECK (
    length(CAST(config_json AS BLOB)) BETWEEN 2 AND 8192
  ),
  CONSTRAINT ck_partner_theme_packs_eligible_server_ids_json CHECK (
    eligible_server_ids_json IS NULL
    OR length(CAST(eligible_server_ids_json AS BLOB)) BETWEEN 2 AND 4096
  ),
  CONSTRAINT ck_partner_theme_packs_version CHECK (
    typeof(version) = 'integer' AND version >= 1
  )
);

CREATE INDEX IF NOT EXISTS idx_partner_theme_packs_status_sort
  ON partner_theme_packs (status, sort_order, id);
