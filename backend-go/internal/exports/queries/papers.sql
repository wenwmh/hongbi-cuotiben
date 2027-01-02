-- name: GetPaperByID :one
SELECT
  id, owner_id, title, subject, source_files, answer_files, page_count,
  status, progress_text, error, prompt_template_id, source_kind,
  created_at, updated_at
FROM papers
WHERE id = $1;

-- name: ListPaperItemsWithQuestions :many
SELECT
  pi.id AS item_id,
  pi.paper_id,
  pi.question_id,
  pi.owner_id,
  pi.order_index,
  pi.source_page,
  pi.no,
  pi.max_score,
  pi.part_scores_override,
  pi.rubric_override,
  pi.created_at,
  pi.updated_at,
  q.kind,
  q.stem_latex,
  q.options_json,
  q.structured_options,
  q.option_layout,
  q.parts,
  q.answer_latex,
  q.analysis_latex,
  q.answer_source,
  q.pool_status,
  q.has_answer_conflict,
  q.math_witness_status,
  q.is_placeholder_stem,
  q.reviewed_svg_hash,
  q.figure_kind,
  q.diagram_spec,
  q.figure_svg,
  q.figure_tikz,
  q.figure_caption,
  q.figure_image_key,
  q.figure_mode,
  q.knowledge_points,
  q.rubric
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.paper_id = $1
ORDER BY pi.order_index ASC, pi.no ASC, pi.id ASC;

-- name: ListPaperQuestionsByPaperID :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score, q.pool_status,
  q.has_answer_conflict, q.math_witness_status, q.is_placeholder_stem,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.answer_latex, q.analysis_latex, q.answer_source, q.figure_kind, q.diagram_spec,
  q.figure_svg, q.figure_tikz, q.figure_caption, q.figure_image_key, q.figure_mode,
  q.knowledge_points, COALESCE(pi.rubric_override, q.rubric) AS rubric, pi.created_at,
  GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.paper_id = $1
ORDER BY pi.order_index ASC, pi.no ASC, pi.id ASC;

-- name: ListPaperSpatialRegions :many
SELECT
  sr.id, sr.document_page_id, sr.target_type, sr.target_id, sr.sub_key,
  sr.bbox_norm, sr.raw_reported_page, sr.crop_image_key, sr.crop_mode,
  sr.origin, sr.verification_status, sr.verification_note,
  sr.diagram_ir_version, sr.redraw_quality_score, sr.created_at, sr.updated_at
FROM spatial_regions sr
JOIN document_pages dp ON dp.id = sr.document_page_id
WHERE dp.owner_type = 'paper'
  AND dp.owner_id = $1
  AND sr.target_id = ANY($2::text[])
ORDER BY sr.updated_at DESC, sr.id ASC;

-- name: ListPapersByIDs :many
SELECT
  id, owner_id, title, subject, source_files, source_kind
FROM papers
WHERE id = ANY($1::text[]);
