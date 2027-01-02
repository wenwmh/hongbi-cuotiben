-- name: GetPaperByID :one
SELECT id, owner_id, title, subject, source_files, answer_files, page_count,
       status, progress_text, error, prompt_template_id, source_kind,
       created_at, updated_at
FROM papers
WHERE id = $1;

-- name: LockPaperByID :one
SELECT id, owner_id, title, subject, source_files, answer_files, page_count,
       status, progress_text, error, prompt_template_id, source_kind,
       created_at, updated_at
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: ClaimPaperForExtraction :one
UPDATE papers
SET status = 'extracting',
    progress_text = $2,
    error = NULL,
    updated_at = $3
WHERE id = $1
  AND status IN ('queued', 'extracting')
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: UpdatePaperProgressIfStatus :one
UPDATE papers
SET page_count = CASE WHEN $2::integer >= 0 THEN $2::integer ELSE page_count END,
    progress_text = $3,
    updated_at = $4
WHERE id = $1 AND status = $5
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: FailPaperIfExtracting :one
UPDATE papers
SET status = 'failed',
    progress_text = '',
    error = $2,
    updated_at = $3
WHERE id = $1 AND status IN ('queued', 'extracting')
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: CompletePaperExtraction :one
UPDATE papers
SET status = 'done',
    page_count = $2,
    progress_text = $3,
    error = NULL,
    updated_at = $4
WHERE id = $1
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: InsertPaper :one
INSERT INTO papers (
  id, owner_id, title, subject, source_files, answer_files, page_count,
  status, progress_text, error, prompt_template_id, source_kind,
  created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12,
  $13, $14
)
RETURNING id, owner_id, title, subject, source_files, answer_files, page_count,
          status, progress_text, error, prompt_template_id, source_kind,
          created_at, updated_at;

-- name: TouchPaperUpdatedAt :exec
UPDATE papers
SET updated_at = $2
WHERE id = $1;

-- name: ListPaperQuestionsByPaperID :many
SELECT pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
       q.pool_status,
       q.stem_latex, q.options_json, q.structured_options, q.option_layout,
       hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
       q.answer_latex, q.analysis_latex, q.answer_source, q.figure_kind, q.diagram_spec,
       q.figure_svg, q.figure_tikz, q.figure_caption, q.figure_image_key, q.figure_mode,
       q.knowledge_points, COALESCE(pi.rubric_override, q.rubric) AS rubric,
       q.normalized_text, q.embedding_space,
       (q.embedding IS NOT NULL) AS has_embedding,
       pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.paper_id = $1
ORDER BY pi.order_index ASC, pi.id COLLATE "C" ASC;

-- name: ListPaperItemsByPaperID :many
SELECT id, paper_id, question_id, owner_id, order_index, no, max_score,
       part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: GetQuestionByID :one
SELECT id, owner_id, pool_status, subject, kind, default_max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM questions
WHERE id = $1;

-- name: LockQuestionByID :one
SELECT id, owner_id, pool_status, subject, kind, default_max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM questions
WHERE id = $1
FOR UPDATE;

-- name: LockQuestionsByIDs :many
SELECT id, owner_id, pool_status, subject, kind, default_max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM questions
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: GetPaperQuestionByID :one
SELECT pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
       q.pool_status,
       q.stem_latex, q.options_json, q.structured_options, q.option_layout,
       hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
       q.answer_latex, q.analysis_latex, q.answer_source, q.figure_kind, q.diagram_spec,
       q.figure_svg, q.figure_tikz, q.figure_caption, q.figure_image_key, q.figure_mode,
       q.knowledge_points, COALESCE(pi.rubric_override, q.rubric) AS rubric,
       q.normalized_text, q.embedding_space,
       (q.embedding IS NOT NULL) AS has_embedding,
       pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = $1;

-- name: ListLinkedPaperIDsForQuestion :many
SELECT pi.paper_id
FROM paper_items pi
WHERE pi.question_id = $1
GROUP BY pi.paper_id
ORDER BY pi.paper_id COLLATE "C" ASC;

-- name: ListPaperQuestionsByQuestionID :many
SELECT id, paper_id, owner_id, question_id
FROM paper_items
WHERE question_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: LockPaperQuestionsByIDs :many
SELECT pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score,
       q.stem_latex, q.options_json, q.structured_options, q.option_layout, q.parts,
       q.answer_latex, q.analysis_latex, q.answer_source, q.figure_kind, q.diagram_spec,
       q.figure_svg, q.figure_tikz, q.figure_caption, q.figure_image_key, q.figure_mode,
       q.knowledge_points, COALESCE(pi.rubric_override, q.rubric) AS rubric,
       q.normalized_text, q.embedding_space,
       (q.embedding IS NOT NULL) AS has_embedding,
       pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = ANY($1::text[])
