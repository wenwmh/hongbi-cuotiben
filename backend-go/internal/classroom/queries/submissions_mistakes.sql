-- name: GetPaperByID :one
SELECT id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind
FROM papers
WHERE id = $1;

-- name: LockPaperByID :one
SELECT id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: ListPapersByIDs :many
SELECT id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind
FROM papers
WHERE id = ANY($1::text[]);

-- name: DeletePaperByID :exec
DELETE FROM papers
WHERE id = $1;

-- name: ListPaperItemQuestionIDs :many
SELECT question_id
FROM paper_items
WHERE paper_id = $1;

-- name: ListPaperQuestionsLiteByPaper :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score, q.pool_status,
  q.has_answer_conflict, q.math_witness_status, q.is_placeholder_stem, q.updated_at AS question_updated_at,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.answer_latex, q.analysis_latex, q.answer_source, q.figure_kind, q.figure_svg,
  q.figure_image_key, q.figure_mode, q.knowledge_points, COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.paper_id = $1
ORDER BY pi.order_index ASC, pi.id COLLATE "C" ASC;

-- name: ListPaperQuestionsLiteByIDs :many
SELECT
  pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score, q.pool_status,
  q.has_answer_conflict, q.math_witness_status, q.is_placeholder_stem, q.updated_at AS question_updated_at,
  q.stem_latex, q.options_json, q.structured_options, q.option_layout,
  hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
  q.answer_latex, q.analysis_latex, q.answer_source, q.figure_kind, q.figure_svg,
  q.figure_image_key, q.figure_mode, q.knowledge_points, COALESCE(pi.rubric_override, q.rubric) AS rubric,
  q.normalized_text
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = ANY($1::text[]);

-- name: ListPoolQuestionsLiteByIDs :many
SELECT
  id, owner_id, pool_status, subject, kind, default_max_score,
  has_answer_conflict, math_witness_status, is_placeholder_stem, updated_at,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source, figure_kind, figure_svg,
  figure_image_key, figure_mode, knowledge_points, rubric, usage_count, normalized_text
FROM questions
WHERE id = ANY($1::text[]);

-- name: LockQuestionByID :one
SELECT id, owner_id, pool_status, usage_count, figure_image_key, structured_options, parts
FROM questions
WHERE id = $1
FOR UPDATE;

-- name: UpdateQuestionUsageCount :exec
UPDATE questions
SET usage_count = $2, updated_at = $3
WHERE id = $1;

-- name: DeleteQuestionByID :exec
DELETE FROM questions
WHERE id = $1;

-- name: CountQuestionAllRefs :one
SELECT (
  (SELECT count(*) FROM paper_items pi WHERE pi.question_id = sqlc.arg(target_qid)::text) +
  (SELECT count(*) FROM question_results qr WHERE qr.question_id = sqlc.arg(target_qid)::text) +
  (SELECT count(*) FROM mistakes mk WHERE mk.question_id = sqlc.arg(target_qid)::text)
)::bigint;

-- name: GetSubmissionByID :one
SELECT
  id, batch_id, student_id, label, source_files, page_count, status, progress_text,
  error, total_score, max_score, needs_review_count, export_key, export_detailed_key,
  processing_token, grading_run_id, rendered_page_set_id, source_revision,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at
FROM submissions
WHERE id = $1;

-- name: LockSubmissionByID :one
SELECT
  id, batch_id, student_id, label, source_files, page_count, status, progress_text,
  error, total_score, max_score, needs_review_count, export_key, export_detailed_key,
  processing_token, grading_run_id, rendered_page_set_id, source_revision,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at
FROM submissions
WHERE id = $1
FOR UPDATE;

-- name: ListSubmissionsByBatch :many
SELECT
  id, batch_id, student_id, label, source_files, page_count, status, progress_text,
  error, total_score, max_score, needs_review_count, export_key, export_detailed_key,
  processing_token, grading_run_id, rendered_page_set_id, source_revision,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at
FROM submissions
WHERE batch_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: ListSubmissionsByIDs :many
SELECT
  id, batch_id, student_id, label, source_files, page_count, status, progress_text,
  error, total_score, max_score, needs_review_count, export_key, export_detailed_key,
  processing_token, grading_run_id, rendered_page_set_id, source_revision,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at
FROM submissions
WHERE id = ANY($1::text[]);

-- name: ListStudentSubmissionsInBatches :many
SELECT
  id, batch_id, student_id, label, source_files, page_count, status, progress_text,
  error, total_score, max_score, needs_review_count, export_key, export_detailed_key,
  processing_token, grading_run_id, rendered_page_set_id, source_revision,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at
FROM submissions
WHERE batch_id = ANY($1::text[]) AND student_id = $2
ORDER BY created_at DESC, id COLLATE "C" ASC;

