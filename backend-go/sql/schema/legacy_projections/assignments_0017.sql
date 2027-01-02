-- Preserves sqlcgen.{Assignment,AssignmentSubmission} struct collapsing for frozen queries
-- that list core 0017+0020 assignment columns explicitly.
ALTER TABLE assignments
  DROP COLUMN allow_late;

ALTER TABLE assignment_submissions
  DROP COLUMN is_late;
