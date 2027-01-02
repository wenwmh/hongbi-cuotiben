-- name: GetUserByID :one
SELECT id, username, display_name, role, disabled, prefs, created_at
FROM users
WHERE id = $1;

-- name: LockUserByID :one
SELECT id, username, display_name, role, disabled, prefs, created_at
FROM users
WHERE id = $1
FOR NO KEY UPDATE;

-- name: GetProviderByID :one
SELECT id, owner_id, name, api, base_url, model, thinking, embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
FROM providers
WHERE id = $1;

-- name: ListSharedProviders :many
SELECT p.id, p.owner_id, p.name, p.api, p.base_url, p.model, p.thinking, p.embedding_model,
       p.encrypted_key, p.shared, p.input_cost, p.output_cost, p.created_at, u.role AS creator_role
FROM providers p
JOIN users u ON u.id = p.owner_id
WHERE p.shared = true AND u.disabled = false
ORDER BY (CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END), p.created_at DESC, p.id COLLATE "C" ASC;

-- name: GetPromptTemplateByID :one
SELECT id, owner_id, scope, name, description, body, created_at, updated_at
FROM prompt_templates
WHERE id = $1;

-- name: GetBatchByID :one
SELECT id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files,
       instructions, published, show_answers, ai_summary, prompt_template_id, high_res,
       solve_before_grade, draft_standard, recheck_mode, request_id, request_fingerprint, created_at
FROM batches
WHERE id = $1;

-- name: LockBatchByID :one
SELECT id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files,
       instructions, published, show_answers, ai_summary, prompt_template_id, high_res,
       solve_before_grade, draft_standard, recheck_mode, request_id, request_fingerprint, created_at
FROM batches
WHERE id = $1
FOR UPDATE;

-- name: ListBatchesByIDs :many
SELECT id, owner_id, title, class_id, paper_id, provider_id, published, show_answers,
       draft_standard, created_at
FROM batches
WHERE id = ANY($1::text[]);

-- name: GetPaperByID :one
SELECT id, owner_id, title, subject, source_files, answer_files, page_count, status,
       progress_text, error, prompt_template_id, source_kind, created_at, updated_at
FROM papers
WHERE id = $1;

-- name: LockPaperByID :one
SELECT id, owner_id, title, subject, source_files, answer_files, page_count, status,
       progress_text, error, prompt_template_id, source_kind, created_at, updated_at
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: ListPapersByIDs :many
SELECT id, owner_id, title, source_kind, source_files
FROM papers
WHERE id = ANY($1::text[]);

-- name: GetSubmissionByID :one
SELECT id, batch_id, student_id, label, source_files, page_count, status, progress_text, error,
       total_score, max_score, needs_review_count, export_key, export_detailed_key, request_id,
       request_fingerprint, processing_token, grading_run_id, rendered_page_set_id, source_revision,
       answer_sheet_warning, created_at, updated_at
FROM submissions
WHERE id = $1;

-- name: LockSubmissionByID :one
SELECT id, batch_id, student_id, label, source_files, page_count, status, progress_text, error,
       total_score, max_score, needs_review_count, export_key, export_detailed_key, request_id,
       request_fingerprint, processing_token, grading_run_id, rendered_page_set_id, source_revision,
       answer_sheet_warning, created_at, updated_at
FROM submissions
WHERE id = $1
FOR UPDATE;

-- name: ListSubmissionsByBatchAndStatus :many
SELECT id, batch_id, student_id, label, source_files, page_count, status, progress_text, error,
       total_score, max_score, needs_review_count, export_key, export_detailed_key,
       processing_token, grading_run_id, rendered_page_set_id, created_at, updated_at
FROM submissions
WHERE batch_id = $1 AND status = $2
ORDER BY created_at ASC, id COLLATE "C" ASC;

-- name: ListSubmissionsByIDs :many
SELECT id, batch_id, student_id, label, status, created_at, updated_at
FROM submissions
WHERE id = ANY($1::text[]);