ORDER BY pi.id COLLATE "C" ASC
FOR UPDATE OF pi;

-- name: FindPoolQuestionByFingerprint :one
SELECT id, owner_id, pool_status, subject, kind, default_max_score,
       stem_latex, options_json, structured_options, option_layout, parts,
       answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
       figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
       knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
       created_at, updated_at
FROM questions
WHERE owner_id = $1
  AND content_fingerprint = $2
  AND content_fingerprint <> ''
ORDER BY created_at ASC, id COLLATE "C" ASC
LIMIT 1
FOR UPDATE;

-- name: UpsertQuestion :one
INSERT INTO questions (
  id, owner_id, pool_status, subject, kind, default_max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
  figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
  normalized_text, embedding_space, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11,
  $12, $13, $14, $15, $16,
  $17, $18, $19, $20, $21,
  $22, $23, $24, $25, $26,
  $27, $28, $29, $30
)
ON CONFLICT (id) DO UPDATE SET
  pool_status = EXCLUDED.pool_status,
  subject = EXCLUDED.subject,
  kind = EXCLUDED.kind,
  default_max_score = EXCLUDED.default_max_score,
  stem_latex = EXCLUDED.stem_latex,
  options_json = EXCLUDED.options_json,
  structured_options = EXCLUDED.structured_options,
  option_layout = EXCLUDED.option_layout,
  parts = EXCLUDED.parts,
  answer_latex = EXCLUDED.answer_latex,
  analysis_latex = EXCLUDED.analysis_latex,
  answer_source = EXCLUDED.answer_source,
  figure_kind = EXCLUDED.figure_kind,
  diagram_spec = EXCLUDED.diagram_spec,
  figure_svg = EXCLUDED.figure_svg,
  figure_tikz = EXCLUDED.figure_tikz,
  figure_caption = EXCLUDED.figure_caption,
  figure_image_key = EXCLUDED.figure_image_key,
  figure_mode = EXCLUDED.figure_mode,
  knowledge_points = EXCLUDED.knowledge_points,
  rubric = EXCLUDED.rubric,
  content_fingerprint = EXCLUDED.content_fingerprint,
  usage_count = EXCLUDED.usage_count,
  normalized_text = EXCLUDED.normalized_text,
  embedding_space = EXCLUDED.embedding_space,
  updated_at = EXCLUDED.updated_at
RETURNING id, owner_id, pool_status, subject, kind, default_max_score,
          stem_latex, options_json, structured_options, option_layout, parts,
          answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
          figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
          knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
          normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
          created_at, updated_at;

-- name: UpsertPaperItem :exec
INSERT INTO paper_items (
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
)
ON CONFLICT (id) DO UPDATE SET
  question_id = EXCLUDED.question_id,
  order_index = EXCLUDED.order_index,
  no = EXCLUDED.no,
  max_score = EXCLUDED.max_score,
  part_scores_override = EXCLUDED.part_scores_override,
  rubric_override = EXCLUDED.rubric_override,
  updated_at = EXCLUDED.updated_at;

-- name: TouchPaperItemUpdatedAt :exec
UPDATE paper_items
SET updated_at = $2
WHERE id = $1;

-- name: DeletePaperItemByID :exec
DELETE FROM paper_items WHERE id = $1;

-- name: UpdateQuestionUsageCount :exec
UPDATE questions
SET usage_count = $2,
    updated_at = $3
WHERE id = $1;

-- name: UpdateQuestionRedrawFields :one
UPDATE questions
SET figure_svg = $2,
    figure_tikz = $3,
    diagram_spec = $4,
    figure_kind = $5,
    figure_mode = $6,
    updated_at = $7,
    pool_status = $8
WHERE id = $1
RETURNING id, owner_id, pool_status, subject, kind, default_max_score,
          stem_latex, options_json, structured_options, option_layout, parts,
          answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
          figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
          knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
          normalized_text, embedding_space, (embedding IS NOT NULL) AS has_embedding,
          created_at, updated_at;

-- name: LockLinkedMistakesByQuestionAndPQs :many
SELECT
  m.id,
  m.owner_id,
  m.question_id,
  m.paper_question_id,
  m.question_result_id,
  m.figure_svg,
  m.figure_mode,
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

-- name: UpdateMistakeRedrawFigure :exec
UPDATE mistakes
SET figure_svg = $2,
    figure_mode = $3,
    updated_at = $4
WHERE id = $1;
