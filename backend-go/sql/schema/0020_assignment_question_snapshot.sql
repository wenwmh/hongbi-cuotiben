ALTER TABLE assignments ADD COLUMN IF NOT EXISTS question_snapshot JSONB;
ALTER TABLE assignments ADD COLUMN IF NOT EXISTS question_snapshot_figure_keys TEXT[];

CREATE INDEX IF NOT EXISTS idx_assignments_snapshot_figure_keys
  ON assignments USING GIN (question_snapshot_figure_keys)
  WHERE question_snapshot_figure_keys IS NOT NULL;
