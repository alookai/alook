CREATE TABLE IF NOT EXISTS community_machine_device_claim (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  device_fingerprint TEXT NOT NULL,
  machine_id TEXT NOT NULL REFERENCES community_machine(id) ON DELETE CASCADE,
  operation_id TEXT,
  recovery_proof_hash TEXT,
  recovery_expires_at INTEGER,
  recovered_at INTEGER,
  bootstrap_token_hash TEXT,
  bootstrap_expires_at INTEGER,
  bootstrap_consumed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_community_machine_device_claim_machine_id
  ON community_machine_device_claim(machine_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_community_machine_device_claim_user_op
  ON community_machine_device_claim(user_id, operation_id)
  WHERE operation_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_community_machine_device_claim_bootstrap_hash
  ON community_machine_device_claim(bootstrap_token_hash)
  WHERE bootstrap_token_hash IS NOT NULL;

INSERT OR IGNORE INTO community_machine_device_claim (
  user_id,
  device_fingerprint,
  machine_id,
  operation_id,
  recovery_proof_hash,
  recovery_expires_at,
  recovered_at,
  bootstrap_token_hash,
  bootstrap_expires_at,
  bootstrap_consumed_at,
  created_at,
  updated_at
)
SELECT
  user_id,
  device_fingerprint,
  id,
  NULL,
  NULL,
  NULL,
  NULL,
  NULL,
  NULL,
  NULL,
  CAST(COALESCE(strftime('%s', created_at), strftime('%s', 'now')) AS INTEGER) * 1000,
  CAST(COALESCE(strftime('%s', updated_at), strftime('%s', 'now')) AS INTEGER) * 1000
FROM (
  SELECT
    id,
    user_id,
    device_fingerprint,
    created_at,
    updated_at,
    ROW_NUMBER() OVER (
      PARTITION BY user_id, device_fingerprint
      ORDER BY
        CASE WHEN status = 'online' THEN 0 ELSE 1 END ASC,
        updated_at DESC,
        created_at DESC,
        id DESC
    ) AS rn
  FROM community_machine
  WHERE device_fingerprint IS NOT NULL AND device_fingerprint != ''
)
WHERE rn = 1;
