-- name: GetPaperByID :one
SELECT id, owner_id, title, subject, source_files, answer_files, page_count,
       status, progress_text, error, full_latex, prompt_template_id, source_kind,
       created_at, updated_at
FROM papers
WHERE id = $1;

-- name: LockPaperByID :one
SELECT id, owner_id, title, subject, source_files, answer_files, page_count,
       status, progress_text, error, full_latex, prompt_template_id, source_kind,
       created_at, updated_at
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: ClaimPaperForExtraction :one
UPDATE papers
SET status = 'extracting',
    progress_text = $2,
    error = NULL,
    updated_at = $3
WHERE id = $1
  AND status IN ('queued', 'extracting')
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, full_latex, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: UpdatePaperProgressIfStatus :one
UPDATE papers
SET page_count = CASE WHEN $2::integer >= 0 THEN $2::integer ELSE page_count END,
    progress_text = $3,
    updated_at = $4
WHERE id = $1 AND status = $5
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, full_latex, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: FailPaperIfExtracting :one
UPDATE papers
SET status = 'failed',
    progress_text = '',
    error = $2,
    updated_at = $3
WHERE id = $1 AND status IN ('queued', 'extracting')
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, full_latex, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: CompletePaperExtraction :one
UPDATE papers
SET status = 'done',
    page_count = $2,
    progress_text = $3,
    error = NULL,
    full_latex = $4,
    updated_at = $5
WHERE id = $1
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, full_latex, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: InsertPaper :one
INSERT INTO papers (
  id, owner_id, title, subject, source_files, answer_files, page_count,
  status, progress_text, error, full_latex, prompt_template_id, source_kind,
  created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12, $13,
  $14, $15
)
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, full_latex, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: UpdatePaperFullLatex :exec
UPDATE papers
SET full_latex = $2,
    updated_at = $3
WHERE id = $1;