-- name: InsertSubmission :one
INSERT INTO submissions (
  id, batch_id, student_id, label, source_files, page_count, status, progress_text,
  error, total_score, max_score, needs_review_count, grading_run_id,
  processing_token, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, 0, 'queued', '',
  NULL, NULL, NULL, 0, $6,
  NULL, $7, $7
)
RETURNING
  id, batch_id, student_id, label, source_files, page_count, status, progress_text,
  error, total_score, max_score, needs_review_count, export_key, export_detailed_key,
  processing_token, grading_run_id, rendered_page_set_id, source_revision,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at;

-- name: UpdateSubmissionForGrade :one
UPDATE submissions
SET
  label = $2,
  source_files = $3,
  status = 'queued',
  grading_run_id = $4,
  processing_token = NULL,
  export_key = NULL,
  export_detailed_key = NULL,
  error = NULL,
  progress_text = '',
  updated_at = $5
WHERE id = $1
RETURNING
  id, batch_id, student_id, label, source_files, page_count, status, progress_text,
  error, total_score, max_score, needs_review_count, export_key, export_detailed_key,
  processing_token, grading_run_id, rendered_page_set_id, source_revision,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at;

-- name: UpdateSubmissionExportKey :exec
UPDATE submissions
SET export_key = $2
WHERE id = $1;

-- name: UpdateSubmissionExportDetailedKey :exec
UPDATE submissions
SET export_detailed_key = $2
WHERE id = $1;

-- name: GetSubmissionDocumentPage :one
SELECT full_image_key, preview_image_key
FROM document_pages
WHERE owner_type = 'submission' AND owner_id = $1 AND page_set_id = $2 AND page_index = $3;

-- name: DeleteSubmissionDocumentPages :exec
DELETE FROM document_pages
WHERE owner_type = 'submission' AND owner_id = ANY($1::text[]);

-- name: GetQuestionResultByID :one
SELECT
  id, submission_id, paper_question_id, question_id, paper_item_id, order_index,
  question_no, page, pages, anchor_y, verdict, score, max_score, status,
  student_answer_latex, selected_option, answer_regions, answer_slice_key,
  part_results, comment, wrong_excerpt_latex, student_steps, step_scores,
  step_scores_overridden, error_tag, teacher_overridden, ai_meta, review_hold, recheck, updated_at
FROM question_results
WHERE id = $1;

-- name: ListQuestionResultsBySubmission :many
SELECT
  id, submission_id, paper_question_id, question_id, paper_item_id, order_index,
  question_no, page, pages, anchor_y, verdict, score, max_score, status,
  student_answer_latex, selected_option, answer_regions, answer_slice_key,
  part_results, comment, wrong_excerpt_latex, student_steps, step_scores,
  step_scores_overridden, error_tag, teacher_overridden, ai_meta, review_hold, recheck, updated_at
FROM question_results
WHERE submission_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: ListQuestionResultsBySubmissions :many
SELECT
  id, submission_id, paper_question_id, question_id, paper_item_id, order_index,
  question_no, page, pages, anchor_y, verdict, score, max_score, status,
  student_answer_latex, selected_option, answer_regions, answer_slice_key,
  part_results, comment, wrong_excerpt_latex, student_steps, step_scores,
  step_scores_overridden, error_tag, teacher_overridden, ai_meta, review_hold, recheck, updated_at
FROM question_results
WHERE submission_id = ANY($1::text[])
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: ListQuestionResultsByIDs :many
SELECT
  id, submission_id, paper_question_id, question_id, paper_item_id, order_index,
  question_no, page, pages, anchor_y, verdict, score, max_score, status,
  student_answer_latex, selected_option, answer_regions, answer_slice_key,
  part_results, comment, wrong_excerpt_latex, student_steps, step_scores,
  step_scores_overridden, error_tag, teacher_overridden, ai_meta, review_hold, recheck, updated_at
FROM question_results
WHERE id = ANY($1::text[]);

-- name: LockQuestionResultsByIDs :many
SELECT
  id, submission_id, paper_question_id, question_id, paper_item_id, order_index,
  question_no, page, pages, anchor_y, verdict, score, max_score, status,
  student_answer_latex, selected_option, answer_regions, answer_slice_key,
  part_results, comment, wrong_excerpt_latex, student_steps, step_scores,
  step_scores_overridden, error_tag, teacher_overridden, ai_meta, review_hold, recheck, updated_at
FROM question_results
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: HasRegradingQuestionResult :one
SELECT EXISTS (
  SELECT 1 FROM question_results
  WHERE submission_id = $1 AND status = 'regrading'
)::boolean;

-- name: GetMistakeLiteByID :one
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id, title,
  stem_latex, student_wrong_latex, analysis_latex, figure_svg, figure_image_key,
  figure_mode, topic_ids, favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE id = $1;

-- name: LockMistakeLiteByID :one
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id, title,
  stem_latex, student_wrong_latex, analysis_latex, figure_svg, figure_image_key,
  figure_mode, topic_ids, favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE id = $1
FOR UPDATE;

