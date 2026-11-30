ALTER TABLE assignments ADD COLUMN grading_batch_id text REFERENCES batches(id) ON DELETE SET NULL;
ALTER TABLE assignment_turn_ins
  ADD COLUMN grading_submission_id text REFERENCES submissions(id) ON DELETE SET NULL,
  ADD COLUMN reviews jsonb NOT NULL DEFAULT '[]'::jsonb;
