-- PR #3C: batch-level Solve-Before-Grade anchor toggle and shared draft standard
ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS solve_before_grade boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS draft_standard jsonb;
