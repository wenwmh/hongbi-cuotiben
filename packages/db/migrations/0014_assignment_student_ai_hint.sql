ALTER TABLE assignments
  ADD COLUMN IF NOT EXISTS allow_student_ai_hint boolean NOT NULL DEFAULT false;
