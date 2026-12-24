-- name: LockQuestionFingerprint :exec
SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0));

-- name: InsertQuestion :one
INSERT INTO questions (
  id, owner_id, pool_status, subject, kind, default_max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count,
  normalized_text, embedding, embedding_space, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11,
  $12, $13, $14,
  $15, $16, $17, $18, $19,
  $20, $21, $22, $23,
  $24, $25, $26,
  $27, CASE WHEN $28::text = '' THEN NULL ELSE $28::text::vector END, $29, $30, $31
)
RETURNING
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at;

-- name: LockQuestionByID :one
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at
FROM questions
WHERE id = $1
FOR UPDATE;

-- name: ListLinkedPaperIDsForQuestion :many
SELECT u.pid::text AS paper_id
FROM (
  SELECT pi.paper_id AS pid FROM paper_items pi WHERE pi.question_id = $1
  UNION
  SELECT pq.paper_id AS pid FROM paper_questions pq WHERE pq.question_id = $1
) u
ORDER BY u.pid COLLATE "C" ASC;

-- name: LockPaperByID :one
SELECT id, owner_id, title, status, updated_at
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: LockPaperItemsByQuestionID :many
SELECT
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE question_id = $1
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockPaperQuestionsByQuestionID :many
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL) AS has_embedding, embedding_space,
  created_at, updated_at
FROM paper_questions
WHERE question_id = $1
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: UpdateQuestionPreserveEmbedding :one
UPDATE questions
SET
  pool_status = $2, subject = $3, kind = $4, default_max_score = $5,
  stem_latex = $6, options_json = $7, structured_options = $8, option_layout = $9, parts = $10,
  answer_latex = $11, analysis_latex = $12, answer_source = $13,
  figure_kind = $14, diagram_spec = $15, figure_svg = $16, figure_tikz = $17, figure_caption = $18,
  figure_image_key = $19, figure_mode = $20, knowledge_points = $21, rubric = $22,
  content_fingerprint = $23, normalized_text = $24, updated_at = $25
WHERE id = $1
RETURNING
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at;

-- name: UpdateQuestionWithEmbedding :one
UPDATE questions
SET
  pool_status = $2, subject = $3, kind = $4, default_max_score = $5,
  stem_latex = $6, options_json = $7, structured_options = $8, option_layout = $9, parts = $10,
  answer_latex = $11, analysis_latex = $12, answer_source = $13,
  figure_kind = $14, diagram_spec = $15, figure_svg = $16, figure_tikz = $17, figure_caption = $18,
  figure_image_key = $19, figure_mode = $20, knowledge_points = $21, rubric = $22,
  content_fingerprint = $23, normalized_text = $24,
  embedding = CASE WHEN $25::text = '' THEN NULL ELSE $25::text::vector END,
  embedding_space = $26, updated_at = $27
WHERE id = $1
RETURNING
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at;

-- name: UpdateQuestionVerify :one
UPDATE questions
SET pool_status = 'verified', updated_at = $2
WHERE id = $1
RETURNING
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at;

-- name: UpdateQuestionUsageCount :exec
UPDATE questions
SET usage_count = $2, updated_at = $3
WHERE id = $1;

-- name: UpdatePaperItemScores :exec
UPDATE paper_items
SET max_score = $2, part_scores_override = $3, updated_at = $4
WHERE id = $1;

-- name: RebindPaperItem :exec
UPDATE paper_items
SET question_id = $2, max_score = $3, part_scores_override = NULL, rubric_override = NULL, updated_at = $4
WHERE id = $1;

-- name: UpdatePaperQuestionSyncPreserveEmbed :exec
UPDATE paper_questions
SET
  kind = $2, max_score = $3, stem_latex = $4, options_json = $5,
  structured_options = $6, option_layout = $7, parts = $8,
  answer_latex = $9, analysis_latex = $10, answer_source = $11,
  figure_kind = $12, diagram_spec = $13, figure_svg = $14, figure_tikz = $15,
  figure_caption = $16, figure_image_key = $17, figure_mode = $18,
  knowledge_points = $19, rubric = $20, normalized_text = $21, updated_at = $22
WHERE id = $1;

