ALTER TABLE community_machine_backend_quota
  ADD COLUMN daily_history TEXT
  CHECK (
    daily_history IS NULL
    OR (json_valid(daily_history) AND json_type(daily_history) = 'array' AND json_array_length(daily_history) BETWEEN 1 AND 30)
  );