-- name: ListAnchorPrioritySubmissions :many
SELECT
  id,
  status,
  CASE
    WHEN page_count > 0 THEN page_count
    WHEN jsonb_typeof(source_files) = 'array' THEN jsonb_array_length(source_files)
    ELSE 0
  END::int AS page_count,
  (page_count = 0 AND jsonb_typeof(source_files) = 'array' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(source_files) e
    WHERE e->>'mime' = 'application/pdf'
  ))::boolean AS has_unrendered_pdf
FROM submissions
WHERE batch_id = $1 AND status <> 'failed'
ORDER BY created_at ASC, id COLLATE "C" ASC;

-- name: ListPaperQuestionsByPaperID :many
SELECT pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score, q.stem_latex,
       q.options_json, q.structured_options, q.option_layout,
       hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
       q.answer_latex, q.analysis_latex,
       q.answer_source, q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
       q.figure_image_key, q.figure_mode, q.knowledge_points,
       COALESCE(pi.rubric_override, q.rubric) AS rubric, q.normalized_text,
       (q.embedding IS NOT NULL)::boolean AS has_embedding, q.embedding_space,
       pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.paper_id = $1
ORDER BY pi.order_index ASC, pi.id COLLATE "C" ASC;

-- name: GetPaperQuestionByID :one
SELECT pi.id, pi.paper_id, pi.owner_id, pi.question_id, pi.order_index, pi.no, q.kind, pi.max_score, q.stem_latex,
       q.options_json, q.structured_options, q.option_layout,
       hongbi_apply_part_scores_override(q.parts, pi.part_scores_override)::jsonb AS parts,
       q.answer_latex, q.analysis_latex,
       q.answer_source, q.figure_kind, q.diagram_spec, q.figure_svg, q.figure_tikz, q.figure_caption,
       q.figure_image_key, q.figure_mode, q.knowledge_points,
       COALESCE(pi.rubric_override, q.rubric) AS rubric, q.normalized_text,
       (q.embedding IS NOT NULL)::boolean AS has_embedding, q.embedding_space,
       pi.created_at, GREATEST(pi.updated_at, q.updated_at)::timestamptz AS updated_at
FROM paper_items pi
JOIN questions q ON q.id = pi.question_id
WHERE pi.id = $1;

-- name: GetPaperItemByID :one
SELECT id, paper_id, question_id, owner_id, order_index, no, max_score,
       part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE id = $1;

-- name: GetQuestionByID :one
SELECT id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json,
       structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source,
       figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption, figure_image_key,
       figure_mode, knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
       created_at, updated_at
FROM questions
WHERE id = $1;

-- name: LockQuestionByID :one
SELECT id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json,
       structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source,
       figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption, figure_image_key,
       figure_mode, knowledge_points, rubric, content_fingerprint, variant_of_id, usage_count,
       normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
       created_at, updated_at
FROM questions
WHERE id = $1
FOR UPDATE;

-- name: GetQuestionResultByID :one
SELECT id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no,
       page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex,
       selected_option, answer_regions, answer_slice_key, part_results, comment,
       wrong_excerpt_latex, student_steps, step_scores, step_scores_overridden, error_tag,
       teacher_overridden, ai_meta, regrade_options, recheck, updated_at
FROM question_results
WHERE id = $1;

-- name: LockQuestionResultByID :one
SELECT id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no,
       page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex,
       selected_option, answer_regions, answer_slice_key, part_results, comment,
       wrong_excerpt_latex, student_steps, step_scores, step_scores_overridden, error_tag,
       teacher_overridden, ai_meta, regrade_options, recheck, updated_at
FROM question_results
WHERE id = $1
FOR UPDATE;

-- name: ListQuestionResultsBySubmissionID :many
SELECT id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no,
       page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex,
       selected_option, answer_regions, answer_slice_key, part_results, comment,
       wrong_excerpt_latex, student_steps, step_scores, step_scores_overridden, error_tag,
       teacher_overridden, ai_meta, regrade_options, recheck, updated_at
