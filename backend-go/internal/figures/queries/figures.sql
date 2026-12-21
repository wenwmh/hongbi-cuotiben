-- name: GetQuestionByID :one
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, content_fingerprint, created_at, updated_at
FROM questions
WHERE id = $1;

-- name: GetPaperByID :one
SELECT
  id, owner_id, title, subject, source_files, answer_files,
  page_count, status, progress_text, error, source_kind, created_at, updated_at
FROM papers
WHERE id = $1;

-- name: GetPaperQuestionByID :one
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  created_at, updated_at
FROM paper_questions
WHERE id = $1;

-- name: ListPaperQuestionsByQuestionID :many
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, created_at, updated_at
FROM paper_questions
WHERE question_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: ListLinkedPaperIDsForQuestion :many
SELECT u.pid::text AS paper_id
FROM (
  SELECT pi.paper_id AS pid FROM paper_items pi WHERE pi.question_id = $1
  UNION
  SELECT pq.paper_id AS pid FROM paper_questions pq WHERE pq.question_id = $1
) u
ORDER BY u.pid COLLATE "C" ASC;

-- name: FindPrimaryPaperQuestionForPoolQuestion :one
SELECT pq.id, pq.paper_id
FROM paper_questions pq
JOIN papers p ON p.id = pq.paper_id
WHERE pq.question_id = $1 AND p.owner_id = $2 AND p.status = 'done'
ORDER BY pq.updated_at DESC, pq.id COLLATE "C" ASC
LIMIT 1;

-- name: FindPaperQuestionByPaperAndQuestion :one
SELECT id, paper_id
FROM paper_questions
WHERE paper_id = $1 AND question_id = $2
ORDER BY order_index ASC, id COLLATE "C" ASC
LIMIT 1;

-- name: CanStudentReadQuestionViaVisibleSub :one
SELECT EXISTS (
  SELECT 1
  FROM submissions s
  JOIN batches b ON b.id = s.batch_id
  JOIN question_results qr ON qr.submission_id = s.id
  LEFT JOIN paper_questions pq ON pq.id = qr.paper_question_id
  LEFT JOIN paper_items pi ON pi.id = qr.paper_item_id
  WHERE s.student_id = $1
    AND b.published = true
    AND (
      NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
      OR EXISTS (
        SELECT 1 FROM assignment_submissions asub
        WHERE asub.submission_id = s.id AND asub.state = 'returned'
      )
    )
    AND (
      qr.question_id = $2
      OR pq.question_id = $2
      OR pi.question_id = $2
    )
) AS allowed;

-- name: CanStudentReadQuestionViaMistake :one
SELECT EXISTS (
  SELECT 1
  FROM mistakes m
  LEFT JOIN paper_questions pq ON pq.id = m.paper_question_id
  WHERE m.owner_id = $1
    AND m.id <> $3
    AND (m.question_id = $2 OR pq.question_id = $2)
    AND (
      (m.question_result_id IS NULL AND jsonb_array_length(COALESCE(m.history_result_ids, '[]'::jsonb)) = 0)
      OR EXISTS (
        SELECT 1
        FROM question_results qr
        JOIN submissions s ON s.id = qr.submission_id
        JOIN batches b ON b.id = s.batch_id
        WHERE (
          qr.id = m.question_result_id
          OR COALESCE(m.history_result_ids, '[]'::jsonb) ? qr.id
        )
        AND b.published = true
        AND (
          NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
          OR EXISTS (
            SELECT 1 FROM assignment_submissions asub
            WHERE asub.submission_id = s.id AND asub.state = 'returned'
          )
        )
      )
      OR NOT EXISTS (
        SELECT 1
        FROM question_results qr
        JOIN submissions s ON s.id = qr.submission_id
        WHERE qr.id = m.question_result_id
           OR COALESCE(m.history_result_ids, '[]'::jsonb) ? qr.id
      )
    )
) AS allowed;

-- name: CanStudentReadPaperQuestionViaSub :one
SELECT EXISTS (
  SELECT 1
  FROM submissions s
  JOIN batches b ON b.id = s.batch_id
  JOIN question_results qr ON qr.submission_id = s.id
  WHERE s.student_id = $1
    AND b.published = true
    AND (
      NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
      OR EXISTS (
        SELECT 1 FROM assignment_submissions asub
        WHERE asub.submission_id = s.id AND asub.state = 'returned'
      )
    )
    AND (qr.paper_question_id = $2 OR qr.paper_item_id = $2)
) AS allowed;

-- name: CanStudentReadPaperQuestionViaMistake :one
SELECT EXISTS (
  SELECT 1
  FROM mistakes m
  WHERE m.owner_id = $1
    AND m.paper_question_id = $2
    AND (
      (m.question_result_id IS NULL AND jsonb_array_length(COALESCE(m.history_result_ids, '[]'::jsonb)) = 0)
      OR EXISTS (
        SELECT 1
        FROM question_results qr
        JOIN submissions s ON s.id = qr.submission_id
        JOIN batches b ON b.id = s.batch_id
        WHERE (
          qr.id = m.question_result_id
          OR COALESCE(m.history_result_ids, '[]'::jsonb) ? qr.id
        )
        AND (qr.paper_question_id = $2 OR qr.paper_item_id = $2)
        AND b.published = true
        AND (
          NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
          OR EXISTS (
            SELECT 1 FROM assignment_submissions asub
            WHERE asub.submission_id = s.id AND asub.state = 'returned'
          )
        )
      )
      OR NOT EXISTS (
        SELECT 1
        FROM question_results qr
        JOIN submissions s ON s.id = qr.submission_id
        WHERE qr.id = m.question_result_id
           OR COALESCE(m.history_result_ids, '[]'::jsonb) ? qr.id
      )
    )
) AS allowed;

