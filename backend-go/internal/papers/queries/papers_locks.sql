-- Global lock order (COLLATE "C"):
-- batches -> papers -> questions -> assignments -> submissions -> paper_items -> paper_questions -> mistakes

-- name: LockPromptTemplateByID :one
SELECT id, owner_id, scope
FROM prompt_templates
WHERE id = $1
FOR UPDATE;

-- name: ListBatchesByPaperID :many
SELECT id, owner_id, paper_id, published
FROM batches
WHERE paper_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: LockBatchesByIDs :many
SELECT id, owner_id, paper_id, published
FROM batches
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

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

-- name: ListLinkedPaperIDsForQuestion :many
SELECT u.pid::text AS paper_id
FROM (
  SELECT pi.paper_id AS pid FROM paper_items pi WHERE pi.question_id = $1
  UNION
  SELECT pq.paper_id AS pid FROM paper_questions pq WHERE pq.question_id = $1
) u
ORDER BY u.pid COLLATE "C" ASC;

-- name: LockPaperReferencedQuestions :many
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
WHERE id IN (
  SELECT pi.question_id FROM paper_items pi
  WHERE pi.paper_id = $1 AND ($2::text = '' OR pi.id = $2) AND pi.question_id IS NOT NULL
  UNION
  SELECT pq.question_id FROM paper_questions pq
  WHERE pq.paper_id = $1 AND ($2::text = '' OR pq.id = $2) AND pq.question_id IS NOT NULL
)
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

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

-- name: LockAssignmentsByBatchIDs :many
SELECT id, batch_id, status
FROM assignments
WHERE batch_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockSubmissionsByBatchIDs :many
SELECT id, batch_id, status
FROM submissions
WHERE batch_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: CountAssignmentSubmissionsByAssignmentIDs :one
SELECT
  count(*) FILTER (WHERE state IN ('submitted', 'grading'))::int AS active_count,
  count(*)::int AS total_count
FROM assignment_submissions
WHERE assignment_id = ANY($1::text[]);

-- name: LockPaperItemsByPaper :many
SELECT
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE paper_id = $1
  AND ($2::text = '' OR id = $2)
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockPaperItemsByIDs :many
SELECT
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockPaperQuestionsByPaper :many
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
  AND ($2::text = '' OR id = $2)
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockPaperQuestionsByIDs :many
SELECT
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source,
  figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric,
  normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM paper_questions
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: CheckPaperPositionHistory :one
SELECT
  EXISTS (
    SELECT 1 FROM question_results qr
    WHERE qr.paper_item_id = ANY($1::text[])
       OR qr.paper_question_id = ANY($2::text[])
  )::boolean AS has_results,
  EXISTS (
    SELECT 1 FROM mistakes m
    WHERE m.paper_question_id = ANY($2::text[])
  )::boolean AS has_mistakes;

-- name: CheckQuestionHistory :one
SELECT
  EXISTS (SELECT 1 FROM question_results qr WHERE qr.question_id = $1)::boolean AS has_results,
  EXISTS (SELECT 1 FROM mistakes m WHERE m.question_id = $1)::boolean AS has_mistakes;

-- name: QuestionUsageCounts :many
SELECT
  pos.qid::text AS question_id,
  count(*)::int AS uses
FROM (
  SELECT pi.question_id AS qid, pi.paper_id, pi.id FROM paper_items pi WHERE pi.question_id = ANY($1::text[])
  UNION
  SELECT pq.question_id AS qid, pq.paper_id, pq.id FROM paper_questions pq WHERE pq.question_id = ANY($1::text[])
) pos
GROUP BY pos.qid;

-- name: LockLinkedMistakes :many
SELECT
  m.id,
  m.owner_id,
  m.question_id,
  m.paper_question_id,
  m.question_result_id,
  m.figure_image_key,
  m.normalized_text,
  m.embedding_space,
  (m.embedding IS NOT NULL)::boolean AS has_embedding,
  m.updated_at,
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
