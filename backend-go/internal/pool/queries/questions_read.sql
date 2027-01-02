-- name: GetQuestionByID :one
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at,
  reviewed_svg_hash, has_answer_conflict, math_witness_status, is_placeholder_stem, merge_diagnostics
FROM questions
WHERE id = $1;

-- name: QuestionUsageCounts :many
SELECT question_id::text AS question_id, count(*)::int AS uses
FROM paper_items
WHERE question_id = ANY($1::text[])
GROUP BY question_id;

-- name: ListPaperSlotsForQuestion :many
SELECT
  pi.id::text AS slot_id,
  pi.paper_id::text AS paper_id,
  pi.no::text AS no,
  pi.max_score::double precision AS max_score,
  pi.order_index::int AS order_index,
  pi.created_at::timestamptz AS created_at,
  p.owner_id::text AS paper_owner_id,
  p.title::text AS paper_title
FROM paper_items pi
JOIN papers p ON p.id = pi.paper_id
WHERE pi.question_id = $1
ORDER BY pi.created_at ASC, pi.order_index ASC, pi.id COLLATE "C" ASC;

-- name: ListQuestionsByOwnerFingerprint :many
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  content_fingerprint, variant_of_id, usage_count, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
  created_at, updated_at,
  reviewed_svg_hash, has_answer_conflict, math_witness_status, is_placeholder_stem, merge_diagnostics
FROM questions
WHERE owner_id = $1 AND content_fingerprint = $2
ORDER BY id COLLATE "C" ASC;

-- name: GetUserPrefsAndRole :one
SELECT id, role, disabled, prefs
FROM users
WHERE id = $1;

-- name: GetProviderWithOwnerRole :one
SELECT
  p.id, p.owner_id, p.name, p.api, p.base_url, p.model, p.thinking,
  p.embedding_model, p.encrypted_key, p.shared, p.created_at,
  u.role AS creator_role, u.disabled AS creator_disabled
FROM providers p
JOIN users u ON u.id = p.owner_id
WHERE p.id = $1;

-- name: ListActiveSharedProviders :many
SELECT
  p.id, p.owner_id, p.name, p.api, p.base_url, p.model, p.thinking,
  p.embedding_model, p.encrypted_key, p.shared, p.created_at,
  u.role AS creator_role
FROM providers p
JOIN users u ON u.id = p.owner_id
WHERE p.shared = true AND u.disabled = false
ORDER BY
  (p.embedding_model IS NOT NULL AND btrim(p.embedding_model) <> '') DESC,
  (u.role = 'admin') DESC,
  p.created_at DESC,
  p.id COLLATE "C" ASC;

-- name: GetPaperOwnerByID :one
SELECT id, owner_id, title, status, updated_at
FROM papers
WHERE id = $1;

-- name: GetClassOwnerByID :one
SELECT id, owner_id
FROM classes
WHERE id = $1;

-- name: IsFigureKeyReferenced :one
SELECT (
  EXISTS (SELECT 1 FROM questions q1 WHERE q1.figure_image_key = sqlc.arg(figure_key)::text)
  OR EXISTS (SELECT 1 FROM mistakes m1 WHERE m1.figure_image_key = sqlc.arg(figure_key)::text)
  OR EXISTS (
    SELECT 1 FROM assignments a
    WHERE a.question_snapshot_figure_keys IS NOT NULL
      AND a.question_snapshot_figure_keys @> ARRAY[sqlc.arg(figure_key)::text]
  )
  OR EXISTS (SELECT 1 FROM spatial_regions sr WHERE sr.crop_image_key = sqlc.arg(figure_key)::text)
  OR EXISTS (
    SELECT 1 FROM questions q2
    WHERE q2.structured_options @> sqlc.arg(opt_needle)::jsonb
       OR q2.parts @> sqlc.arg(opt_needle)::jsonb
       OR q2.parts @> sqlc.arg(part_opt_needle)::jsonb
  )
) AS referenced;
