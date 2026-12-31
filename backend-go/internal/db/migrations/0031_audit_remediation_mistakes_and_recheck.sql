-- 0031: Audit remediation for active batch recheck/solve_before_grade defaults,
-- premature unconfirmed mistakes quarantine, legacy comment/AI-draft analysis cleanup,
-- and unified submissions.needs_review_count recomputation.

-- 1. Upgrade active (unpublished or open-assignment) batches from legacy recheck_mode='off' to 'smart'.
UPDATE batches
SET recheck_mode = 'smart'
WHERE recheck_mode = 'off'
  AND (
    published = false
    OR EXISTS (
      SELECT 1 FROM assignments a
      WHERE a.batch_id = batches.id AND a.status = 'open'
    )
  );

-- Enable solve_before_grade on stemless open assignments without paper or reference truth.
UPDATE batches
SET solve_before_grade = true
WHERE solve_before_grade = false
  AND paper_id IS NULL
  AND btrim(reference_text) = ''
  AND CASE WHEN jsonb_typeof(reference_files) = 'array' THEN jsonb_array_length(reference_files) ELSE 0 END = 0
  AND EXISTS (
    SELECT 1 FROM assignments a
    WHERE a.batch_id = batches.id AND a.status = 'open'
  );

-- 2. Quarantine premature mistakes rows whose linked results are not confirmed wrong.
-- 2a. For student multi-attempt mistakes with at least one confirmed wrong attempt remaining,
--     prune unconfirmed result IDs from history_result_ids and point question_result_id to the latest confirmed wrong attempt.
WITH confirmed_attempts AS (
  SELECT
    m.id AS mistake_id,
    array_agg(r.id ORDER BY h.ord) AS alive_ids,
    (array_agg(r.id ORDER BY r.updated_at DESC, h.ord DESC))[1] AS latest_id,
    (array_agg(r.student_answer_latex ORDER BY r.updated_at DESC, h.ord DESC))[1] AS latest_wrong
  FROM mistakes m
  JOIN users u ON u.id = m.owner_id AND u.role = 'student'
  CROSS JOIN LATERAL jsonb_array_elements_text(
    CASE
      WHEN jsonb_typeof(m.history_result_ids) = 'array' AND jsonb_array_length(m.history_result_ids) > 0 THEN m.history_result_ids
      WHEN m.question_result_id IS NOT NULL THEN jsonb_build_array(m.question_result_id)
      ELSE '[]'::jsonb
    END
  ) WITH ORDINALITY AS h(rid, ord)
  JOIN question_results r ON r.id = h.rid
  WHERE r.status = 'ok'
    AND r.score IS NOT NULL
    AND r.verdict IN ('wrong', 'partial', 'blank')
    AND r.review_hold IS NULL
    AND coalesce(r.recheck->>'status', '') <> 'pending'
  GROUP BY m.id
)
UPDATE mistakes m
SET
  question_result_id = ca.latest_id,
  student_wrong_latex = ca.latest_wrong,
  attempt_count = cardinality(ca.alive_ids),
  history_result_ids = to_jsonb(ca.alive_ids)
FROM confirmed_attempts ca
WHERE m.id = ca.mistake_id
  AND (
    m.question_result_id IS DISTINCT FROM ca.latest_id
    OR m.history_result_ids IS DISTINCT FROM to_jsonb(ca.alive_ids)
  );

-- 2b. Delete result-linked mistakes rows (teacher or student) that have ZERO confirmed wrong attempts.
DELETE FROM mistakes m
WHERE (
    m.question_result_id IS NOT NULL
    OR (jsonb_typeof(m.history_result_ids) = 'array' AND jsonb_array_length(m.history_result_ids) > 0)
  )
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(m.history_result_ids) = 'array' AND jsonb_array_length(m.history_result_ids) > 0 THEN m.history_result_ids
        ELSE jsonb_build_array(m.question_result_id)
      END
    ) AS h(rid)
    JOIN question_results r ON r.id = h.rid
    WHERE r.status = 'ok'
      AND r.score IS NOT NULL
      AND r.verdict IN ('wrong', 'partial', 'blank')
      AND r.review_hold IS NULL
      AND coalesce(r.recheck->>'status', '') <> 'pending'
  );

-- 3. Scrub legacy mistakes.analysis_latex polluted by AI grading comments or unverified AI draft questions.
UPDATE mistakes m
SET analysis_latex = ''
WHERE m.analysis_latex <> ''
  AND (
    EXISTS (
      SELECT 1 FROM question_results qr
      WHERE qr.id = m.question_result_id AND m.analysis_latex = qr.comment
    )
    OR EXISTS (
      SELECT 1 FROM questions q
      WHERE q.id = m.question_id
        AND q.pool_status <> 'verified'
        AND q.answer_source = 'ai_generated'
        AND m.analysis_latex = q.analysis_latex
    )
  );

-- 4. Recompute submissions.needs_review_count consistently (including review_hold and grading_anomalies).
UPDATE submissions s
SET needs_review_count = (
  coalesce((
    SELECT count(*)::int
    FROM question_results r
    WHERE r.submission_id = s.id
      AND (
        r.status <> 'ok'
        OR r.score IS NULL
        OR r.verdict NOT IN ('correct', 'wrong', 'partial', 'blank')
        OR r.review_hold IS NOT NULL
        OR r.recheck->>'status' = 'pending'
      )
  ), 0)
  + CASE WHEN jsonb_typeof(s.grading_anomalies) = 'array' THEN jsonb_array_length(s.grading_anomalies) ELSE 0 END
)
WHERE s.status = 'done';
