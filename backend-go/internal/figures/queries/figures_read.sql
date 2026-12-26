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
WHERE pi.id = $1;

-- name: ListPaperQuestionsByQuestionID :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.question_id = $1
ORDER BY pi.id COLLATE "C" ASC;

-- name: ListPaperQuestionsByPaperID :many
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
WHERE pi.paper_id = $1
ORDER BY pi.order_index ASC, pi.id COLLATE "C" ASC;

-- name: ListLinkedPaperIDsForQuestion :many
SELECT pi.paper_id::text AS paper_id
FROM paper_items pi
WHERE pi.question_id = $1
GROUP BY pi.paper_id
ORDER BY pi.paper_id COLLATE "C" ASC;

-- name: FindPrimaryPaperQuestionForPoolQuestion :one
SELECT pi.id, pi.paper_id
FROM paper_items pi
JOIN papers p ON p.id = pi.paper_id
WHERE pi.question_id = $1 AND p.owner_id = $2 AND p.status = 'done'
ORDER BY pi.updated_at DESC, pi.id COLLATE "C" ASC
LIMIT 1;

-- name: FindPaperQuestionByPaperAndQuestion :one
SELECT id, paper_id
FROM paper_items
WHERE paper_id = $1 AND question_id = $2
ORDER BY order_index ASC, id COLLATE "C" ASC
LIMIT 1;

-- name: CanStudentReadQuestionViaVisibleSub :one
SELECT EXISTS (
  SELECT 1
  FROM submissions s
  JOIN batches b ON b.id = s.batch_id
  JOIN question_results qr ON qr.submission_id = s.id
  LEFT JOIN paper_items pi_pq ON pi_pq.id = qr.paper_question_id
  LEFT JOIN paper_items pi ON pi.id = qr.paper_item_id
  WHERE s.student_id = $1
    AND b.published = true
    AND (b.class_id IS NULL OR EXISTS (
      SELECT 1 FROM memberships mbr WHERE mbr.class_id = b.class_id AND mbr.student_id = s.student_id
    ))
    AND (
      NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
      OR EXISTS (
        SELECT 1 FROM assignments a
        JOIN memberships mem ON mem.class_id = a.class_id
        JOIN assignment_submissions asub ON asub.assignment_id = a.id
        WHERE a.batch_id = b.id AND a.class_id = b.class_id AND mem.student_id = $1
          AND asub.submission_id = s.id AND asub.student_id = $1 AND asub.state = 'returned'
      )
    )
    AND (
      qr.question_id = $2
      OR (qr.question_id IS NULL AND (pi_pq.question_id = $2 OR pi.question_id = $2))
    )
) AS allowed;

