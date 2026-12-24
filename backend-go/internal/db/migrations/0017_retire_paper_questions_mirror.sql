-- 0017: Retire physical paper_questions mirror table into a read-only SSOT compatibility view,
-- re-point legacy FKs to paper_items(id) without CASCADE, and drop redundant papers.full_latex column.
-- Mistakes snapshot columns (stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode)
-- are intentionally preserved for manual mistakes and historical question-deletion protection.

-- Helper function applying paper_items.part_scores_override onto questions.parts[].maxScore
-- while preserving exact part ordering and non-overridden fields.
CREATE OR REPLACE FUNCTION hongbi_apply_part_scores_override(parts jsonb, part_scores_override jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN part_scores_override IS NOT NULL
         AND jsonb_typeof(part_scores_override) = 'object'
         AND parts IS NOT NULL
         AND jsonb_typeof(parts) = 'array'
    THEN COALESCE((
      SELECT jsonb_agg(
        CASE
          WHEN (elem->>'id') IS NOT NULL
               AND part_scores_override ? (elem->>'id')
               AND jsonb_typeof(part_scores_override->(elem->>'id')) = 'number'
          THEN jsonb_set(elem, '{maxScore}', part_scores_override->(elem->>'id'))
          ELSE elem
        END
        ORDER BY ord
      )
      FROM jsonb_array_elements(parts) WITH ORDINALITY AS t(elem, ord)
    ), '[]'::jsonb)
    ELSE parts
  END;
$$;

DO $$
DECLARE
  pq_relkind "char";
  fk_rec record;
BEGIN
  SELECT c.relkind
    INTO pq_relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relname = 'paper_questions'
     AND n.nspname = current_schema();

  IF pq_relkind = 'r' THEN
    -- 0. Bind deduplicated mirror rows (same paper_id + no already backed by a canonical paper_items row,
    --    but with question_id IS NULL) to the canonical paper_items.question_id FIRST so Step 1 never
    --    creates zero-ref ghost rows in questions with usage_count = 1.
    UPDATE paper_questions pq
       SET question_id = pi.question_id
      FROM paper_items pi
     WHERE pq.question_id IS NULL
       AND pi.paper_id = pq.paper_id
       AND pi.no = pq.no;

    -- 1. Zero-loss backfill: ensure every remaining physical paper_questions row has a canonical questions row.
    INSERT INTO questions (
      id, owner_id, pool_status, subject, kind, default_max_score,
      stem_latex, options_json, structured_options, option_layout, parts,
      answer_latex, analysis_latex, answer_source,
      figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
      knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
      normalized_text, embedding, embedding_space, created_at, updated_at
    )
    SELECT
      COALESCE(pq.question_id, pq.id),
      pq.owner_id,
      CASE WHEN p.source_kind = 'draft' THEN 'candidate' ELSE 'verified' END,
      COALESCE(p.subject, ''),
      pq.kind,
      pq.max_score,
      pq.stem_latex,
      pq.options_json,
      pq.structured_options,
      pq.option_layout,
      pq.parts,
      pq.answer_latex,
      pq.analysis_latex,
      pq.answer_source,
      pq.figure_kind,
      pq.diagram_spec,
      pq.figure_svg,
      pq.figure_tikz,
      pq.figure_caption,
      pq.figure_image_key,
      CASE WHEN pq.figure_mode IN ('auto', 'image', 'svg') THEN pq.figure_mode ELSE 'auto' END,
      pq.knowledge_points,
      pq.rubric,
      '',
      NULL,
      1,
      pq.normalized_text,
      pq.embedding,
      pq.embedding_space,
      pq.created_at,
      pq.updated_at
    FROM paper_questions pq
    JOIN papers p ON p.id = pq.paper_id
    WHERE NOT EXISTS (
      SELECT 1 FROM questions q WHERE q.id = COALESCE(pq.question_id, pq.id)
    )
      AND NOT EXISTS (
        SELECT 1 FROM paper_items pi
         WHERE pi.paper_id = pq.paper_id AND pi.no = pq.no AND pi.id <> pq.id
      )
    ON CONFLICT (id) DO NOTHING;

    UPDATE paper_questions
       SET question_id = id
     WHERE question_id IS NULL
       AND EXISTS (SELECT 1 FROM questions q WHERE q.id = paper_questions.id);

    -- 2. Zero-loss backfill: ensure every physical paper_questions row has a paper_items row
    --    preserving paper_items.id = paper_questions.id wherever (paper_id, no) is free.
    INSERT INTO paper_items (
      id, paper_id, question_id, owner_id, order_index, no, max_score,
      part_scores_override, rubric_override, created_at, updated_at
    )
    SELECT
      pq.id,
      pq.paper_id,
      COALESCE(pq.question_id, pq.id),
      pq.owner_id,
      pq.order_index,
      pq.no,
      pq.max_score,
      NULL,
      CASE WHEN pq.rubric IS DISTINCT FROM q.rubric THEN pq.rubric ELSE NULL END,
      pq.created_at,
      pq.updated_at
    FROM paper_questions pq
    JOIN questions q ON q.id = COALESCE(pq.question_id, pq.id)
    WHERE NOT EXISTS (SELECT 1 FROM paper_items pi WHERE pi.id = pq.id)
    ON CONFLICT DO NOTHING;

    -- Keep questions.usage_count at least equal to actual paper_items references.
    UPDATE questions q
       SET usage_count = GREATEST(q.usage_count, cnt.n)
      FROM (
        SELECT question_id, COUNT(*)::integer AS n
          FROM paper_items
         GROUP BY question_id
      ) cnt
     WHERE q.id = cnt.question_id
       AND q.usage_count < cnt.n;

    -- 3. Drop legacy FKs pointing to physical paper_questions BEFORE re-aligning paper_question_id
    --    values onto canonical paper_items.id (prevents 23503 violations on deduplicated mirror rows).
    ALTER TABLE question_results DROP CONSTRAINT IF EXISTS question_results_paper_question_id_fkey;
    ALTER TABLE mistakes DROP CONSTRAINT IF EXISTS mistakes_paper_question_id_fkey;

    FOR fk_rec IN
      SELECT con.conname, con.conrelid::regclass AS tbl
        FROM pg_constraint con
       WHERE con.contype = 'f'
         AND con.confrelid = 'paper_questions'::regclass
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', fk_rec.tbl, fk_rec.conname);
    END LOOP;

    -- 4. Backfill question_results.paper_item_id, realign paper_question_id -> paper_items.id,
    --    and backfill question_results.question_id.
    UPDATE question_results qr
       SET paper_item_id = COALESCE(
             qr.paper_item_id,
             (SELECT pi.id FROM paper_items pi WHERE pi.id = qr.paper_question_id),
             (
               SELECT pi.id
                 FROM paper_questions pq
                 JOIN paper_items pi ON pi.paper_id = pq.paper_id AND pi.no = pq.no
                WHERE pq.id = qr.paper_question_id
                LIMIT 1
             )
           )
     WHERE qr.paper_question_id IS NOT NULL
       AND qr.paper_item_id IS NULL;

    -- Re-align any question_results.paper_question_id that pointed to a deduplicated mirror row.
    UPDATE question_results qr
       SET paper_question_id = qr.paper_item_id
     WHERE qr.paper_question_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM paper_items pi WHERE pi.id = qr.paper_question_id);

    UPDATE question_results qr
       SET question_id = COALESCE(
             qr.question_id,
             (SELECT pi.question_id FROM paper_items pi WHERE pi.id = qr.paper_item_id),
             (SELECT pi.question_id FROM paper_items pi WHERE pi.id = qr.paper_question_id),
             (SELECT pq.question_id FROM paper_questions pq WHERE pq.id = qr.paper_question_id),
             (SELECT q.id FROM questions q WHERE q.id = qr.paper_question_id)
           )
     WHERE qr.question_id IS NULL
       AND (qr.paper_item_id IS NOT NULL OR qr.paper_question_id IS NOT NULL);

    -- 5. Re-align mistakes.paper_question_id to canonical paper_items(id) FIRST,
    --    then backfill mistakes.question_id from the canonical paper_items / question_results row.
    UPDATE mistakes m
       SET paper_question_id = (
             SELECT pi.id
               FROM paper_questions pq
               JOIN paper_items pi ON pi.paper_id = pq.paper_id AND pi.no = pq.no
              WHERE pq.id = m.paper_question_id
              LIMIT 1
           )
     WHERE m.paper_question_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM paper_items pi WHERE pi.id = m.paper_question_id);

    UPDATE mistakes m
       SET question_id = COALESCE(
             m.question_id,
             (SELECT pi.question_id FROM paper_items pi WHERE pi.id = m.paper_question_id),
             (SELECT qr.question_id FROM question_results qr WHERE qr.id = m.question_result_id),
             (SELECT q.id FROM questions q WHERE q.id = m.paper_question_id)
           )
     WHERE m.question_id IS NULL
       AND (m.paper_question_id IS NOT NULL OR m.question_result_id IS NOT NULL);

    -- 6. Re-attach FKs referencing paper_items(id) ON DELETE SET NULL (never DROP ... CASCADE).
    ALTER TABLE question_results
      ADD CONSTRAINT question_results_paper_question_id_fkey
      FOREIGN KEY (paper_question_id) REFERENCES paper_items(id) ON DELETE SET NULL;

    ALTER TABLE mistakes
      ADD CONSTRAINT mistakes_paper_question_id_fkey
      FOREIGN KEY (paper_question_id) REFERENCES paper_items(id) ON DELETE SET NULL;

    -- 7. Drop duplicate HNSW/GIN/B-tree indexes and retire physical paper_questions table.
    DROP INDEX IF EXISTS paper_questions_embedding_idx;
    DROP INDEX IF EXISTS paper_questions_trgm_idx;
    DROP INDEX IF EXISTS paper_questions_question_idx;
    DROP INDEX IF EXISTS paper_questions_figure_image_key_idx;
    DROP INDEX IF EXISTS paper_questions_structured_options_gin_idx;
    DROP INDEX IF EXISTS paper_questions_parts_gin_idx;

    DROP TABLE paper_questions;
  END IF;
END $$;

-- 8. Read-only compatibility view projecting all 30 legacy paper_questions columns in exact
--    historical column order, with rubric_override and part_scores_override applied from SSOT.
CREATE OR REPLACE VIEW paper_questions AS
SELECT
  pi.id,
  pi.paper_id,
  pi.owner_id,
  pi.order_index,
  pi.no,
  q.kind,
  pi.max_score,
  q.stem_latex,
  q.options_json,
  q.answer_latex,
  q.analysis_latex,
  q.figure_svg,
  q.figure_tikz,
  q.figure_caption,
  q.knowledge_points,
  q.normalized_text,
  q.embedding,
  pi.created_at,
  GREATEST(pi.updated_at, q.updated_at) AS updated_at,
  q.embedding_space,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.figure_image_key,
  q.figure_mode,
  pi.question_id,
  q.structured_options,
  q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override) AS parts,
  q.answer_source,
  q.figure_kind,
  q.diagram_spec
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id;

-- 9. Drop redundant cached full_latex column (rendered dynamically on GET /api/papers/:id).
ALTER TABLE papers DROP COLUMN IF EXISTS full_latex;
