-- 0013: Independent question pool (questions), paper assembly slots (paper_items),
-- composite question/choice/answer-region schema extensions, and idempotent lossless backfill.

CREATE TABLE IF NOT EXISTS questions (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  pool_status text NOT NULL DEFAULT 'verified' CHECK (pool_status IN ('verified', 'candidate', 'incomplete')),
  subject text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'written' CHECK (kind IN ('choice', 'boolean', 'fill', 'written')),
  default_max_score double precision NOT NULL DEFAULT 5,
  stem_latex text NOT NULL,
  options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  structured_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  option_layout text NOT NULL DEFAULT 'auto' CHECK (option_layout IN ('auto', 'inline-4', 'grid-2', 'list', 'in_stem_figure')),
  parts jsonb NOT NULL DEFAULT '[]'::jsonb,
  answer_latex text NOT NULL DEFAULT '',
  analysis_latex text NOT NULL DEFAULT '',
  answer_source text NOT NULL DEFAULT 'none' CHECK (answer_source IN ('official', 'ai_generated', 'teacher', 'none')),
  figure_kind text NOT NULL DEFAULT 'none' CHECK (figure_kind IN ('none', 'geometry', 'function_plot', 'chart', 'circuit', 'illustration')),
  diagram_spec jsonb,
  figure_svg text,
  figure_tikz text,
  figure_caption text,
  figure_image_key text,
  figure_mode text NOT NULL DEFAULT 'auto' CHECK (figure_mode IN ('auto', 'image', 'svg')),
  knowledge_points jsonb NOT NULL DEFAULT '[]'::jsonb,
  rubric jsonb NOT NULL DEFAULT '[]'::jsonb,
  content_fingerprint text NOT NULL DEFAULT '',
  variant_of_id text REFERENCES questions ON DELETE SET NULL,
  usage_count integer NOT NULL DEFAULT 0,
  normalized_text text NOT NULL DEFAULT '',
  embedding vector(1536),
  embedding_space text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS questions_embedding_idx
  ON questions USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS questions_trgm_idx
  ON questions USING gin (normalized_text gin_trgm_ops);

CREATE INDEX IF NOT EXISTS questions_owner_fingerprint_idx
  ON questions (owner_id, content_fingerprint);

CREATE INDEX IF NOT EXISTS questions_owner_status_updated_idx
  ON questions (owner_id, pool_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS questions_figure_image_key_idx
  ON questions (figure_image_key)
  WHERE figure_image_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS paper_items (
  id text PRIMARY KEY,
  paper_id text NOT NULL REFERENCES papers ON DELETE CASCADE,
  question_id text NOT NULL REFERENCES questions ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  order_index integer NOT NULL,
  no text NOT NULL,
  max_score double precision NOT NULL,
  part_scores_override jsonb,
  rubric_override jsonb,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (paper_id, no)
);

CREATE INDEX IF NOT EXISTS paper_items_paper_idx
  ON paper_items (paper_id, order_index);

CREATE INDEX IF NOT EXISTS paper_items_question_idx
  ON paper_items (question_id);

-- Extend paper_questions (backward-compatible mirror layer)
ALTER TABLE paper_questions
  ADD COLUMN IF NOT EXISTS question_id text REFERENCES questions ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS structured_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS option_layout text NOT NULL DEFAULT 'auto',
  ADD COLUMN IF NOT EXISTS parts jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS answer_source text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS figure_kind text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS diagram_spec jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'paper_questions_option_layout_check'
      AND conrelid = 'paper_questions'::regclass
  ) THEN
    ALTER TABLE paper_questions
      ADD CONSTRAINT paper_questions_option_layout_check
      CHECK (option_layout IN ('auto', 'inline-4', 'grid-2', 'list', 'in_stem_figure'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'paper_questions_answer_source_check'
      AND conrelid = 'paper_questions'::regclass
  ) THEN
    ALTER TABLE paper_questions
      ADD CONSTRAINT paper_questions_answer_source_check
      CHECK (answer_source IN ('official', 'ai_generated', 'teacher', 'none'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'paper_questions_figure_kind_check'
      AND conrelid = 'paper_questions'::regclass
  ) THEN
    ALTER TABLE paper_questions
      ADD CONSTRAINT paper_questions_figure_kind_check
      CHECK (figure_kind IN ('none', 'geometry', 'function_plot', 'chart', 'circuit', 'illustration'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS paper_questions_question_idx
  ON paper_questions (question_id);

CREATE INDEX IF NOT EXISTS paper_questions_figure_image_key_idx
  ON paper_questions (figure_image_key)
  WHERE figure_image_key IS NOT NULL;

-- Extend question_results (2D answer regions, answer slice, composite part results, pool/item links)
ALTER TABLE question_results
  ADD COLUMN IF NOT EXISTS question_id text REFERENCES questions ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS paper_item_id text REFERENCES paper_items ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS selected_option text,
  ADD COLUMN IF NOT EXISTS answer_regions jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS answer_slice_key text,
  ADD COLUMN IF NOT EXISTS part_results jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS question_results_question_idx
  ON question_results (question_id);

-- Extend mistakes (pool question link, attempt tracking)
ALTER TABLE mistakes
  ADD COLUMN IF NOT EXISTS question_id text REFERENCES questions ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS history_result_ids jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS mistakes_question_idx
  ON mistakes (question_id);

CREATE INDEX IF NOT EXISTS mistakes_figure_image_key_idx
  ON mistakes (figure_image_key)
  WHERE figure_image_key IS NOT NULL;

-- Normalize legacy pre-0003 rows that have an embedding vector but empty embedding_space
UPDATE paper_questions
SET embedding_space = 'legacy'
WHERE embedding IS NOT NULL
  AND embedding_space = '';

UPDATE mistakes
SET embedding_space = 'legacy'
WHERE embedding IS NOT NULL
  AND embedding_space = '';

-- Step 1: Lossless idempotent backfill of legacy paper_questions -> questions + paper_items
INSERT INTO questions (
  id, owner_id, pool_status, subject, kind, default_max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
  normalized_text, embedding, embedding_space, created_at, updated_at
)
SELECT
  pq.id,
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
WHERE pq.question_id IS NULL
ON CONFLICT (id) DO NOTHING;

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
  NULL,
  pq.created_at,
  pq.updated_at
FROM paper_questions pq
WHERE pq.question_id IS NULL
  AND EXISTS (SELECT 1 FROM questions q WHERE q.id = COALESCE(pq.question_id, pq.id))
ON CONFLICT DO NOTHING;

UPDATE paper_questions
SET question_id = id
WHERE question_id IS NULL
  AND EXISTS (SELECT 1 FROM questions q WHERE q.id = paper_questions.id);

-- Step 2: Backfill question_results links and initial 2D answer_regions from anchor_y
UPDATE question_results qr
SET
  question_id = COALESCE(qr.question_id, pq.question_id),
  paper_item_id = COALESCE(
    qr.paper_item_id,
    (SELECT pi.id FROM paper_items pi WHERE pi.id = qr.paper_question_id LIMIT 1)
  )
FROM paper_questions pq
WHERE qr.paper_question_id = pq.id
  AND (qr.question_id IS NULL OR qr.paper_item_id IS NULL);

UPDATE question_results
SET answer_regions = jsonb_build_array(
  jsonb_build_object(
    'page', GREATEST(1, page),
    'bbox', jsonb_build_array(
      40,
      GREATEST(0, ROUND(anchor_y - 80)),
      960,
      LEAST(1000, ROUND(anchor_y + 180))
    ),
    'kind', 'work'
  )
)
WHERE anchor_y IS NOT NULL
  AND answer_regions = '[]'::jsonb;

-- Step 3: Backfill mistakes (paper-linked & teacher/admin orphan free-grading mistakes + history_result_ids)
UPDATE mistakes m
SET question_id = pq.question_id
FROM paper_questions pq
WHERE m.paper_question_id = pq.id
  AND m.question_id IS NULL
  AND pq.question_id IS NOT NULL;

-- Only backfill teacher/admin orphan mistakes into the question pool (never student accounts),
-- deduplicating same-teacher free-grading mistakes by (owner_id, trimmed stem, figure_image_key)
-- and using a fixed 35-char deterministic ID ('qm_' || md5(...)) well under Zod's 128-char limit.
INSERT INTO questions (
  id, owner_id, pool_status, subject, kind, default_max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
  normalized_text, embedding, embedding_space, created_at, updated_at
)
SELECT DISTINCT ON (src.pool_qid)
  src.pool_qid,
  src.owner_id,
  CASE WHEN length(btrim(src.stem_latex)) >= 6 THEN 'candidate' ELSE 'incomplete' END,
  '',
  'written',
  5,
  CASE WHEN length(btrim(src.stem_latex)) >= 1 THEN src.stem_latex ELSE '待关联原题' END,
  '[]'::jsonb,
  '[]'::jsonb,
  'auto',
  '[]'::jsonb,
  '',
  src.analysis_latex,
  'none',
  'none',
  NULL,
  src.figure_svg,
  NULL,
  NULL,
  src.figure_image_key,
  src.figure_mode,
  '[]'::jsonb,
  '[]'::jsonb,
  '',
  NULL,
  0,
  src.normalized_text,
  src.embedding,
  src.embedding_space,
  src.created_at,
  src.updated_at
FROM (
  SELECT
    m.*,
    CASE
      WHEN length(btrim(m.stem_latex)) >= 1 THEN
        'qm_' || md5(m.owner_id || E'\x1f' || btrim(m.stem_latex) || E'\x1f' || COALESCE(m.figure_image_key, ''))
      ELSE
        'qm_' || md5(m.id)
    END AS pool_qid
  FROM mistakes m
  JOIN users u ON u.id = m.owner_id
  WHERE u.role IN ('teacher', 'admin')
    AND m.paper_question_id IS NULL
    AND m.question_id IS NULL
) src
ORDER BY src.pool_qid, src.created_at ASC, src.id ASC
ON CONFLICT (id) DO NOTHING;

UPDATE mistakes m
SET question_id = CASE
  WHEN length(btrim(m.stem_latex)) >= 1 THEN
    'qm_' || md5(m.owner_id || E'\x1f' || btrim(m.stem_latex) || E'\x1f' || COALESCE(m.figure_image_key, ''))
  ELSE
    'qm_' || md5(m.id)
END
FROM users u
WHERE u.id = m.owner_id
  AND u.role IN ('teacher', 'admin')
  AND m.paper_question_id IS NULL
  AND m.question_id IS NULL
  AND EXISTS (
    SELECT 1 FROM questions q
    WHERE q.id = CASE
      WHEN length(btrim(m.stem_latex)) >= 1 THEN
        'qm_' || md5(m.owner_id || E'\x1f' || btrim(m.stem_latex) || E'\x1f' || COALESCE(m.figure_image_key, ''))
      ELSE
        'qm_' || md5(m.id)
    END
  );

-- Deterministically bind question_results.question_id ONLY from the batch owner's (teacher/admin) mistake row
UPDATE question_results qr
SET question_id = m.question_id
FROM mistakes m, submissions s, batches b
WHERE m.question_result_id = qr.id
  AND s.id = qr.submission_id
  AND b.id = s.batch_id
  AND m.owner_id = b.owner_id
  AND qr.question_id IS NULL
  AND m.question_id IS NOT NULL;

-- Safely link student mistakes (and any remaining graded mistakes) to the teacher's pool question via question_results
UPDATE mistakes ms
SET question_id = qr.question_id
FROM question_results qr
WHERE ms.question_result_id = qr.id
  AND ms.question_id IS NULL
  AND qr.question_id IS NOT NULL;

UPDATE questions
SET embedding_space = 'legacy'
WHERE embedding IS NOT NULL
  AND embedding_space = '';

UPDATE mistakes
SET history_result_ids = jsonb_build_array(question_result_id)
WHERE question_result_id IS NOT NULL
  AND history_result_ids = '[]'::jsonb;
