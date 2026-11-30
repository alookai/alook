ALTER TABLE community_bot_daily_token_usage
  ADD COLUMN breakdowns TEXT
  CHECK (
    breakdowns IS NULL
    OR (json_valid(breakdowns) AND json_type(breakdowns) = 'array' AND json_array_length(breakdowns) BETWEEN 1 AND 32)
  );
