-- 0033: Wave-3 remediation:
-- 1. Backfill answer_source = 'ai_generated' on unverified questions (pool_status <> 'verified' AND answer_source = 'none')
--    that carry non-empty top-level analysis_latex or composite parts[*].analysisLatex.
-- 2. Scrub mistakes.analysis_latex = '' whenever linked to an unverified question
--    (pool_status <> 'verified' AND answer_source NOT IN ('official', 'teacher')).
-- 3. Idempotently promote eligible official/teacher-reviewed library paper questions
--    from pool_status = 'candidate' to 'verified'.

-- 1. Backfill answer_source = 'ai_generated' for unverified questions with AI analysis in top-level or parts.
UPDATE questions q
SET answer_source = 'ai_generated'
WHERE q.pool_status <> 'verified'
  AND q.answer_source = 'none'
  AND (
    btrim(q.analysis_latex) <> ''
    OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(q.parts) = 'array' THEN q.parts ELSE '[]'::jsonb END
      ) AS elem
      WHERE btrim(coalesce(elem->>'analysisLatex', '')) <> ''
    )
  );

-- 2. Scrub cached mistakes.analysis_latex linked to unverified questions.
UPDATE mistakes m
SET analysis_latex = ''
WHERE m.analysis_latex <> ''
  AND EXISTS (
    SELECT 1
    FROM questions q
    WHERE q.id = COALESCE(
      m.question_id,
      (SELECT qr.question_id FROM question_results qr WHERE qr.id = m.question_result_id),
      (SELECT pi.question_id FROM paper_items pi WHERE pi.id = m.paper_question_id),
      (
        SELECT pi.question_id
        FROM question_results qr
        JOIN paper_items pi ON pi.id = COALESCE(qr.paper_item_id, qr.paper_question_id)
        WHERE qr.id = m.question_result_id
      )
    )
      AND q.pool_status <> 'verified'
      AND q.answer_source NOT IN ('official', 'teacher')
  );

-- 3. Promote eligible official/teacher-reviewed library paper questions from 'candidate' to 'verified'.
UPDATE questions q
SET pool_status = 'verified'
WHERE q.pool_status = 'candidate'
  AND q.answer_source IN ('official', 'teacher')
  AND btrim(q.stem_latex) <> ''
  AND q.stem_latex NOT LIKE '%可在试卷校对台补全原题干%'
  AND q.stem_latex NOT LIKE '%自由直批占位%'
  AND q.stem_latex NOT LIKE '%纯答题卡占位%'
  AND btrim(q.stem_latex) <> '（Word 试卷内容）'
  AND btrim(q.stem_latex) !~ '^第\s*[0-9一二三四五六七八九十]+\s*题$'
  AND q.analysis_latex NOT LIKE '%冲突待核%'
  AND q.analysis_latex NOT LIKE '%未经数值沙箱验证%'
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(q.parts) = 'array' THEN q.parts ELSE '[]'::jsonb END
    ) AS elem
    WHERE coalesce(elem->>'analysisLatex', '') LIKE '%冲突待核%'
       OR coalesce(elem->>'analysisLatex', '') LIKE '%未经数值沙箱验证%'
  )
  AND (
    (
      q.figure_kind = 'none'
      AND coalesce(q.figure_image_key, '') = ''
      AND (btrim(coalesce(q.figure_svg, '')) = '' OR q.reviewed_svg_hash IS NOT NULL)
    )
    OR (
      btrim(coalesce(q.figure_svg, '')) <> ''
      AND q.reviewed_svg_hash IS NOT NULL
    )
  )
  AND EXISTS (
    SELECT 1
    FROM paper_items pi
    JOIN papers p ON p.id = pi.paper_id
    WHERE pi.question_id = q.id
      AND p.source_kind = 'library'
  );
