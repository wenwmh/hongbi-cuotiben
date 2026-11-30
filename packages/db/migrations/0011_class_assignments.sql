CREATE TABLE assignments (
  id text PRIMARY KEY,
  class_id text NOT NULL REFERENCES classes ON DELETE CASCADE,
  request_id uuid NOT NULL,
  request_fingerprint text NOT NULL,
  title text NOT NULL,
  instructions text NOT NULL,
  files jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (class_id, request_id)
);

CREATE TABLE assignment_turn_ins (
  id text PRIMARY KEY,
  assignment_id text NOT NULL REFERENCES assignments ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  request_id uuid NOT NULL,
  request_fingerprint text NOT NULL,
  answer text NOT NULL,
  files jsonb NOT NULL,
  submitted_at timestamptz NOT NULL,
  UNIQUE (assignment_id, student_id)
);
CREATE INDEX assignment_turn_ins_student_idx ON assignment_turn_ins (student_id);
CREATE INDEX memberships_student_idx ON memberships (student_id);
