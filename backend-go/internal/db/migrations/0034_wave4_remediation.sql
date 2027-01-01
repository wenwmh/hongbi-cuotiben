-- 0034: Wave-4 remediation:
-- 1. Preserve unadopted AI candidate strings in questions.knowledge_points when
--    updating questions.topic_ids directly (append batch-taxonomy / taxonomy node delete).
-- 2. Idempotently backfill batches.assessment_source for historical exit_ticket / exam
--    batches that defaulted to NULL or 'homework' (STRICTLY without touching assessment_date).
-- 3. Idempotently scrub mistakes.analysis_latex for mistakes linked to unverified questions
--    or questions still carrying unresolved AI warning markers.

CREATE OR REPLACE FUNCTION question_topics() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  official_names jsonb;
  preserved_candidates jsonb;
BEGIN
  IF (TG_OP='INSERT' AND NEW.topic_ids<>'[]' OR TG_OP='UPDATE' AND NEW.topic_ids IS DISTINCT FROM OLD.topic_ids)
    AND (TG_OP='INSERT' AND NEW.knowledge_points='[]' OR TG_OP='UPDATE' AND NEW.knowledge_points IS NOT DISTINCT FROM OLD.knowledge_points) THEN
    SELECT coalesce(jsonb_agg(n.name ORDER BY pos),'[]'::jsonb) INTO official_names
    FROM jsonb_array_elements_text(NEW.topic_ids) WITH ORDINALITY t(id,pos)
    JOIN taxonomy_nodes n ON n.id=t.id AND n.owner_id=NEW.owner_id AND n.subject=NEW.subject;
    IF jsonb_array_length(official_names)<>jsonb_array_length(NEW.topic_ids) THEN
      RAISE EXCEPTION 'invalid question topic';
    END IF;

    IF TG_OP='UPDATE' AND jsonb_typeof(OLD.knowledge_points)='array' THEN
      SELECT coalesce(jsonb_agg(name ORDER BY first_pos),'[]'::jsonb) INTO preserved_candidates
      FROM (
        SELECT kp.name, min(kp.pos) AS first_pos
        FROM jsonb_array_elements_text(OLD.knowledge_points) WITH ORDINALITY kp(name,pos)
        WHERE NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(OLD.topic_ids)='array' THEN OLD.topic_ids ELSE '[]'::jsonb END
          ) ot(id)
          JOIN taxonomy_nodes old_n
            ON old_n.id=ot.id AND old_n.owner_id=OLD.owner_id AND old_n.subject=OLD.subject
          WHERE old_n.name=kp.name
        )
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(official_names) nn(name)
          WHERE nn.name=kp.name
        )
        GROUP BY kp.name
      ) kept;
      NEW.knowledge_points := official_names || preserved_candidates;
    ELSE
      NEW.knowledge_points := official_names;
    END IF;
  END IF;

  IF jsonb_typeof(NEW.knowledge_points)='array' THEN
    SELECT coalesce(jsonb_agg(id ORDER BY first_pos),'[]'::jsonb) INTO NEW.topic_ids
    FROM (
      SELECT n.id, min(pos) AS first_pos
      FROM jsonb_array_elements_text(NEW.knowledge_points) WITH ORDINALITY t(name,pos)
      JOIN taxonomy_nodes n ON n.owner_id=NEW.owner_id AND n.subject=NEW.subject AND n.name=t.name
      WHERE btrim(n.name)<>''
      GROUP BY n.id
    ) matched;
  END IF;
  RETURN NEW;
END $$;

-- Backfill batches.assessment_source from batch title without touching assessment_date.
UPDATE batches
SET assessment_source = 'exit_ticket'
WHERE (assessment_source IS NULL OR assessment_source = 'homework')
  AND title ~ '(出门考|出门测|出口测|随堂测)';

UPDATE batches
SET assessment_source = 'exam'
WHERE (assessment_source IS NULL OR assessment_source = 'homework')
  AND title !~ '(出门考|出门测|出口测|随堂测)'
  AND title ~ '(期中|期末|月考|统考|模拟考|阶段测)';

-- Scrub cached mistakes.analysis_latex linked to unverified questions or questions
-- carrying unresolved conflict / geometry sandbox warning tags.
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
