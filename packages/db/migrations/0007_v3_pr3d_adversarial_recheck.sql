-- PR #3D: batch adversarial recheck mode and per-question independent recheck payload
ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS recheck_mode text NOT NULL DEFAULT 'off'
    CHECK (recheck_mode IN ('off', 'smart'));

ALTER TABLE question_results
  ADD COLUMN IF NOT EXISTS recheck jsonb;
