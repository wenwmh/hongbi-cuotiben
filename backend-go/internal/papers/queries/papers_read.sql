-- name: ListPaperSummaries :many
SELECT
  id, owner_id, title, subject, source_kind, status, page_count,
  progress_text, error, created_at, updated_at,
  jsonb_array_length(source_files)::int AS source_file_count,
  jsonb_array_length(answer_files)::int AS answer_file_count,
  COALESCE((
    SELECT bool_and(file->>'mime' = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    FROM jsonb_array_elements(source_files) file
  ), false)::boolean AS all_source_files_word
FROM papers
WHERE ($1::text = '' OR owner_id = $1)
  AND ($2::text = '' OR $2::text = 'all' OR source_kind = $2)
  AND ($2::text = 'all' OR NOT (source_kind = 'draft' AND jsonb_array_length(source_files) = 0))
ORDER BY created_at DESC, id COLLATE "C" ASC;

-- name: ListPapers :many
SELECT *
FROM papers
WHERE ($1::text = '' OR owner_id = $1)
  AND ($2::text = '' OR $2::text = 'all' OR source_kind = $2)
  AND ($2::text = 'all' OR NOT (source_kind = 'draft' AND jsonb_array_length(source_files) = 0))
ORDER BY id COLLATE "C" ASC;

-- name: GetPaperByID :one
SELECT *
FROM papers
WHERE id = $1;

-- name: ListPaperQuestionsByPaperID :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  pi.part_scores_override, q.pool_status,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout, q.parts,
  q.answer_latex, q.analysis_latex, q.answer_source,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, q.knowledge_points,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text, (q.embedding IS NOT NULL)::boolean AS has_embedding,
  q.embedding_space, pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at,
  q.difficulty, q.assessment_source, q.reviewed_svg_hash,
  q.has_answer_conflict, q.math_witness_status, q.is_placeholder_stem, q.merge_diagnostics
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.paper_id = $1
ORDER BY pi.order_index ASC, pi.id COLLATE "C" ASC;

-- name: GetPaperQuestionByID :one
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  pi.part_scores_override, q.pool_status,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout, q.parts,
  q.answer_latex, q.analysis_latex, q.answer_source,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, q.knowledge_points,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text, (q.embedding IS NOT NULL)::boolean AS has_embedding,
  q.embedding_space, pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at,
  q.difficulty, q.assessment_source, q.reviewed_svg_hash,
  q.has_answer_conflict, q.math_witness_status, q.is_placeholder_stem, q.merge_diagnostics
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = $1;

-- name: ListPaperQuestionsByQuestionID :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  pi.part_scores_override, q.pool_status,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout, q.parts,
  q.answer_latex, q.analysis_latex, q.answer_source,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, q.knowledge_points,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text, (q.embedding IS NOT NULL)::boolean AS has_embedding,
  q.embedding_space, pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at,
  q.difficulty, q.assessment_source, q.reviewed_svg_hash,
  q.has_answer_conflict, q.math_witness_status, q.is_placeholder_stem, q.merge_diagnostics
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.question_id = $1
ORDER BY pi.id COLLATE "C" ASC;

-- name: GetPaperItemByID :one
SELECT
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE id = $1;

-- name: ListPaperItemsByPaperID :many
SELECT
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: ListPaperItemsByQuestionID :many
SELECT
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE question_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: GetUserPrefsByID :one
SELECT id, prefs
FROM users
WHERE id = $1;

-- name: GetPromptTemplateByID :one
SELECT id, owner_id, scope
FROM prompt_templates
WHERE id = $1;

-- name: HasEmbeddingProviderForOwner :one
SELECT EXISTS (
  SELECT 1
  FROM providers
  WHERE (owner_id = $1 OR shared = true)
    AND ($2::text = '' OR id = $2)
    AND embedding_model IS NOT NULL
    AND btrim(embedding_model) <> ''
)::boolean AS found;

-- name: ListVerifiedQuestionsByFingerprint :many
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at,
  difficulty, assessment_source, reviewed_svg_hash,
  has_answer_conflict, math_witness_status, is_placeholder_stem, merge_diagnostics
FROM questions
WHERE owner_id = $1
  AND content_fingerprint = $2
  AND pool_status = 'verified'
ORDER BY id COLLATE "C" ASC;

-- name: IsFigureKeyReferenced :one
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
)::boolean AS referenced;

-- name: ListSpatialRegionsByTargets :many
SELECT
  sr.id, sr.document_page_id, sr.target_type, sr.target_id, sr.sub_key, sr.crop_image_key
FROM spatial_regions sr
LEFT JOIN document_pages dp ON dp.id = sr.document_page_id
WHERE sr.target_id = ANY($1::text[])
  AND ($2::text = '' OR (dp.owner_type = 'paper' AND dp.owner_id = $2))
ORDER BY sr.id COLLATE "C" ASC;
