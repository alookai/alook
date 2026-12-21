ALTER TABLE community_attachment ADD COLUMN upload_scope TEXT NOT NULL DEFAULT 'human';
ALTER TABLE community_attachment ADD COLUMN remote_machine_id TEXT;
