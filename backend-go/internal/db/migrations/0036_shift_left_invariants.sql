-- 0036: Shift-left question trust columns, automatic downgrade trigger, verified CHECK invariant,
-- and unverified mistake analysis write-side scrub trigger.

ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS has_answer_conflict boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS math_witness_status text NOT NULL DEFAULT 'not_applicable'
    CHECK (math_witness_status IN ('not_applicable', 'verified', 'unverified', 'falsified')),
  ADD COLUMN IF NOT EXISTS is_placeholder_stem boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS merge_diagnostics jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE submissions
  ADD COLUMN IF NOT EXISTS detected_student_name text;

CREATE OR REPLACE FUNCTION hongbi_is_placeholder_stem(raw_stem text, display_no text DEFAULT '')
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    btrim(coalesce(raw_stem, '')) = ''
    OR (
      btrim(coalesce(display_no, '')) <> ''
      AND (
        btrim(coalesce(raw_stem, '')) = btrim(display_no)
        OR btrim(coalesce(raw_stem, '')) = '第 ' || btrim(display_no) || ' 题'
        OR btrim(coalesce(raw_stem, '')) = '第' || btrim(display_no) || '题'
      )
    )
    OR btrim(coalesce(raw_stem, '')) IN ('（Word 试卷内容）', '(Word 试卷内容)')
    OR coalesce(raw_stem, '') LIKE '%（Word 试卷内容）%'
    OR coalesce(raw_stem, '') LIKE '%(Word 试卷内容)%'
    OR coalesce(raw_stem, '') LIKE '%自由直批占位%'
    OR coalesce(raw_stem, '') LIKE '%纯答题卡占位%'
    OR coalesce(raw_stem, '') LIKE '%可在试卷校对台补全原题干%'
    OR coalesce(raw_stem, '') LIKE '%待补充原题干%'
    OR coalesce(raw_stem, '') LIKE '%题干待补全%'
    OR coalesce(raw_stem, '') LIKE '%待补全%'
    OR btrim(coalesce(raw_stem, '')) ~ '^第\s*[^\s]{1,32}\s*题$';
$$;

CREATE OR REPLACE FUNCTION hongbi_question_has_placeholder_stem(raw_stem text, raw_parts jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    hongbi_is_placeholder_stem(raw_stem, '')
    OR (
      jsonb_typeof(raw_parts) = 'array'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(raw_parts) AS p
        WHERE (p ? 'stemLatex')
          AND hongbi_is_placeholder_stem(p->>'stemLatex', coalesce(p->>'partNo', p->>'label', ''))
      )
    );
$$;

