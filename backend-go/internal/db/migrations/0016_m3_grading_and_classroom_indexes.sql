-- 0016: High-frequency composite indexes for M3 grading and classroom workloads.
-- Fully idempotent so fresh and existing databases converge cleanly.

CREATE INDEX IF NOT EXISTS assignments_owner_class_idx
  ON assignments (owner_id, class_id);

CREATE INDEX IF NOT EXISTS assignment_submissions_assignment_state_idx
  ON assignment_submissions (assignment_id, state);

CREATE INDEX IF NOT EXISTS question_results_submission_order_idx
  ON question_results (submission_id, order_index);
