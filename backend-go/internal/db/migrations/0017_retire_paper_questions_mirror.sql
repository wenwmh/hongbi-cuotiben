-- 0017: Retire physical paper_questions mirror table into a read-only SSOT compatibility view,
-- re-point legacy FKs to paper_items(id) without CASCADE, and drop redundant papers.full_latex column.
-- Mistakes snapshot columns (stem_latex, analysis_latex, figure_svg, figure_image_key, figure_mode)
-- are intentionally preserved for manual mistakes and historical question-deletion protection.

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
    -- 1. Zero-loss backfill: ensure every physical paper_questions row has a canonical questions row.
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
      pq.figure_mode,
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
    ON CONFLICT (id) DO NOTHING;

    UPDATE paper_questions
       SET question_id = id
     WHERE question_id IS NULL
       AND EXISTS (SELECT 1 FROM questions q WHERE q.id = paper_questions.id);

    -- 2. Zero-loss backfill: ensure every physical paper_questions row has a paper_items row
    -- preserving paper_items.id = paper_questions.id wherever (paper_id, no) is free.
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

    -- 3. Backfill question_results.paper_item_id and question_results.question_id.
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

    UPDATE question_results qr
       SET question_id = COALESCE(
             qr.question_id,
             (SELECT pi.question_id FROM paper_items pi WHERE pi.id = qr.paper_item_id),
             (SELECT pq.question_id FROM paper_questions pq WHERE pq.id = qr.paper_question_id),
             (SELECT q.id FROM questions q WHERE q.id = qr.paper_question_id)
           )
     WHERE qr.question_id IS NULL
       AND (qr.paper_item_id IS NOT NULL OR qr.paper_question_id IS NOT NULL);

    -- Re-align any question_results.paper_question_id that pointed to a deduplicated mirror row.
    UPDATE question_results qr
       SET paper_question_id = qr.paper_item_id
     WHERE qr.paper_question_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM paper_items pi WHERE pi.id = qr.paper_question_id);

    -- 4. Backfill mistakes.question_id and re-align mistakes.paper_question_id to paper_items(id).
    UPDATE mistakes m
       SET question_id = COALESCE(
             m.question_id,
             (SELECT pi.question_id FROM paper_items pi WHERE pi.id = m.paper_question_id),
             (SELECT pq.question_id FROM paper_questions pq WHERE pq.id = m.paper_question_id),
             (SELECT q.id FROM questions q WHERE q.id = m.paper_question_id)
           )
     WHERE m.question_id IS NULL
       AND m.paper_question_id IS NOT NULL;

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

    -- 5. Safely detach and re-point FKs to paper_items(id) ON DELETE SET NULL (never DROP ... CASCADE).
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

    ALTER TABLE question_results
      ADD CONSTRAINT question_results_paper_question_id_fkey
      FOREIGN KEY (paper_question_id) REFERENCES paper_items(id) ON DELETE SET NULL;

    ALTER TABLE mistakes
      ADD CONSTRAINT mistakes_paper_question_id_fkey
      FOREIGN KEY (paper_question_id) REFERENCES paper_items(id) ON DELETE SET NULL;

    -- 6. Drop duplicate HNSW/GIN/B-tree indexes and retire physical paper_questions table.
    DROP INDEX IF EXISTS paper_questions_embedding_idx;
    DROP INDEX IF EXISTS paper_questions_trgm_idx;
    DROP INDEX IF EXISTS paper_questions_question_idx;
    DROP INDEX IF EXISTS paper_questions_figure_image_key_idx;
    DROP INDEX IF EXISTS paper_questions_structured_options_gin_idx;
    DROP INDEX IF EXISTS paper_questions_parts_gin_idx;

    DROP TABLE paper_questions;
  END IF;
END $$;

-- 7. Read-only compatibility view projecting all legacy paper_questions columns from SSOT tables.
CREATE OR REPLACE VIEW paper_questions AS
SELECT
  pi.id,
  pi.paper_id,
  pi.owner_id,
  pi.question_id,
  pi.order_index,
  pi.no,
  q.kind,
  pi.max_score,
  q.stem_latex,
  q.options_json,
  q.structured_options,
  q.option_layout,
  q.parts,
  q.answer_latex,
  q.analysis_latex,
  q.answer_source,
  q.figure_kind,
  q.diagram_spec,
  q.figure_svg,
  q.figure_tikz,
  q.figure_caption,
  q.figure_image_key,
  q.figure_mode,
  q.knowledge_points,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text,
  q.embedding,
  q.embedding_space,
  pi.created_at,
  GREATEST(pi.updated_at, q.updated_at) AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id;

-- 8. Drop redundant cached full_latex column (rendered dynamically on GET /api/papers/:id).
ALTER TABLE papers DROP COLUMN IF EXISTS full_latex;
