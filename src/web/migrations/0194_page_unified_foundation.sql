-- Unified Alook Page Foundation:
-- 1. Persist doc-backed excerpt directly on community_page with a composite
--    owner+type index so GET /api/community/pages?type=... returns excerpts
--    in a single indexed D1 query (0 R2 head() calls for post-0194 rows).
-- 2. Explicit external writer grants (community_page_writer) shared across
--    all Alook Page types under the unified resolvePageAccess permission model.
-- Safe additive migration (nullable column, indexes, and new table only).

ALTER TABLE community_page ADD COLUMN excerpt TEXT;

CREATE INDEX idx_community_page_owner_type
  ON community_page (owner_user_id, type, created_at, id);

CREATE TABLE community_page_writer (
  page_id TEXT NOT NULL REFERENCES community_page(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  granted_by TEXT REFERENCES user(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (page_id, user_id)
);

CREATE INDEX idx_community_page_writer_page_created
  ON community_page_writer (page_id, created_at, user_id);

CREATE INDEX idx_community_page_writer_user
  ON community_page_writer (user_id, page_id);

CREATE INDEX idx_community_page_writer_granted_by
  ON community_page_writer (granted_by)
  WHERE granted_by IS NOT NULL;
