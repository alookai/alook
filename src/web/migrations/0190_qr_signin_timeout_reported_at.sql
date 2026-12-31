ALTER TABLE qr_signin_session
  ADD COLUMN timeout_reported_at INTEGER
  CHECK (
    timeout_reported_at IS NULL
    OR (
      typeof(timeout_reported_at) = 'integer'
      AND timeout_reported_at BETWEEN 0 AND 9007199254740991
    )
  );
