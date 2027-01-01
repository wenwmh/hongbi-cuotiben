-- 0032: Wave-2 Carbon audit remediation:
-- 1. Archive column for dismissed grading anomalies (audit trail instead of zero-trace NULL wipe).
-- 2. Backfill solve_before_grade=true on stemless open assignments & unpublished stemless batches
--    even when an empty auto-draft paper (source_kind='draft', source_files='[]') is already linked.
-- 3. Downgrade unreviewed AI-generated questions from zero-answer-file extracted papers out of
--    pool_status='verified' back to 'candidate', and scrub unverified AI analysis from mistakes.
-- 4. Invalidate stale cached annotated PDFs on submissions that currently contain unsettled items.

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS dismissed_grading_anomalies jsonb;

-- Replace legacy single-module UNIQUE(paper_id, no) and UNIQUE(submission_id, question_no)
-- so multi-module papers with repeated section numbering (e.g. Module 1 "1." & Module 2 "1.") can persist
-- distinct paper_items and slot-bound question_results while preserving uniqueness for slotted and unslotted rows.
ALTER TABLE paper_items
  DROP CONSTRAINT IF EXISTS paper_items_paper_id_no_key;

CREATE INDEX IF NOT EXISTS paper_items_paper_no_idx
  ON paper_items (paper_id, no);

ALTER TABLE question_results
  DROP CONSTRAINT IF EXISTS question_results_submission_id_question_no_key;

CREATE UNIQUE INDEX IF NOT EXISTS question_results_submission_slot_uidx
  ON question_results (submission_id, COALESCE(paper_item_id, paper_question_id))
  WHERE COALESCE(paper_item_id, paper_question_id) IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS question_results_submission_unslotted_qno_uidx
  ON question_results (submission_id, question_no)
  WHERE paper_item_id IS NULL AND paper_question_id IS NULL;

CREATE INDEX IF NOT EXISTS question_results_submission_qno_idx
  ON question_results (submission_id, question_no);

UPDATE batches
SET solve_before_grade = true
WHERE solve_before_grade = false
  AND btrim(reference_text) = ''
  AND CASE WHEN jsonb_typeof(reference_files) = 'array' THEN jsonb_array_length(reference_files) ELSE 0 END = 0
  AND (
    paper_id IS NULL
    OR EXISTS (
      SELECT 1 FROM papers p
      WHERE p.id = batches.paper_id
        AND p.source_kind = 'draft'
        AND CASE WHEN jsonb_typeof(p.source_files) = 'array' THEN jsonb_array_length(p.source_files) ELSE 0 END = 0
    )
  )
  AND (
    published = false
    OR EXISTS (
      SELECT 1 FROM assignments a
      WHERE a.batch_id = batches.id AND a.status = 'open'
    )
  );

UPDATE questions q
SET pool_status = CASE
      WHEN q.figure_kind <> 'none'
           AND coalesce(q.figure_svg, '') = ''
           AND coalesce(q.figure_image_key, '') = '' THEN 'incomplete'
      ELSE 'candidate'
    END
WHERE q.pool_status = 'verified'
  AND q.answer_source IN ('ai_generated', 'ai_unverified')
  AND (
    NOT EXISTS (
      SELECT 1
      FROM paper_items pi
      JOIN papers p ON p.id = pi.paper_id
      WHERE pi.question_id = q.id
        AND p.source_kind <> 'draft'
        AND CASE WHEN jsonb_typeof(p.answer_files) = 'array' THEN jsonb_array_length(p.answer_files) ELSE 0 END > 0
    )
  );

UPDATE mistakes m
SET analysis_latex = ''
WHERE m.analysis_latex <> ''
  AND EXISTS (
    SELECT 1 FROM questions q
    WHERE q.id = m.question_id
      AND q.pool_status <> 'verified'
      AND q.answer_source IN ('ai_generated', 'ai_unverified')
  );

UPDATE submissions s
SET export_key = NULL,
    export_detailed_key = NULL
WHERE (s.export_key IS NOT NULL OR s.export_detailed_key IS NOT NULL)
  AND (
    s.needs_review_count > 0
    OR s.grading_anomalies IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM question_results r
      WHERE r.submission_id = s.id
        AND (
          r.status <> 'ok'
          OR r.score IS NULL
          OR r.verdict NOT IN ('correct', 'wrong', 'partial', 'blank')
          OR r.review_hold IS NOT NULL
          OR coalesce(r.recheck->>'status', '') = 'pending'
        )
    )
  );
