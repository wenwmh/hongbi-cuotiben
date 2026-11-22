-- PR #3B: paper question rubric, student steps, step scores, multi-page spans, error tags, and detailed PDF export cache
ALTER TABLE paper_questions
  ADD COLUMN IF NOT EXISTS rubric jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE question_results
  ADD COLUMN IF NOT EXISTS pages jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS student_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS step_scores jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS step_scores_overridden boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS error_tag text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'question_results_error_tag_check'
      AND conrelid = 'question_results'::regclass
  ) THEN
    ALTER TABLE question_results
      ADD CONSTRAINT question_results_error_tag_check
      CHECK (
        error_tag IS NULL OR error_tag IN ('calculation', 'concept', 'reading', 'case_miss', 'strategy', 'blank', 'other')
      );
  END IF;
END $$;

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS export_detailed_key text;

UPDATE question_results
  SET pages = jsonb_build_array(page)
  WHERE pages = '[]'::jsonb AND page >= 1;
