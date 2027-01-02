-- 0035: Wave-5 remediation:
-- 1. Strip legacy redundant `"defaultRecheckMode": "off"` persisted in student accounts'
--    users.prefs so a later student -> teacher/admin role upgrade does not silently override
--    the platform's `"smart"` blind-recheck default.
-- 2. Defense-in-depth scrub of mistakes.analysis_latex for mistakes linked to unverified
--    questions or questions still carrying unresolved AI conflict / geometry sandbox warnings.

UPDATE users
SET prefs = prefs - 'defaultRecheckMode'
WHERE role = 'student'
  AND jsonb_typeof(prefs) = 'object'
  AND prefs->>'defaultRecheckMode' = 'off';

UPDATE mistakes m
SET analysis_latex = ''
WHERE m.analysis_latex <> ''
  AND EXISTS (
    SELECT 1
    FROM questions q
    WHERE q.id = COALESCE(
      (SELECT qr.question_id FROM question_results qr WHERE qr.id = m.question_result_id),
      m.question_id,
      (SELECT pi.question_id FROM paper_items pi WHERE pi.id = m.paper_question_id),
      (
        SELECT pi.question_id
        FROM question_results qr
        JOIN paper_items pi ON pi.id = COALESCE(qr.paper_item_id, qr.paper_question_id)
        WHERE qr.id = m.question_result_id
      )
    )
      AND (
        (q.pool_status <> 'verified' AND q.answer_source NOT IN ('official', 'teacher'))
        OR q.analysis_latex LIKE '%冲突待核%'
        OR q.analysis_latex LIKE '%未经数值沙箱验证%'
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(q.parts) = 'array' THEN q.parts ELSE '[]'::jsonb END
          ) AS elem
          WHERE coalesce(elem->>'analysisLatex', '') LIKE '%冲突待核%'
             OR coalesce(elem->>'analysisLatex', '') LIKE '%未经数值沙箱验证%'
        )
      )
  );
