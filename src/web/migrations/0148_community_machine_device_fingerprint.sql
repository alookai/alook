ALTER TABLE community_machine ADD COLUMN device_fingerprint TEXT;
CREATE INDEX idx_community_machine_user_device_fingerprint
  ON community_machine(user_id, device_fingerprint);
