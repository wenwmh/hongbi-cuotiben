ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS grading_anomalies jsonb;
