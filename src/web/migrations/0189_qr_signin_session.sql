CREATE TABLE qr_signin_session (
  id TEXT PRIMARY KEY NOT NULL,
  qr_token_hash TEXT NOT NULL,
  pkce_challenge TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  client_type TEXT NOT NULL,
  device_hint TEXT NOT NULL,
  location_hint TEXT,
  requester_country TEXT,
  requester_city_hash TEXT,
  requester_asn_hash TEXT,
  challenge_code TEXT NOT NULL,
  require_number_match INTEGER NOT NULL DEFAULT 0,
  redirect_path TEXT NOT NULL DEFAULT '/c/me',
  user_id TEXT,
  scanner_client_type TEXT,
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
  failed_at INTEGER,
  CONSTRAINT ck_qr_signin_session_id CHECK (
    length(id) BETWEEN 22 AND 64 AND id NOT GLOB '*[^A-Za-z0-9_-]*'
  ),
  CONSTRAINT ck_qr_signin_session_hashes CHECK (
    length(qr_token_hash) = 64 AND qr_token_hash NOT GLOB '*[^0-9a-f]*'
    AND length(pkce_challenge) = 43 AND pkce_challenge NOT GLOB '*[^A-Za-z0-9_-]*'
    AND client_type IN ('desktop', 'web')
    AND length(device_hint) BETWEEN 1 AND 64
    AND (location_hint IS NULL OR length(location_hint) BETWEEN 1 AND 64)
    AND (requester_country IS NULL OR (
      length(requester_country) = 2 AND requester_country NOT GLOB '*[^A-Z]*'
    ))
    AND (requester_city_hash IS NULL OR (
      length(requester_city_hash) = 64 AND requester_city_hash NOT GLOB '*[^0-9a-f]*'
    ))
    AND (requester_asn_hash IS NULL OR (
      length(requester_asn_hash) = 64 AND requester_asn_hash NOT GLOB '*[^0-9a-f]*'
    ))
    AND length(challenge_code) = 2 AND challenge_code NOT GLOB '*[^0-9]*'
    AND typeof(require_number_match) = 'integer' AND require_number_match IN (0, 1)
    AND length(redirect_path) BETWEEN 1 AND 512 AND redirect_path LIKE '/%'
    AND (user_id IS NULL OR length(user_id) BETWEEN 1 AND 128)
    AND (scanner_client_type IS NULL OR scanner_client_type IN ('mobile_app', 'mobile_web'))
    AND (ott_ciphertext IS NULL OR length(ott_ciphertext) BETWEEN 32 AND 512)
    AND (ott_hash IS NULL OR (length(ott_hash) = 64 AND ott_hash NOT GLOB '*[^0-9a-f]*'))
  ),
  CONSTRAINT ck_qr_signin_session_status CHECK (
    status IN (
      'pending', 'scanned', 'approved', 'exchanging',
      'consumed', 'rejected', 'cancelled', 'failed'
    )
    AND typeof(failed_attempts) = 'integer' AND failed_attempts BETWEEN 0 AND 5
  ),
  CONSTRAINT ck_qr_signin_session_epochs CHECK (
    typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991
    AND typeof(updated_at) = 'integer' AND updated_at BETWEEN created_at AND 9007199254740991
    AND typeof(expires_at) = 'integer' AND expires_at = created_at + 90000
    AND (confirm_expires_at IS NULL OR (
      typeof(confirm_expires_at) = 'integer' AND scanned_at IS NOT NULL
      AND confirm_expires_at = max(expires_at, scanned_at + 30000)
      AND confirm_expires_at <= created_at + 120000
    ))
  ),
  CONSTRAINT ck_qr_signin_session_state CHECK (
    (
      status = 'pending'
      AND user_id IS NULL AND scanner_client_type IS NULL
      AND require_number_match = 0
      AND ott_ciphertext IS NULL AND ott_hash IS NULL
      AND confirm_expires_at IS NULL AND scanned_at IS NULL AND approved_at IS NULL
      AND consumed_at IS NULL AND rejected_at IS NULL AND cancelled_at IS NULL
      AND failed_at IS NULL
    ) OR (
      status = 'scanned'
      AND user_id IS NOT NULL AND scanner_client_type IS NOT NULL
      AND ott_ciphertext IS NULL AND ott_hash IS NULL
      AND confirm_expires_at IS NOT NULL AND scanned_at IS NOT NULL AND approved_at IS NULL
      AND consumed_at IS NULL AND rejected_at IS NULL AND cancelled_at IS NULL
      AND failed_at IS NULL
    ) OR (
      status IN ('approved', 'exchanging')
      AND user_id IS NOT NULL AND scanner_client_type IS NOT NULL
      AND ott_ciphertext IS NOT NULL AND ott_hash IS NOT NULL
      AND confirm_expires_at IS NOT NULL AND scanned_at IS NOT NULL AND approved_at IS NOT NULL
      AND consumed_at IS NULL AND rejected_at IS NULL AND cancelled_at IS NULL
      AND failed_at IS NULL
    ) OR (
      status = 'consumed'
      AND user_id IS NOT NULL AND scanner_client_type IS NOT NULL
      AND ott_ciphertext IS NULL AND ott_hash IS NOT NULL
      AND confirm_expires_at IS NOT NULL AND scanned_at IS NOT NULL AND approved_at IS NOT NULL
      AND consumed_at IS NOT NULL AND rejected_at IS NULL AND cancelled_at IS NULL
      AND failed_at IS NULL
    ) OR (
      status IN ('rejected', 'cancelled', 'failed')
      AND ott_ciphertext IS NULL AND consumed_at IS NULL
      AND (status <> 'rejected' OR rejected_at IS NOT NULL)
      AND (status <> 'cancelled' OR cancelled_at IS NOT NULL)
      AND (status <> 'failed' OR failed_at IS NOT NULL)
    )
  )
) WITHOUT ROWID;

CREATE UNIQUE INDEX uq_qr_signin_session_qr_hash
  ON qr_signin_session(qr_token_hash);
CREATE INDEX idx_qr_signin_session_user_status
  ON qr_signin_session(user_id, status) WHERE user_id IS NOT NULL;
CREATE INDEX idx_qr_signin_session_expires_at
  ON qr_signin_session(expires_at);
CREATE INDEX idx_qr_signin_session_terminal_cleanup
  ON qr_signin_session(status, updated_at);