-- name: UpdatePaperQuestionSyncWithEmbed :exec
UPDATE paper_questions
SET
  question_id = $2, kind = $3, max_score = $4, stem_latex = $5, options_json = $6,
  structured_options = $7, option_layout = $8, parts = $9,
  answer_latex = $10, analysis_latex = $11, answer_source = $12,
  figure_kind = $13, diagram_spec = $14, figure_svg = $15, figure_tikz = $16,
  figure_caption = $17, figure_image_key = $18, figure_mode = $19,
  knowledge_points = $20, rubric = $21, normalized_text = $22,
  embedding = CASE WHEN $23::text = '' THEN NULL ELSE $23::text::vector END,
  embedding_space = $24, updated_at = $25
WHERE id = $1;

-- name: UpdatePaperFullLatex :exec
UPDATE papers
SET full_latex = $2, updated_at = $3
WHERE id = $1;

-- name: LockLinkedMistakesForSync :many
SELECT
  m.id, m.owner_id, m.question_id, m.paper_question_id, m.question_result_id,
  m.figure_image_key, m.normalized_text, m.updated_at,
  qr.question_id AS result_question_id,
  b.published AS batch_published,
  b.show_answers AS batch_show_answers
FROM mistakes m
LEFT JOIN question_results qr ON qr.id = m.question_result_id
LEFT JOIN submissions s ON s.id = qr.submission_id
LEFT JOIN batches b ON b.id = s.batch_id
WHERE ($1::text <> '' AND m.question_id = $1)
   OR (cardinality($2::text[]) > 0 AND m.paper_question_id = ANY($2::text[]))
ORDER BY m.id COLLATE "C" ASC
FOR UPDATE OF m;

-- name: UpdateMistakeSyncPreserveEmbed :exec
UPDATE mistakes
SET
  question_id = $2, stem_latex = $3, analysis_latex = $4,
  figure_svg = $5, figure_image_key = $6, figure_mode = $7,
  normalized_text = $8, updated_at = $9
WHERE id = $1;

-- name: UpdateMistakeSyncWithEmbed :exec
UPDATE mistakes
SET
  question_id = $2, stem_latex = $3, analysis_latex = $4,
  figure_svg = $5, figure_image_key = $6, figure_mode = $7,
  normalized_text = $8,
  embedding = CASE WHEN $9::text = '' THEN NULL ELSE $9::text::vector END,
  embedding_space = $10, updated_at = $11
WHERE id = $1;

-- name: ListSpatialRegionsByTargetIDs :many
SELECT sr.id, sr.target_type, sr.target_id, sr.sub_key, sr.crop_image_key, sr.document_page_id
FROM spatial_regions sr
WHERE sr.target_id = ANY($1::text[])
ORDER BY sr.id COLLATE "C" ASC;

-- name: ListSpatialRegionsByTargetIDsAndPaper :many
SELECT sr.id, sr.target_type, sr.target_id, sr.sub_key, sr.crop_image_key, sr.document_page_id
FROM spatial_regions sr
JOIN document_pages dp ON dp.id = sr.document_page_id
WHERE sr.target_id = ANY($1::text[])
  AND dp.owner_type = 'paper'
  AND dp.owner_id = $2
ORDER BY sr.id COLLATE "C" ASC;

-- name: DeleteSpatialRegionsByIDs :exec
DELETE FROM spatial_regions
WHERE id = ANY($1::text[]);

-- name: DeleteSpatialRegionsByTargetIDs :exec
DELETE FROM spatial_regions
WHERE target_id = ANY($1::text[]);

-- name: ListVariantChildIDsByParent :many
SELECT id
FROM questions
WHERE variant_of_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: LockQuestionsByIDs :many
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at
FROM questions
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: ClearVariantOfIDByParent :exec
UPDATE questions
SET variant_of_id = NULL
WHERE variant_of_id = $1;

-- name: LockQuestionOwnerKeyShare :one
SELECT id, owner_id
FROM questions
WHERE id = $1
FOR KEY SHARE;

-- name: GetQuestionEmbeddingLiteral :one
SELECT COALESCE(embedding::text, '')::text AS embedding_literal, embedding_space
FROM questions
WHERE id = $1;
