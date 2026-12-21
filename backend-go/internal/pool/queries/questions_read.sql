-- name: GetQuestionByID :one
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
WHERE id = $1;

-- name: QuestionUsageCounts :many
SELECT u.question_id::text AS question_id, count(*)::int AS uses
FROM (
  SELECT question_id, paper_id, id
  FROM paper_items
  WHERE question_id = ANY($1::text[])
  UNION
  SELECT question_id, paper_id, id
  FROM paper_questions
  WHERE question_id = ANY($1::text[])
) u
GROUP BY u.question_id;

-- name: ListPaperSlotsForQuestion :many
SELECT
  s.slot_id::text AS slot_id,
  s.paper_id::text AS paper_id,
  s.no::text AS no,
  s.max_score::double precision AS max_score,
  s.order_index::int AS order_index,
  s.created_at::timestamptz AS created_at,
  p.owner_id::text AS paper_owner_id,
  p.title::text AS paper_title
FROM (
  SELECT DISTINCT ON (id)
    id AS slot_id, paper_id, no, max_score, order_index, created_at
  FROM (
    SELECT pi.id, pi.paper_id, pi.no, pi.max_score, pi.order_index, pi.created_at, 0 AS src
    FROM paper_items pi
    WHERE pi.question_id = $1
    UNION ALL
    SELECT pq.id, pq.paper_id, pq.no, pq.max_score, pq.order_index, pq.created_at, 1 AS src
    FROM paper_questions pq
    WHERE pq.question_id = $1
  ) raw_slots
  ORDER BY id, src ASC
) s
JOIN papers p ON p.id = s.paper_id
ORDER BY s.created_at ASC, s.order_index ASC, s.slot_id COLLATE "C" ASC;

-- name: ListQuestionsByOwnerFingerprint :many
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
  OR EXISTS (SELECT 1 FROM paper_questions pq1 WHERE pq1.figure_image_key = sqlc.arg(figure_key)::text)
  OR EXISTS (SELECT 1 FROM mistakes m1 WHERE m1.figure_image_key = sqlc.arg(figure_key)::text)
  OR EXISTS (SELECT 1 FROM spatial_regions sr WHERE sr.crop_image_key = sqlc.arg(figure_key)::text)
  OR EXISTS (
    SELECT 1 FROM questions q2
    WHERE q2.structured_options @> sqlc.arg(opt_needle)::jsonb
       OR q2.parts @> sqlc.arg(opt_needle)::jsonb
       OR q2.parts @> sqlc.arg(part_opt_needle)::jsonb
  )
  OR EXISTS (
    SELECT 1 FROM paper_questions pq2
    WHERE pq2.structured_options @> sqlc.arg(opt_needle)::jsonb
       OR pq2.parts @> sqlc.arg(opt_needle)::jsonb
       OR pq2.parts @> sqlc.arg(part_opt_needle)::jsonb
  )
) AS referenced;

-- name: ListPaperQuestionsForLatex :many
SELECT
  id, no, order_index, kind, max_score, stem_latex,
  options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, figure_tikz, figure_caption
FROM paper_questions
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;
