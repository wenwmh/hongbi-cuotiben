-- Global 12-table lock order (COLLATE "C"):
-- prompt_templates -> batches -> papers -> questions -> classes -> assignments -> submissions -> assignment_submissions -> question_results -> paper_items -> users -> mistakes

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
SELECT pi.paper_id::text AS paper_id
FROM paper_items pi
WHERE pi.question_id = $1
GROUP BY pi.paper_id
ORDER BY pi.paper_id COLLATE "C" ASC;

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
  WHERE pi.paper_id = $1 AND ($2::text = '' OR pi.id = $2)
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
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  pi.part_scores_override, pi.rubric_override, pi.updated_at AS item_updated_at, q.pool_status,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout, q.parts,
  q.answer_latex, q.analysis_latex, q.answer_source,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, q.knowledge_points,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text, (q.embedding IS NOT NULL)::boolean AS has_embedding,
  q.embedding_space, pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.paper_id = $1
  AND ($2::text = '' OR pi.id = $2)
ORDER BY pi.id COLLATE "C" ASC
FOR UPDATE OF pi;

-- name: LockPaperQuestionsByIDs :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
  pi.part_scores_override, pi.rubric_override, pi.updated_at AS item_updated_at, q.pool_status,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout, q.parts,
  q.answer_latex, q.analysis_latex, q.answer_source,
  q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
  q.figure_image_key, q.figure_mode, q.knowledge_points,
  COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text, (q.embedding IS NOT NULL)::boolean AS has_embedding,
  q.embedding_space, pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = ANY($1::text[])
ORDER BY pi.id COLLATE "C" ASC
FOR UPDATE OF pi;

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
  pi.question_id::text AS question_id,
  count(*)::int AS uses
FROM paper_items pi
WHERE pi.question_id = ANY($1::text[])
GROUP BY pi.question_id;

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
  (b.id IS NOT NULL)::boolean AS has_batch,
  b.published AS batch_published,
  b.show_answers AS batch_show_answers,
  EXISTS (
    SELECT 1 FROM memberships mb
    WHERE mb.class_id = b.class_id AND mb.student_id = m.owner_id
  )::boolean AS student_in_class,
  EXISTS (
    SELECT 1 FROM assignments a
    WHERE a.batch_id = b.id
  )::boolean AS has_assignment,
  EXISTS (
    SELECT 1 FROM assignments a
    JOIN assignment_submissions asub ON asub.assignment_id = a.id
    WHERE a.batch_id = b.id
      AND asub.student_id = m.owner_id
      AND asub.state = 'returned'
      AND asub.submission_id = s.id
  )::boolean AS assignment_returned
FROM mistakes m
LEFT JOIN question_results qr ON qr.id = m.question_result_id
LEFT JOIN submissions s ON s.id = qr.submission_id
LEFT JOIN batches b ON b.id = s.batch_id
WHERE ($1::text <> '' AND m.question_id = $1)
   OR (cardinality($2::text[]) > 0 AND m.paper_question_id = ANY($2::text[]))
ORDER BY m.id COLLATE "C" ASC
FOR UPDATE OF m;
