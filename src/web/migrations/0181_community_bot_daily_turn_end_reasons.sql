ALTER TABLE community_bot_daily_token_usage
  ADD COLUMN end_reasons TEXT
  CHECK (
    end_reasons IS NULL
    OR (json_valid(end_reasons) AND json_type(end_reasons) = 'object')
  );
