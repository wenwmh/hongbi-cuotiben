-- name: LockPaperByID :one
SELECT
  id, owner_id, title, status, page_count, source_kind, updated_at
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: LockQuestionByID :one
SELECT
  id, owner_id, pool_status, kind, stem_latex, options_json, structured_options, option_layout, parts,
  analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption, figure_image_key,
  figure_mode, content_fingerprint, updated_at
FROM questions
WHERE id = $1
FOR UPDATE;

-- name: LockPaperQuestionsByIDs :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.answer_latex, q.analysis_latex, q.answer_source,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, q.knowledge_points,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = ANY($1::text[])
ORDER BY pi.id COLLATE "C" ASC
FOR UPDATE OF pi;

-- name: LockLinkedMistakes :many
SELECT
  m.id,
  m.question_id,
  m.paper_question_id,
  m.question_result_id,
  m.figure_image_key,
  m.figure_svg,
  m.updated_at,
  qr.question_id AS result_question_id
FROM mistakes m
LEFT JOIN question_results qr ON qr.id = m.question_result_id
WHERE ($1::text <> '' AND m.question_id = $1)
   OR (cardinality($2::text[]) > 0 AND m.paper_question_id = ANY($2::text[]))
ORDER BY m.id COLLATE "C" ASC
FOR UPDATE OF m;

-- name: UpdateQuestionFigureFields :exec
UPDATE questions
SET
  figure_kind = $2,
  diagram_spec = $3,
  figure_svg = $4,
  figure_tikz = $5,
  figure_caption = $6,
  figure_image_key = $7,
  figure_mode = $8,
  structured_options = $9,
  options_json = $10,
  option_layout = $11,
  parts = $12,
  content_fingerprint = $13,
  updated_at = $14,
  pool_status = $15
WHERE id = $1;

-- name: TouchPaperItemUpdatedAt :exec
UPDATE paper_items
SET updated_at = $2
WHERE id = $1;

-- name: GetPaperQuestionViewRow :one
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  q.pool_status,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.answer_latex, q.analysis_latex, q.answer_source,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, q.knowledge_points,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text, q.embedding_space,
  (q.embedding IS NOT NULL OR q.embedding_space <> '') AS has_embedding,
  pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = $1;

-- name: TouchPaperUpdatedAt :exec
UPDATE papers
SET updated_at = $2
WHERE id = $1;

-- name: UpdateMistakeFigureFields :exec
UPDATE mistakes
SET
  question_id = COALESCE(NULLIF($2::text, ''), question_id),
  figure_image_key = $3,
  figure_svg = $4,
  figure_mode = $5,
  updated_at = $6
WHERE id = $1;

-- name: TouchMistakeUpdatedAt :exec
UPDATE mistakes
SET
  question_id = COALESCE(NULLIF($2::text, ''), question_id),
  updated_at = $3
WHERE id = $1;

-- name: UpsertDocumentPage :one
INSERT INTO document_pages (
  id, owner_type, owner_id, page_set_id, page_index,
  source_file_index, source_page_no, printed_page_label,
  width_px, height_px, rotation_deg, pdf_matrix,
  full_image_key, preview_image_key, created_at
) VALUES (
  $1, $2, $3, $4, $5,
  $6, $7, $8,
  $9, $10, $11, $12,
  $13, $14, $15
)
ON CONFLICT (owner_type, owner_id, page_set_id, page_index)
DO UPDATE SET
  width_px = GREATEST(document_pages.width_px, EXCLUDED.width_px),
  height_px = GREATEST(document_pages.height_px, EXCLUDED.height_px),
  full_image_key = EXCLUDED.full_image_key,
  preview_image_key = EXCLUDED.preview_image_key
RETURNING *;

-- name: UpsertSpatialRegion :one
INSERT INTO spatial_regions (
  id, document_page_id, target_type, target_id, sub_key,
  bbox_norm, raw_reported_page, crop_image_key, crop_mode,
  origin, verification_status, verification_note,
  diagram_ir_version, redraw_quality_score, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5,
  $6, $7, $8, $9,
  $10, $11, $12,
  $13, $14, $15, $16
)
ON CONFLICT (id) DO UPDATE SET
  document_page_id = EXCLUDED.document_page_id,
  bbox_norm = EXCLUDED.bbox_norm,
  raw_reported_page = EXCLUDED.raw_reported_page,
  crop_image_key = EXCLUDED.crop_image_key,
  crop_mode = EXCLUDED.crop_mode,
  origin = EXCLUDED.origin,
  verification_status = EXCLUDED.verification_status,
  verification_note = EXCLUDED.verification_note,
  diagram_ir_version = EXCLUDED.diagram_ir_version,
  redraw_quality_score = EXCLUDED.redraw_quality_score,
  updated_at = EXCLUDED.updated_at
RETURNING *;

-- name: UpdateSpatialRegionVerification :exec
UPDATE spatial_regions
SET verification_status = $2, verification_note = $3, updated_at = $4
WHERE id = $1;

-- name: DeleteSpatialRegionsOnPaper :exec
DELETE FROM spatial_regions sr
USING document_pages dp
WHERE sr.document_page_id = dp.id
  AND dp.owner_type = 'paper'
  AND dp.owner_id = $1
  AND sr.target_id = ANY($2::text[])
  AND sr.target_type = $3
  AND ($4::boolean = false OR sr.sub_key = $5);
