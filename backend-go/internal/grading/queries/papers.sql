-- name: GetPaperByID :one
SELECT *
FROM papers
WHERE id = $1;

-- name: ListPapersByIDs :many
SELECT *
FROM papers
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: LockPaperByID :one
SELECT *
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: LockPapersByIDs :many
SELECT *
FROM papers
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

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

-- name: DeletePaperByID :exec
DELETE FROM papers
WHERE id = $1;

-- name: ListPaperItemsByPaperID :many
SELECT *
FROM paper_items
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: LockPaperItemsByPaperID :many
SELECT *
FROM paper_items
WHERE paper_id = $1
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: ListPaperItemsByPaperIDs :many
SELECT *
FROM paper_items
WHERE paper_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: GetPaperItemByID :one
SELECT *
FROM paper_items
WHERE id = $1;

-- name: CountPaperItemsByQuestionID :one
SELECT count(*)::int AS total
FROM paper_items
WHERE question_id = $1;

-- name: InsertPaperItem :one
INSERT INTO paper_items (
  id, paper_id, question_id, owner_id, order_index, no,
  max_score, part_scores_override, rubric_override, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11
)
RETURNING *;

-- name: GetPaperQuestionByID :one
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM paper_questions
WHERE id = $1;

-- name: ListPaperQuestionsByPaperID :many
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM paper_questions
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: LockPaperQuestionsByPaperID :many
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM paper_questions
WHERE paper_id = $1
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: ListPaperQuestionsByPaperIDs :many
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM paper_questions
WHERE paper_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: InsertPaperQuestion :one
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
  $26, NULL, $27, $28, $29
)
RETURNING
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at;

-- name: GetQuestionByID :one
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM questions
WHERE id = $1;

-- name: ListQuestionsByIDsAndOwner :many
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM questions
WHERE id = ANY($1::text[]) AND owner_id = $2
ORDER BY id COLLATE "C" ASC;

-- name: LockQuestionsByIDs :many
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM questions
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: InsertQuestion :one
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
  $27, NULL, $28, $29, $30
)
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

-- name: DeleteQuestionByID :exec
DELETE FROM questions
WHERE id = $1;