-- name: CanStudentReadQuestionViaMistake :one
SELECT EXISTS (
  SELECT 1
  FROM mistakes m
  LEFT JOIN paper_items pi ON pi.id = m.paper_question_id
  WHERE m.owner_id = $1
    AND m.id <> $3
    AND (m.question_id = $2 OR (m.question_id IS NULL AND pi.question_id = $2))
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
        AND s.student_id = $1
        AND b.published = true
        AND (b.class_id IS NULL OR EXISTS (
          SELECT 1 FROM memberships mbr WHERE mbr.class_id = b.class_id AND mbr.student_id = s.student_id
        ))
        AND (
          NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
          OR EXISTS (
            SELECT 1 FROM assignments a
            JOIN memberships mem ON mem.class_id = a.class_id
            JOIN assignment_submissions asub ON asub.assignment_id = a.id
            WHERE a.batch_id = b.id AND a.class_id = b.class_id AND mem.student_id = $1
              AND asub.submission_id = s.id AND asub.student_id = $1 AND asub.state = 'returned'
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
    AND (b.class_id IS NULL OR EXISTS (
      SELECT 1 FROM memberships mbr WHERE mbr.class_id = b.class_id AND mbr.student_id = s.student_id
    ))
    AND (
      NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
      OR EXISTS (
        SELECT 1 FROM assignments a
        JOIN memberships mem ON mem.class_id = a.class_id
        JOIN assignment_submissions asub ON asub.assignment_id = a.id
        WHERE a.batch_id = b.id AND a.class_id = b.class_id AND mem.student_id = $1
          AND asub.submission_id = s.id AND asub.student_id = $1 AND asub.state = 'returned'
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
        AND s.student_id = $1
        AND (qr.paper_question_id = $2 OR qr.paper_item_id = $2)
        AND b.published = true
        AND (b.class_id IS NULL OR EXISTS (
          SELECT 1 FROM memberships mbr WHERE mbr.class_id = b.class_id AND mbr.student_id = s.student_id
        ))
        AND (
          NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id)
          OR EXISTS (
            SELECT 1 FROM assignments a
            JOIN memberships mem ON mem.class_id = a.class_id
            JOIN assignment_submissions asub ON asub.assignment_id = a.id
            WHERE a.batch_id = b.id AND a.class_id = b.class_id AND mem.student_id = $1
              AND asub.submission_id = s.id AND asub.student_id = $1 AND asub.state = 'returned'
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

-- name: GetQuestionResultSourceByID :one
SELECT
  qr.id, qr.submission_id, qr.question_id, qr.paper_question_id, qr.paper_item_id,
  b.owner_id AS batch_owner_id
FROM question_results qr
JOIN submissions s ON s.id = qr.submission_id
JOIN batches b ON b.id = s.batch_id
WHERE qr.id = $1;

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
  (b.published AND (b.class_id IS NULL OR EXISTS (
    SELECT 1 FROM memberships m WHERE m.class_id = b.class_id AND m.student_id = s.student_id
  )))::boolean AS batch_published,
  EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id) AS is_online_batch,
  EXISTS (
    SELECT 1 FROM assignment_submissions asub
    JOIN assignments linked ON linked.id = asub.assignment_id AND linked.batch_id = b.id AND linked.class_id = b.class_id
    WHERE asub.submission_id = s.id AND asub.student_id = s.student_id AND asub.state = 'returned'
  ) AS is_returned
FROM question_results qr
JOIN submissions s ON s.id = qr.submission_id
JOIN batches b ON b.id = s.batch_id
WHERE qr.id = ANY($1::text[]);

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
SELECT id, target_type, target_id, sub_key, bbox_norm, verification_status, verification_note
FROM spatial_regions
WHERE document_page_id = $1
  AND target_type = $2
  AND target_id = ANY($3::text[])
  AND sub_key <> $4
ORDER BY sub_key ASC, id COLLATE "C" ASC;

-- name: ListOptionRegionsOnPaperByTargets :many
SELECT
  sr.id, sr.document_page_id, sr.target_type, sr.target_id, sr.sub_key,
  sr.bbox_norm, sr.verification_status, sr.verification_note
FROM spatial_regions sr
JOIN document_pages dp ON dp.id = sr.document_page_id
WHERE dp.owner_type = 'paper'
  AND dp.owner_id = $1
  AND sr.target_type = $2
  AND sr.target_id = ANY($3::text[])
ORDER BY sr.document_page_id ASC, sr.sub_key ASC, sr.id COLLATE "C" ASC;

-- name: IsFigureKeyStillReferenced :one
SELECT (
  EXISTS (SELECT 1 FROM questions q WHERE q.figure_image_key = $1)
  OR EXISTS (SELECT 1 FROM mistakes m WHERE m.figure_image_key = $1)
  OR EXISTS (
    SELECT 1 FROM assignments a
    WHERE a.question_snapshot_figure_keys IS NOT NULL
      AND a.question_snapshot_figure_keys @> ARRAY[$1::text]
  )
  OR EXISTS (SELECT 1 FROM spatial_regions sr WHERE sr.crop_image_key = $1)
  OR EXISTS (
    SELECT 1 FROM questions q
    WHERE q.structured_options @> $2::jsonb
       OR q.parts @> $2::jsonb
       OR q.parts @> $3::jsonb
  )
) AS referenced;
