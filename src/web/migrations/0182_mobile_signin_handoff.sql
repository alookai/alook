CREATE TABLE mobile_signin_handoff (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  qr_token_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  claim_challenge TEXT,
  device_hint TEXT,
  ott_ciphertext TEXT,
  ott_hash TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  confirm_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  scanned_at INTEGER,
  approved_at INTEGER,
  consumed_at INTEGER,
  rejected_at INTEGER,
  cancelled_at INTEGER,
  replaced_at INTEGER,
  failed_at INTEGER,
  CONSTRAINT ck_mobile_signin_handoff_id CHECK (
    length(id) BETWEEN 22 AND 64 AND id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  CONSTRAINT ck_mobile_signin_handoff_user CHECK (
    length(user_id) BETWEEN 1 AND 128
  ),
  CONSTRAINT ck_mobile_signin_handoff_hashes CHECK (
    length(qr_token_hash) = 64 AND qr_token_hash NOT GLOB '*[^0-9a-f]*'
    AND length(code_hash) = 64 AND code_hash NOT GLOB '*[^0-9a-f]*'
    AND (claim_challenge IS NULL OR (
      length(claim_challenge) = 43 AND claim_challenge NOT GLOB '*[^A-Za-z0-9_-]*'
    ))
    AND (device_hint IS NULL OR length(device_hint) BETWEEN 1 AND 64)
    AND (ott_ciphertext IS NULL OR length(ott_ciphertext) BETWEEN 32 AND 512)
    AND (ott_hash IS NULL OR (length(ott_hash) = 64 AND ott_hash NOT GLOB '*[^0-9a-f]*'))
  ),
  CONSTRAINT ck_mobile_signin_handoff_status CHECK (
    status IN (
      'pending', 'scanned', 'approved', 'exchanging',
      'consumed', 'rejected', 'cancelled', 'replaced', 'failed'
    )
    AND typeof(failed_attempts) = 'integer' AND failed_attempts BETWEEN 0 AND 5
  ),
  CONSTRAINT ck_mobile_signin_handoff_epochs CHECK (
    typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991
    AND typeof(updated_at) = 'integer' AND updated_at BETWEEN created_at AND 9007199254740991
    AND typeof(expires_at) = 'integer' AND expires_at = created_at + 60000
    AND (confirm_expires_at IS NULL OR (
      typeof(confirm_expires_at) = 'integer' AND scanned_at IS NOT NULL
      AND confirm_expires_at = max(expires_at, scanned_at + 30000)
      AND confirm_expires_at <= created_at + 90000
    ))
  ),
  CONSTRAINT ck_mobile_signin_handoff_state CHECK (
    (
      status = 'pending'
      AND claim_challenge IS NULL AND device_hint IS NULL
      AND ott_ciphertext IS NULL AND ott_hash IS NULL
      AND confirm_expires_at IS NULL AND scanned_at IS NULL AND approved_at IS NULL
      AND consumed_at IS NULL AND rejected_at IS NULL AND cancelled_at IS NULL
      AND replaced_at IS NULL AND failed_at IS NULL
    ) OR (
      status = 'scanned'
      AND claim_challenge IS NOT NULL AND device_hint IS NOT NULL
      AND ott_ciphertext IS NULL AND ott_hash IS NULL
      AND confirm_expires_at IS NOT NULL AND scanned_at IS NOT NULL AND approved_at IS NULL
      AND consumed_at IS NULL AND rejected_at IS NULL AND cancelled_at IS NULL
      AND replaced_at IS NULL AND failed_at IS NULL
    ) OR (
      status IN ('approved', 'exchanging')
      AND claim_challenge IS NOT NULL AND device_hint IS NOT NULL
      AND ott_ciphertext IS NOT NULL AND ott_hash IS NOT NULL
      AND confirm_expires_at IS NOT NULL AND scanned_at IS NOT NULL AND approved_at IS NOT NULL
      AND consumed_at IS NULL AND rejected_at IS NULL AND cancelled_at IS NULL
      AND replaced_at IS NULL AND failed_at IS NULL
    ) OR (
      status = 'consumed'
      AND claim_challenge IS NOT NULL AND device_hint IS NOT NULL
      AND ott_ciphertext IS NULL AND ott_hash IS NOT NULL
      AND confirm_expires_at IS NOT NULL AND scanned_at IS NOT NULL AND approved_at IS NOT NULL
      AND consumed_at IS NOT NULL AND rejected_at IS NULL AND cancelled_at IS NULL
      AND replaced_at IS NULL AND failed_at IS NULL
    ) OR (
      status IN ('rejected', 'cancelled', 'replaced', 'failed')
      AND ott_ciphertext IS NULL AND consumed_at IS NULL
      AND (status <> 'rejected' OR rejected_at IS NOT NULL)
      AND (status <> 'cancelled' OR cancelled_at IS NOT NULL)
      AND (status <> 'replaced' OR replaced_at IS NOT NULL)
      AND (status <> 'failed' OR failed_at IS NOT NULL)
    )
  )
) WITHOUT ROWID;

CREATE UNIQUE INDEX uq_mobile_signin_handoff_qr_hash
  ON mobile_signin_handoff(qr_token_hash);
CREATE UNIQUE INDEX uq_mobile_signin_handoff_active_code
  ON mobile_signin_handoff(code_hash) WHERE status = 'pending';
CREATE UNIQUE INDEX uq_mobile_signin_handoff_user_live
  ON mobile_signin_handoff(user_id) WHERE status IN ('pending', 'scanned', 'approved', 'exchanging');
CREATE INDEX idx_mobile_signin_handoff_user_status ON mobile_signin_handoff(user_id, status);
CREATE INDEX idx_mobile_signin_handoff_expires_at ON mobile_signin_handoff(expires_at);
CREATE INDEX idx_mobile_signin_handoff_terminal_cleanup ON mobile_signin_handoff(status, updated_at);