-- name: ListMistakesLiteByOwner :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id, title,
  stem_latex, student_wrong_latex, analysis_latex, figure_svg, figure_image_key,
  figure_mode, topic_ids, favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = $1
ORDER BY updated_at DESC, id COLLATE "C" ASC;

-- name: ListMistakesLiteByOwnerAndResultIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id, title,
  stem_latex, student_wrong_latex, analysis_latex, figure_svg, figure_image_key,
  figure_mode, topic_ids, favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = $1 AND (question_result_id = ANY($2::text[]) OR history_result_ids ?| $2::text[]);

-- name: QuestionExistsByID :one
SELECT EXISTS (
  SELECT 1 FROM questions WHERE id = $1
)::boolean;

-- name: PaperQuestionExistsByID :one
SELECT EXISTS (
  SELECT 1 FROM paper_items WHERE id = $1
)::boolean;

-- name: ListMistakesLiteByOwnerAndQuestionIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id, title,
  stem_latex, student_wrong_latex, analysis_latex, figure_svg, figure_image_key,
  figure_mode, topic_ids, favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at
FROM mistakes
WHERE owner_id = $1 AND question_id = ANY($2::text[]);

-- name: ListHistoricalMistakeQIDsByResults :many
SELECT question_result_id, question_id
FROM mistakes
WHERE question_result_id = ANY($1::text[]) AND question_id IS NOT NULL;

-- name: UpsertMistakeWithVector :one
INSERT INTO mistakes (
  id, owner_id, question_result_id, paper_question_id, question_id, title,
  stem_latex, student_wrong_latex, analysis_latex, figure_svg, figure_image_key,
  figure_mode, topic_ids, favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text, embedding, embedding_space,
  created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11,
  $12, $13, $14, $15, $16, $17,
  $18, $19, $20,
  CASE WHEN $21::text = '' THEN NULL ELSE $21::vector(1536) END,
  $22, $23, $24
)
ON CONFLICT (id) DO UPDATE SET
  question_result_id = EXCLUDED.question_result_id,
  paper_question_id = EXCLUDED.paper_question_id,
  question_id = EXCLUDED.question_id,
  title = EXCLUDED.title,
  stem_latex = EXCLUDED.stem_latex,
  student_wrong_latex = EXCLUDED.student_wrong_latex,
  analysis_latex = EXCLUDED.analysis_latex,
  figure_svg = EXCLUDED.figure_svg,
  figure_image_key = EXCLUDED.figure_image_key,
  figure_mode = EXCLUDED.figure_mode,
  topic_ids = EXCLUDED.topic_ids,
  favorite = EXCLUDED.favorite,
  mastered = EXCLUDED.mastered,
  corrections = EXCLUDED.corrections,
  similar_items = EXCLUDED.similar_items,
  attempt_count = EXCLUDED.attempt_count,
  history_result_ids = EXCLUDED.history_result_ids,
  normalized_text = EXCLUDED.normalized_text,
  embedding = CASE
    WHEN $25::boolean THEN mistakes.embedding
    ELSE EXCLUDED.embedding
  END,
  embedding_space = CASE
    WHEN $25::boolean THEN mistakes.embedding_space
    ELSE EXCLUDED.embedding_space
  END,
  updated_at = EXCLUDED.updated_at
RETURNING
  id, owner_id, question_result_id, paper_question_id, question_id, title,
  stem_latex, student_wrong_latex, analysis_latex, figure_svg, figure_image_key,
  figure_mode, topic_ids, favorite, mastered, corrections, similar_items,
  attempt_count, history_result_ids, normalized_text,
  (embedding IS NOT NULL)::boolean AS has_embedding,
  embedding_space, created_at, updated_at;

-- name: DeleteMistakeByID :exec
DELETE FROM mistakes
WHERE id = $1;

-- name: CountFigureKeyReferences :one
SELECT (
  CASE WHEN (
    EXISTS (SELECT 1 FROM questions q WHERE q.figure_image_key = sqlc.arg(fig_key)::text)
    OR EXISTS (
      SELECT 1 FROM questions q
      WHERE (jsonb_typeof(q.structured_options) = 'array' AND q.structured_options @> jsonb_build_array(jsonb_build_object('figureImageKey', sqlc.arg(fig_key)::text)))
         OR (jsonb_typeof(q.parts) = 'array' AND (
           q.parts @> jsonb_build_array(jsonb_build_object('figureImageKey', sqlc.arg(fig_key)::text))
           OR q.parts @> jsonb_build_array(jsonb_build_object('structuredOptions', jsonb_build_array(jsonb_build_object('figureImageKey', sqlc.arg(fig_key)::text))))
         ))
    )
    OR EXISTS (SELECT 1 FROM mistakes m WHERE m.figure_image_key = sqlc.arg(fig_key)::text)
    OR EXISTS (SELECT 1 FROM spatial_regions sr WHERE sr.crop_image_key = sqlc.arg(fig_key)::text)
  ) THEN 1 ELSE 0 END
)::bigint;
