-- name: GetQuestionResultByID :one
SELECT *
FROM question_results
WHERE id = $1;

-- name: LockQuestionResultByID :one
SELECT *
FROM question_results
WHERE id = $1
FOR UPDATE;

-- name: ListQuestionResultsBySubmissionID :many
SELECT *
FROM question_results
WHERE submission_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: LockQuestionResultsBySubmissionID :many
SELECT *
FROM question_results
WHERE submission_id = $1
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: ListQuestionResultsBySubmissionIDs :many
SELECT *
FROM question_results
WHERE submission_id = ANY($1::text[])
ORDER BY submission_id COLLATE "C" ASC, order_index ASC, id COLLATE "C" ASC;

-- name: ListQuestionResultsByIDs :many
SELECT *
FROM question_results
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: LockQuestionResultsByIDs :many
SELECT *
FROM question_results
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: HasRegradingResultsBySubmissionID :one
SELECT EXISTS (
  SELECT 1 FROM question_results
  WHERE submission_id = $1 AND status = 'regrading'
)::boolean AS exists;

-- name: CountQuestionResultsBySubmissionID :one
SELECT count(*)::int AS total
FROM question_results
WHERE submission_id = $1;

-- name: CountQuestionResultsByQuestionID :one
SELECT count(*)::int AS total
FROM question_results
WHERE question_id = $1;

-- name: ExistsQuestionResultBySliceKey :one
SELECT EXISTS (
  SELECT 1 FROM question_results
  WHERE answer_slice_key = $1
)::boolean AS exists;

-- name: UpsertQuestionResult :one
INSERT INTO question_results (
  id, submission_id, paper_question_id, question_id, paper_item_id,
  order_index, question_no, page, pages, anchor_y,
  verdict, score, max_score, status,
  student_answer_latex, selected_option, answer_regions, answer_slice_key,
  part_results, comment, wrong_excerpt_latex, student_steps,
  step_scores, step_scores_overridden, error_tag, teacher_overridden,
  ai_meta, regrade_options, recheck, updated_at
) VALUES (
  $1, $2, $3, $4, $5,
  $6, $7, $8, $9, $10,
  $11, $12, $13, $14,
  $15, $16, $17, $18,
  $19, $20, $21, $22,
  $23, $24, $25, $26,
  $27, $28, $29, $30
)
ON CONFLICT (id) DO UPDATE SET
  paper_question_id = EXCLUDED.paper_question_id,
  question_id = EXCLUDED.question_id,
  paper_item_id = EXCLUDED.paper_item_id,
  order_index = EXCLUDED.order_index,
  question_no = EXCLUDED.question_no,
  page = EXCLUDED.page,
  pages = EXCLUDED.pages,
  anchor_y = EXCLUDED.anchor_y,
  verdict = EXCLUDED.verdict,
  score = EXCLUDED.score,
  max_score = EXCLUDED.max_score,
  status = EXCLUDED.status,
  student_answer_latex = EXCLUDED.student_answer_latex,
  selected_option = EXCLUDED.selected_option,
  answer_regions = EXCLUDED.answer_regions,
  answer_slice_key = EXCLUDED.answer_slice_key,
  part_results = EXCLUDED.part_results,
  comment = EXCLUDED.comment,
  wrong_excerpt_latex = EXCLUDED.wrong_excerpt_latex,
  student_steps = EXCLUDED.student_steps,
  step_scores = EXCLUDED.step_scores,
  step_scores_overridden = EXCLUDED.step_scores_overridden,
  error_tag = EXCLUDED.error_tag,
  teacher_overridden = EXCLUDED.teacher_overridden,
  ai_meta = EXCLUDED.ai_meta,
  regrade_options = EXCLUDED.regrade_options,
  recheck = EXCLUDED.recheck,
  updated_at = EXCLUDED.updated_at
RETURNING *;

-- name: DeleteQuestionResultByID :exec
DELETE FROM question_results
WHERE id = $1;

-- name: ListDocumentPagesByOwnerSet :many
SELECT *
FROM document_pages
WHERE owner_type = $1 AND owner_id = $2 AND page_set_id = $3
ORDER BY page_index ASC;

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
ON CONFLICT (owner_type, owner_id, page_set_id, page_index) DO UPDATE SET
  full_image_key = EXCLUDED.full_image_key,
  preview_image_key = EXCLUDED.preview_image_key
RETURNING *;

-- name: ListSpatialRegionsByTargetID :many
SELECT *
FROM spatial_regions
WHERE target_id = $1
ORDER BY id COLLATE "C" ASC;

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
  target_type = EXCLUDED.target_type,
  sub_key = EXCLUDED.sub_key,
  bbox_norm = EXCLUDED.bbox_norm,
  raw_reported_page = EXCLUDED.raw_reported_page,
  crop_image_key = EXCLUDED.crop_image_key,
  crop_mode = EXCLUDED.crop_mode,
  origin = EXCLUDED.origin,
  verification_status = EXCLUDED.verification_status,
  verification_note = EXCLUDED.verification_note,
  updated_at = EXCLUDED.updated_at
RETURNING *;

-- name: DeleteSpatialRegionsByIDs :exec
DELETE FROM spatial_regions
WHERE id = ANY($1::text[]);

-- name: DeleteSpatialRegionsByTargetID :exec
DELETE FROM spatial_regions
WHERE target_id = $1;
