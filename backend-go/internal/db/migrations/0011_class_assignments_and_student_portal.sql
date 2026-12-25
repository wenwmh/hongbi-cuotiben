-- 0011: Class assignments, student portal submissions, and per-owner mistake isolation.
-- Fully idempotent so fresh and existing databases converge cleanly.

ALTER TABLE mistakes DROP CONSTRAINT IF EXISTS mistakes_question_result_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS mistakes_owner_question_result_uidx
  ON mistakes (owner_id, question_result_id)
  WHERE question_result_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS assignments (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  class_id text NOT NULL REFERENCES classes ON DELETE CASCADE,
  batch_id text NOT NULL UNIQUE REFERENCES batches ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  attachments jsonb NOT NULL DEFAULT '[]',
  due_at timestamptz,
  allow_resubmit boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS assignments_class_idx ON assignments (class_id, created_at DESC);
CREATE INDEX IF NOT EXISTS assignments_owner_idx ON assignments (owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS assignment_submissions (
  id text PRIMARY KEY,
  assignment_id text NOT NULL REFERENCES assignments ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  submission_id text UNIQUE REFERENCES submissions ON DELETE SET NULL,
  files jsonb NOT NULL DEFAULT '[]',
  note text NOT NULL DEFAULT '',
  revision integer NOT NULL DEFAULT 1,
  state text NOT NULL CHECK (state IN ('submitted', 'grading', 'graded', 'returned')),
  teacher_note text NOT NULL DEFAULT '',
  submitted_at timestamptz NOT NULL,
  returned_at timestamptz,
  updated_at timestamptz NOT NULL,
  UNIQUE (assignment_id, student_id)
);

CREATE INDEX IF NOT EXISTS assignment_submissions_assignment_idx ON assignment_submissions (assignment_id);
CREATE INDEX IF NOT EXISTS assignment_submissions_student_idx ON assignment_submissions (student_id);