-- name: ListPaperQuestionsByPaperID :many
SELECT id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, normalized_text, embedding_space,
       (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM paper_questions
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: ListPaperItemsByPaperID :many
SELECT id, paper_id, question_id, owner_id, order_index, no, max_score,
       part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: GetQuestionByID :one
SELECT id, owner_id, pool_status, subject, kind, default_max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM questions
WHERE id = $1;

-- name: LockQuestionByID :one
SELECT id, owner_id, pool_status, subject, kind, default_max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM questions
WHERE id = $1
FOR UPDATE;

-- name: LockQuestionsByIDs :many
SELECT id, owner_id, pool_status, subject, kind, default_max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM questions
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: GetPaperQuestionByID :one
SELECT id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, normalized_text, embedding_space,
       (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM paper_questions
WHERE id = $1;

-- name: ListLinkedPaperIDsForQuestion :many
SELECT t.paper_id
FROM (
  SELECT pi.paper_id FROM paper_items pi WHERE pi.question_id = $1
  UNION
  SELECT pq.paper_id FROM paper_questions pq WHERE pq.question_id = $1
) t
ORDER BY t.paper_id COLLATE "C" ASC;

-- name: ListPaperQuestionsByQuestionID :many
SELECT id, paper_id, owner_id, question_id
FROM paper_questions
WHERE question_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: LockPaperQuestionsByIDs :many
SELECT id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, normalized_text, embedding_space,
       (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM paper_questions
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: FindPoolQuestionByFingerprint :one
SELECT id, owner_id, pool_status, subject, kind, default_max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM questions
WHERE owner_id = $1
  AND content_fingerprint = $2
  AND content_fingerprint <> ''
ORDER BY created_at ASC, id COLLATE "C" ASC
LIMIT 1
FOR UPDATE;

-- name: UpsertQuestion :one
INSERT INTO questions (
  id, owner_id, pool_status, subject, kind, default_max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
  figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
  normalized_text, embedding_space, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11,
  $12, $13, $14, $15, $16,
  $17, $18, $19, $20, $21,
  $22, $23, $24, $25, $26,
  $27, $28, $29, $30
)
ON CONFLICT (id) DO UPDATE SET
  subject = EXCLUDED.subject,
  kind = EXCLUDED.kind,
  default_max_score = EXCLUDED.default_max_score,
  stem_latex = EXCLUDED.stem_latex,
  options_json = EXCLUDED.options_json,
  structured_options = EXCLUDED.structured_options,
  option_layout = EXCLUDED.option_layout,
  parts = EXCLUDED.parts,
  answer_latex = EXCLUDED.answer_latex,
  analysis_latex = EXCLUDED.analysis_latex,
  answer_source = EXCLUDED.answer_source,
  figure_kind = EXCLUDED.figure_kind,
  diagram_spec = EXCLUDED.diagram_spec,
  figure_svg = EXCLUDED.figure_svg,
  figure_tikz = EXCLUDED.figure_tikz,
  figure_caption = EXCLUDED.figure_caption,
  figure_image_key = EXCLUDED.figure_image_key,
  figure_mode = EXCLUDED.figure_mode,
  knowledge_points = EXCLUDED.knowledge_points,
  rubric = EXCLUDED.rubric,
  content_fingerprint = EXCLUDED.content_fingerprint,
  usage_count = EXCLUDED.usage_count,
  normalized_text = EXCLUDED.normalized_text,
  embedding_space = EXCLUDED.embedding_space,
  updated_at = EXCLUDED.updated_at
RETURNING id, owner_id, pool_status, subject, kind, default_max_score,
          stem_latex, options_json, structured_options, option_layout, parts,
          answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
          figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
          knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
          normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
          created_at, updated_at;

-- name: UpsertPaperItem :exec
INSERT INTO paper_items (
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
)
ON CONFLICT (id) DO UPDATE SET
  question_id = EXCLUDED.question_id,
  order_index = EXCLUDED.order_index,
  no = EXCLUDED.no,
  max_score = EXCLUDED.max_score,
  part_scores_override = EXCLUDED.part_scores_override,
  rubric_override = EXCLUDED.rubric_override,
  updated_at = EXCLUDED.updated_at;

-- name: UpsertPaperQuestion :one
INSERT INTO paper_questions (
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
  figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, normalized_text, embedding_space, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8,
  $9, $10, $11, $12, $13,
  $14, $15, $16, $17, $18,
  $19, $20, $21, $22, $23,
  $24, $25, $26, $27, $28, $29
)
ON CONFLICT (id) DO UPDATE SET
  question_id = EXCLUDED.question_id,
  order_index = EXCLUDED.order_index,
  no = EXCLUDED.no,
  kind = EXCLUDED.kind,
  max_score = EXCLUDED.max_score,
  stem_latex = EXCLUDED.stem_latex,
  options_json = EXCLUDED.options_json,
  structured_options = EXCLUDED.structured_options,
  option_layout = EXCLUDED.option_layout,
  parts = EXCLUDED.parts,
  answer_latex = EXCLUDED.answer_latex,
  analysis_latex = EXCLUDED.analysis_latex,
  answer_source = EXCLUDED.answer_source,
  figure_kind = EXCLUDED.figure_kind,
  diagram_spec = EXCLUDED.diagram_spec,
  figure_svg = EXCLUDED.figure_svg,
  figure_tikz = EXCLUDED.figure_tikz,
  figure_caption = EXCLUDED.figure_caption,
  figure_image_key = EXCLUDED.figure_image_key,
  figure_mode = EXCLUDED.figure_mode,
  knowledge_points = EXCLUDED.knowledge_points,
  rubric = EXCLUDED.rubric,
  normalized_text = EXCLUDED.normalized_text,
  embedding_space = EXCLUDED.embedding_space,
  updated_at = EXCLUDED.updated_at
RETURNING id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
          stem_latex, options_json, structured_options, option_layout, parts,
          answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
          figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
          knowledge_points, rubric, normalized_text, embedding_space,
          (embedding IS NOT NULL) AS has_embedding,
          created_at, updated_at;

-- name: DeletePaperItemByID :exec
DELETE FROM paper_items WHERE id = $1;

-- name: DeletePaperQuestionByID :exec
DELETE FROM paper_questions WHERE id = $1;

-- name: UpdateQuestionUsageCount :exec
UPDATE questions
SET usage_count = $2,
    updated_at = $3
WHERE id = $1;

-- name: UpdateQuestionRedrawFields :one
UPDATE questions
SET figure_svg = $2,
    figure_tikz = $3,
    diagram_spec = $4,
    figure_kind = $5,
    figure_mode = $6,
    updated_at = $7
WHERE id = $1
RETURNING id, owner_id, pool_status, subject, kind, default_max_score,
          stem_latex, options_json, structured_options, option_layout, parts,
          answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
          figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
          knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
          normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
          created_at, updated_at;

-- name: UpdatePaperQuestionRedrawFields :one
UPDATE paper_questions
SET figure_svg = $2,
    figure_tikz = $3,
    diagram_spec = $4,
    figure_kind = $5,
    figure_mode = $6,
    updated_at = $7
WHERE id = $1
RETURNING id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
          stem_latex, options_json, structured_options, option_layout, parts,
          answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
          figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
          knowledge_points, rubric, normalized_text, embedding_space,
          (embedding IS NOT NULL) AS has_embedding,
          created_at, updated_at;

-- name: LockLinkedMistakesByQuestionAndPQs :many
SELECT id, owner_id, question_id, paper_question_id, figure_svg, figure_mode, updated_at
FROM mistakes
WHERE (question_id = $1 AND $1 <> '')
   OR (paper_question_id = ANY($2::text[]))
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: UpdateMistakeRedrawFigure :exec
UPDATE mistakes
SET figure_svg = $2,
    figure_mode = $3,
    updated_at = $4
WHERE id = $1;
