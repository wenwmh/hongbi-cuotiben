-- Track I1 (#98, #99, #103): paper extraction run isolation, recheck audit status/reason, and formal-paper grading anomaly audit.
-- Strictly idempotent ADD COLUMN IF NOT EXISTS; does not alter existing constraints or indexes.

ALTER TABLE papers
  ADD COLUMN IF NOT EXISTS extract_run_id text,
  ADD COLUMN IF NOT EXISTS extract_token text;

ALTER TABLE question_results
  ADD COLUMN IF NOT EXISTS recheck_status text,
  ADD COLUMN IF NOT EXISTS recheck_reason text;

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS grading_anomalies jsonb;