-- name: GetMistakeByID :one
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  figure_image_key, history_result_ids
FROM mistakes
WHERE id = $1;

-- name: ListMistakeResultAttempts :many
SELECT
  qr.id AS result_id,
  qr.submission_id,
  qr.question_id AS result_question_id,
  qr.paper_question_id AS result_paper_question_id,
  qr.paper_item_id AS result_paper_item_id,
  s.student_id,
  s.batch_id,
  b.owner_id AS batch_owner_id,
  b.published AS batch_published,
  EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id) AS is_online_batch,
  EXISTS (
    SELECT 1 FROM assignment_submissions asub
    WHERE asub.submission_id = s.id AND asub.state = 'returned'
  ) AS is_returned
FROM question_results qr
JOIN submissions s ON s.id = qr.submission_id
JOIN batches b ON b.id = s.batch_id
WHERE qr.id = ANY($1::text[]);

-- name: LockPaperByID :one
SELECT
  id, owner_id, title, status, page_count, updated_at
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: LockQuestionByID :one
SELECT
  id, owner_id, kind, stem_latex, options_json, structured_options, option_layout, parts,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption, figure_image_key,
  figure_mode, content_fingerprint, updated_at
FROM questions
WHERE id = $1
FOR UPDATE;

-- name: LockPaperQuestionsByIDs :many
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  created_at, updated_at
FROM paper_questions
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockLinkedMistakes :many
SELECT
  m.id,
  m.question_id,
  m.paper_question_id,
  m.question_result_id,
  m.figure_image_key,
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
  updated_at = $13
WHERE id = $1;

-- name: UpdatePaperQuestionFigureFields :one
UPDATE paper_questions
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
  updated_at = $13
WHERE id = $1
RETURNING
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  created_at, updated_at;

-- name: TouchPaperUpdatedAt :exec
UPDATE papers SET updated_at = $2 WHERE id = $1;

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
  updated_at = EXCLUDED.updated_at
RETURNING *;

-- name: DeleteSpatialRegionsOnPaper :exec
DELETE FROM spatial_regions sr
USING document_pages dp
WHERE sr.document_page_id = dp.id
  AND dp.owner_type = 'paper'
  AND dp.owner_id = $1
  AND sr.target_id = ANY($2::text[])
  AND sr.target_type = $3
  AND ($4::boolean = false OR sr.sub_key = $5);

-- name: ListDocumentPagesByPaper :many
SELECT *
FROM document_pages
WHERE owner_type = 'paper' AND owner_id = $1
ORDER BY page_index ASC, id COLLATE "C" ASC;

-- name: ListSpatialRegionsByPaper :many
SELECT
  sr.id, sr.document_page_id, sr.target_type, sr.target_id, sr.sub_key,
  sr.bbox_norm, sr.raw_reported_page, sr.crop_image_key, sr.crop_mode,
  sr.origin, sr.verification_status, sr.verification_note,
  sr.diagram_ir_version, sr.redraw_quality_score, sr.created_at, sr.updated_at,
  dp.page_index, dp.width_px, dp.height_px, dp.full_image_key, dp.preview_image_key
FROM spatial_regions sr
JOIN document_pages dp ON dp.id = sr.document_page_id
WHERE dp.owner_type = 'paper' AND dp.owner_id = $1
ORDER BY dp.page_index ASC, sr.target_id COLLATE "C" ASC, sr.target_type ASC, sr.sub_key ASC;

-- name: ListSpatialRegionsByTargetsOnPaper :many
SELECT
  sr.id, sr.document_page_id, sr.target_type, sr.target_id, sr.sub_key,
  sr.bbox_norm, sr.raw_reported_page, sr.crop_image_key, sr.crop_mode,
  sr.origin, sr.verification_status, sr.verification_note,
  sr.diagram_ir_version, sr.redraw_quality_score, sr.created_at, sr.updated_at,
  dp.page_index, dp.width_px, dp.height_px, dp.full_image_key, dp.preview_image_key
FROM spatial_regions sr
JOIN document_pages dp ON dp.id = sr.document_page_id
WHERE dp.owner_type = 'paper'
  AND dp.owner_id = $1
  AND sr.target_id = ANY($2::text[])
ORDER BY dp.page_index ASC, sr.target_type ASC, sr.sub_key ASC;

-- name: ListSiblingRegionsOnPage :many
SELECT id, target_type, target_id, sub_key, bbox_norm
FROM spatial_regions
WHERE document_page_id = $1
  AND target_type = $2
  AND target_id = $3
  AND sub_key <> $4
ORDER BY sub_key ASC;

-- name: IsFigureKeyStillReferenced :one
SELECT (
  EXISTS (SELECT 1 FROM questions q WHERE q.figure_image_key = $1)
  OR EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.figure_image_key = $1)
  OR EXISTS (SELECT 1 FROM mistakes m WHERE m.figure_image_key = $1)
  OR EXISTS (SELECT 1 FROM spatial_regions sr WHERE sr.crop_image_key = $1)
  OR EXISTS (
    SELECT 1 FROM questions q
    WHERE q.structured_options @> $2::jsonb
       OR q.parts @> $2::jsonb
       OR q.parts @> $3::jsonb
  )
  OR EXISTS (
    SELECT 1 FROM paper_questions pq
    WHERE pq.structured_options @> $2::jsonb
       OR pq.parts @> $2::jsonb
       OR pq.parts @> $3::jsonb
  )
) AS referenced;