FROM question_results
WHERE submission_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: LockQuestionResultsBySubmissionID :many
SELECT id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no,
       page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex,
       selected_option, answer_regions, answer_slice_key, part_results, comment,
       wrong_excerpt_latex, student_steps, step_scores, step_scores_overridden, error_tag,
       teacher_overridden, ai_meta, regrade_options, recheck, updated_at
FROM question_results
WHERE submission_id = $1
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: ListQuestionResultsByIDs :many
SELECT id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no,
       page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex,
       selected_option, answer_regions, answer_slice_key, part_results, comment,
       wrong_excerpt_latex, student_steps, step_scores, step_scores_overridden, error_tag,
       teacher_overridden, ai_meta, regrade_options, recheck, updated_at
FROM question_results
WHERE id = ANY($1::text[]);

-- name: GetAssignmentSubmissionBySubmissionID :one
SELECT id, assignment_id, student_id, submission_id, files, note, revision, state,
       teacher_note, submitted_at, returned_at, updated_at
FROM assignment_submissions
WHERE submission_id = $1;

-- name: LockAssignmentSubmissionByID :one
SELECT id, assignment_id, student_id, submission_id, files, note, revision, state,
       teacher_note, submitted_at, returned_at, updated_at
FROM assignment_submissions
WHERE id = $1
FOR UPDATE;

-- name: ListAssignmentsByBatchIDs :many
SELECT id, owner_id, class_id, batch_id, title, status
FROM assignments
WHERE batch_id = ANY($1::text[]);

-- name: ListAssignmentSubmissionsByStudent :many
SELECT id, assignment_id, student_id, submission_id, state
FROM assignment_submissions
WHERE student_id = $1;

-- name: ListAssignmentSubmissionsByAssignmentAndStudent :many
SELECT id, assignment_id, student_id, submission_id, state
FROM assignment_submissions
WHERE assignment_id = ANY($1::text[]) AND student_id = $2;

-- name: GetClassByID :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE id = $1;

-- name: ListClassesByIDs :many
SELECT id, owner_id, name, code
FROM classes
WHERE id = ANY($1::text[]);

-- name: GetMistakeByID :one
SELECT id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
       student_wrong_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, topic_ids,
       favorite, mastered, corrections, similar_items, attempt_count, history_result_ids,
       normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
       created_at, updated_at
FROM mistakes
WHERE id = $1;

-- name: LockMistakeByID :one
SELECT id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
       student_wrong_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, topic_ids,
       favorite, mastered, corrections, similar_items, attempt_count, history_result_ids,
       normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
       created_at, updated_at
FROM mistakes
WHERE id = $1
FOR UPDATE;

-- name: ListMistakesByOwnerAndResultID :many
SELECT id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
       student_wrong_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, topic_ids,
       favorite, mastered, corrections, similar_items, attempt_count, history_result_ids,
       normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
       created_at, updated_at
FROM mistakes
WHERE owner_id = $1 AND question_result_id = $2
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByOwnerAndResultIDs :many
SELECT id, question_result_id
FROM mistakes
WHERE owner_id = $1 AND question_result_id = ANY($2::text[])
ORDER BY id COLLATE "C" ASC;

-- name: ListMistakesByOwnerAndQuestionID :many
SELECT id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
       student_wrong_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, topic_ids,
       favorite, mastered, corrections, similar_items, attempt_count, history_result_ids,
       normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
       created_at, updated_at
FROM mistakes
WHERE owner_id = $1 AND question_id = $2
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

-- name: IsAnswerSliceKeyReferenced :one
SELECT (
  EXISTS (SELECT 1 FROM question_results qr WHERE qr.answer_slice_key = $1)
  OR EXISTS (SELECT 1 FROM spatial_regions sr WHERE sr.crop_image_key = $1)
)::boolean AS referenced;