CREATE OR REPLACE FUNCTION hongbi_question_has_conflict_marker(raw_analysis text, raw_parts jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    coalesce(raw_analysis, '') LIKE '%冲突待核%'
    OR coalesce(raw_parts::text, '') LIKE '%冲突待核%';
$$;

CREATE OR REPLACE FUNCTION hongbi_question_has_unverified_witness_marker(raw_analysis text, raw_parts jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    coalesce(raw_analysis, '') LIKE '%未经数值沙箱验证%'
    OR coalesce(raw_analysis, '') LIKE '%未经沙箱验证%'
    OR coalesce(raw_parts::text, '') LIKE '%未经数值沙箱验证%'
    OR coalesce(raw_parts::text, '') LIKE '%未经沙箱验证%';
$$;

CREATE OR REPLACE FUNCTION hongbi_question_has_any_analysis(raw_analysis text, raw_parts jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    btrim(coalesce(raw_analysis, '')) <> ''
    OR (
      jsonb_typeof(raw_parts) = 'array'
      AND EXISTS (
        SELECT 1
        FROM jsonb_array_elements(raw_parts) AS p
        WHERE btrim(coalesce(p->>'analysisLatex', '')) <> ''
      )
    );
$$;

CREATE OR REPLACE FUNCTION hongbi_enforce_question_trust()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.answer_source = 'ai_unverified' THEN
    NEW.answer_source := 'ai_generated';
  END IF;

  NEW.is_placeholder_stem := hongbi_question_has_placeholder_stem(NEW.stem_latex, NEW.parts);

  IF hongbi_question_has_conflict_marker(NEW.analysis_latex, NEW.parts) THEN
    NEW.has_answer_conflict := true;
  ELSIF TG_OP = 'UPDATE'
    AND OLD.has_answer_conflict
    AND NEW.has_answer_conflict
    AND hongbi_question_has_conflict_marker(OLD.analysis_latex, OLD.parts) THEN
    NEW.has_answer_conflict := false;
  ELSE
    NEW.has_answer_conflict := coalesce(NEW.has_answer_conflict, false);
  END IF;

  NEW.math_witness_status := coalesce(nullif(btrim(NEW.math_witness_status), ''), 'not_applicable');
  IF hongbi_question_has_unverified_witness_marker(NEW.analysis_latex, NEW.parts) THEN
    IF NEW.math_witness_status NOT IN ('unverified', 'falsified') THEN
      NEW.math_witness_status := 'unverified';
    END IF;
  ELSIF TG_OP = 'UPDATE'
    AND OLD.math_witness_status = 'unverified'
    AND NEW.math_witness_status = 'unverified'
    AND hongbi_question_has_unverified_witness_marker(OLD.analysis_latex, OLD.parts) THEN
    NEW.math_witness_status := 'not_applicable';
  END IF;

  IF NEW.pool_status = 'verified' THEN
    IF NEW.is_placeholder_stem THEN
      NEW.pool_status := 'incomplete';
    ELSIF NEW.answer_source = 'ai_generated'
       OR NEW.has_answer_conflict
       OR NEW.math_witness_status IN ('unverified', 'falsified') THEN
      NEW.pool_status := 'candidate';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS aa_enforce_question_trust ON questions;
CREATE TRIGGER aa_enforce_question_trust
BEFORE INSERT OR UPDATE ON questions
FOR EACH ROW EXECUTE FUNCTION hongbi_enforce_question_trust();

-- Idempotent backfill and clamping of existing questions rows before adding hard CHECK constraint.
UPDATE questions q
SET
  pool_status = CASE
    WHEN q.pool_status = 'verified' AND hongbi_question_has_placeholder_stem(q.stem_latex, q.parts) THEN 'incomplete'
    WHEN q.pool_status = 'verified' AND (
      q.answer_source IN ('ai_generated', 'ai_unverified')
      OR q.has_answer_conflict
      OR hongbi_question_has_conflict_marker(q.analysis_latex, q.parts)
      OR q.math_witness_status IN ('unverified', 'falsified')
      OR hongbi_question_has_unverified_witness_marker(q.analysis_latex, q.parts)
      OR (
        coalesce(q.answer_source, 'none') IN ('none', '')
        AND hongbi_question_has_any_analysis(q.analysis_latex, q.parts)
      )
    ) THEN 'candidate'
    ELSE q.pool_status
  END,
  answer_source = CASE WHEN q.answer_source = 'ai_unverified' THEN 'ai_generated' ELSE q.answer_source END,
  is_placeholder_stem = hongbi_question_has_placeholder_stem(q.stem_latex, q.parts),
  has_answer_conflict = (q.has_answer_conflict OR hongbi_question_has_conflict_marker(q.analysis_latex, q.parts)),
  math_witness_status = CASE
    WHEN hongbi_question_has_unverified_witness_marker(q.analysis_latex, q.parts)
         AND q.math_witness_status NOT IN ('unverified', 'falsified') THEN 'unverified'
    ELSE q.math_witness_status
  END
WHERE q.answer_source = 'ai_unverified'
   OR q.is_placeholder_stem IS DISTINCT FROM hongbi_question_has_placeholder_stem(q.stem_latex, q.parts)
   OR (NOT q.has_answer_conflict AND hongbi_question_has_conflict_marker(q.analysis_latex, q.parts))
   OR (
     hongbi_question_has_unverified_witness_marker(q.analysis_latex, q.parts)
     AND q.math_witness_status NOT IN ('unverified', 'falsified')
   )
   OR (
     q.pool_status = 'verified'
     AND (
       hongbi_question_has_placeholder_stem(q.stem_latex, q.parts)
       OR q.answer_source IN ('ai_generated', 'ai_unverified')
       OR q.has_answer_conflict
       OR hongbi_question_has_conflict_marker(q.analysis_latex, q.parts)
       OR q.math_witness_status IN ('unverified', 'falsified')
       OR hongbi_question_has_unverified_witness_marker(q.analysis_latex, q.parts)
       OR (
         coalesce(q.answer_source, 'none') IN ('none', '')
         AND hongbi_question_has_any_analysis(q.analysis_latex, q.parts)
       )
     )
   );

ALTER TABLE questions DROP CONSTRAINT IF EXISTS questions_verified_trust_chk;
ALTER TABLE questions ADD CONSTRAINT questions_verified_trust_chk CHECK (
  pool_status <> 'verified'
  OR (
    answer_source IN ('official', 'teacher', 'none')
    AND NOT has_answer_conflict
    AND math_witness_status NOT IN ('unverified', 'falsified')
    AND NOT is_placeholder_stem
  )
);

CREATE OR REPLACE FUNCTION hongbi_is_untrusted_question_for_mistake(qid text)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM questions q
    WHERE q.id = qid
      AND (
        (q.pool_status <> 'verified' AND q.answer_source NOT IN ('official', 'teacher'))
        OR q.answer_source IN ('ai_generated', 'ai_unverified')
        OR q.has_answer_conflict
        OR q.math_witness_status IN ('unverified', 'falsified')
        OR q.is_placeholder_stem
        OR hongbi_question_has_conflict_marker(q.analysis_latex, q.parts)
        OR hongbi_question_has_unverified_witness_marker(q.analysis_latex, q.parts)
      )
  );
$$;

CREATE OR REPLACE FUNCTION hongbi_scrub_unverified_mistake_analysis()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  resolved_qid text;
BEGIN
  IF coalesce(NEW.analysis_latex, '') = '' THEN
    RETURN NEW;
  END IF;

  resolved_qid := COALESCE(
    (SELECT qr.question_id FROM question_results qr WHERE qr.id = NEW.question_result_id),
    NEW.question_id,
    (SELECT pi.question_id FROM paper_items pi WHERE pi.id = NEW.paper_question_id),
    (
      SELECT pi.question_id
      FROM question_results qr
      JOIN paper_items pi ON pi.id = COALESCE(qr.paper_item_id, qr.paper_question_id)
      WHERE qr.id = NEW.question_result_id
    )
  );

  IF resolved_qid IS NOT NULL AND hongbi_is_untrusted_question_for_mistake(resolved_qid) THEN
    NEW.analysis_latex := '';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS aa_scrub_unverified_mistake_analysis ON mistakes;
CREATE TRIGGER aa_scrub_unverified_mistake_analysis
BEFORE INSERT OR UPDATE ON mistakes
FOR EACH ROW EXECUTE FUNCTION hongbi_scrub_unverified_mistake_analysis();

-- Idempotent one-time scrub of existing dirty mistakes rows.
UPDATE mistakes m
SET analysis_latex = ''
WHERE m.analysis_latex <> ''
  AND hongbi_is_untrusted_question_for_mistake(
    COALESCE(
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
  );

-- Demote legacy 0027 auto-generated flat AI taxonomy_nodes linked exclusively to unverified
-- AI/unanswered questions back into candidate knowledge_points (keeping teacher-organized trees intact).
WITH legacy_ai_nodes AS (
  SELECT n.id
  FROM taxonomy_nodes n
  WHERE n.parent_id IS NULL
    AND n.sort_order = 0
    AND NOT EXISTS (SELECT 1 FROM taxonomy_nodes c WHERE c.parent_id = n.id)
    AND NOT EXISTS (
      SELECT 1
      FROM question_taxonomy_links l
      JOIN questions q ON q.id = l.question_id
      WHERE l.node_id = n.id
        AND (q.pool_status = 'verified' OR q.answer_source IN ('official', 'teacher'))
    )
),
affected_questions AS (
  SELECT DISTINCT l.question_id
  FROM question_taxonomy_links l
  JOIN legacy_ai_nodes lan ON lan.id = l.node_id
),
deleted_links AS (
  DELETE FROM question_taxonomy_links l
  USING legacy_ai_nodes lan
  WHERE l.node_id = lan.id
  RETURNING l.node_id
),
deleted_nodes AS (
  DELETE FROM taxonomy_nodes n
  USING legacy_ai_nodes lan
  WHERE n.id = lan.id
  RETURNING n.id
)
UPDATE questions q
SET topic_ids = COALESCE(
  (
    SELECT jsonb_agg(elem ORDER BY ord)
    FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(q.topic_ids) = 'array' THEN q.topic_ids ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS t(elem, ord)
    WHERE NOT EXISTS (SELECT 1 FROM legacy_ai_nodes lan WHERE lan.id = t.elem)
  ),
  '[]'::jsonb
)
WHERE q.id IN (SELECT question_id FROM affected_questions);
