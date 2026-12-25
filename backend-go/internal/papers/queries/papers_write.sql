-- name: InsertPaper :one
INSERT INTO papers (
  id, owner_id, title, subject, source_files, answer_files,
  page_count, status, progress_text, error, full_latex,
  prompt_template_id, source_kind, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11,
  $12, $13, $14, $15
)
RETURNING *;

-- name: UpdatePaperMeta :one
UPDATE papers
SET
  title = $2,
  subject = $3,
  source_kind = $4,
  prompt_template_id = $5,
  full_latex = $6,
  updated_at = $7
WHERE id = $1
RETURNING *;

-- name: UpdatePaperFullLatex :exec
UPDATE papers
SET full_latex = $2, updated_at = $3
WHERE id = $1;

-- name: UpdatePaperForRun :one
UPDATE papers
SET status = 'queued', error = NULL, progress_text = '', updated_at = $2
WHERE id = $1
RETURNING *;

-- name: DeletePaperByID :exec
DELETE FROM papers WHERE id = $1;

-- name: DeleteDocumentPagesByOwner :exec
DELETE FROM document_pages
WHERE owner_type = $1 AND owner_id = $2;

-- name: DeleteSpatialRegionsByIDs :exec
DELETE FROM spatial_regions
WHERE id = ANY($1::text[]);

-- name: UpsertQuestion :one
INSERT INTO questions (
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count,
  normalized_text, embedding, embedding_space, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11,
  $12, $13, $14,
  $15, $16, $17, $18, $19,
  $20, $21, $22, $23,
  $24, $25, $26,
  $27, NULLIF($28::text, '')::vector, $29, $30, $31
)
ON CONFLICT (id) DO UPDATE SET
  pool_status = EXCLUDED.pool_status,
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
  variant_of_id = EXCLUDED.variant_of_id,
  usage_count = EXCLUDED.usage_count,
  normalized_text = EXCLUDED.normalized_text,
  embedding = CASE
    WHEN $32::boolean THEN questions.embedding
    ELSE NULLIF($28::text, '')::vector
  END,
  embedding_space = CASE
    WHEN $32::boolean THEN questions.embedding_space
    ELSE EXCLUDED.embedding_space
  END,
  updated_at = EXCLUDED.updated_at
RETURNING
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at;

-- name: UpdateQuestionUsageCount :exec
UPDATE questions
SET usage_count = $2, updated_at = $3
WHERE id = $1;

-- name: VerifyCandidateQuestions :one
WITH updated AS (
  UPDATE questions
  SET pool_status = 'verified', updated_at = $3
  WHERE id = ANY($1::text[])
    AND owner_id = $2
    AND pool_status = 'candidate'
  RETURNING id
)
SELECT count(*)::int AS verified_count FROM updated;

-- name: UpsertPaperItem :one
INSERT INTO paper_items (
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11
)
ON CONFLICT (id) DO UPDATE SET
  question_id = EXCLUDED.question_id,
  order_index = EXCLUDED.order_index,
  no = EXCLUDED.no,
  max_score = EXCLUDED.max_score,
  part_scores_override = EXCLUDED.part_scores_override,
  rubric_override = EXCLUDED.rubric_override,
  updated_at = EXCLUDED.updated_at
RETURNING *;

-- name: UpdatePaperItemOrder :exec
UPDATE paper_items
SET order_index = $2, updated_at = $3
WHERE id = $1;

-- name: DeletePaperItemByID :exec
DELETE FROM paper_items WHERE id = $1;

-- name: UpsertPaperQuestion :one
INSERT INTO paper_questions (
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, embedding, embedding_space, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8,
  $9, $10, $11, $12, $13,
  $14, $15, $16,
  $17, $18, $19, $20, $21,
  $22, $23, $24, $25,
  $26, NULLIF($27::text, '')::vector, $28, $29, $30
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
  embedding = CASE
    WHEN $31::boolean THEN paper_questions.embedding
    ELSE NULLIF($27::text, '')::vector
  END,
  embedding_space = CASE
    WHEN $31::boolean THEN paper_questions.embedding_space
    ELSE EXCLUDED.embedding_space
  END,
  updated_at = EXCLUDED.updated_at
RETURNING
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at;

-- name: UpdatePaperQuestionOrder :exec
UPDATE paper_questions
SET order_index = $2, updated_at = $3
WHERE id = $1;

-- name: DeletePaperQuestionByID :exec
DELETE FROM paper_questions WHERE id = $1;

-- name: UpdateLinkedMistakeContent :exec
UPDATE mistakes
SET
  question_id = $2,
  stem_latex = $3,
  analysis_latex = $4,
  figure_svg = $5,
  figure_image_key = $6,
  figure_mode = $7,
  normalized_text = $8,
  embedding = CASE
    WHEN $9::boolean THEN mistakes.embedding
    ELSE NULLIF($10::text, '')::vector
  END,
  embedding_space = CASE
    WHEN $9::boolean THEN mistakes.embedding_space
    ELSE $11
  END,
  updated_at = $12
WHERE id = $1;
