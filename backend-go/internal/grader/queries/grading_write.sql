-- name: UpdateSubmissionClaim :one
UPDATE submissions
SET processing_token = $2, status = 'grading', error = NULL, updated_at = $3
WHERE id = $1
RETURNING id, batch_id, student_id, label, source_files, page_count, status, progress_text, error,
          total_score, max_score, needs_review_count, export_key, export_detailed_key,
          processing_token, grading_run_id, rendered_page_set_id, answer_sheet_warning,
          created_at, updated_at;

-- name: UpdateSubmissionState :one
UPDATE submissions
SET status = $2,
    progress_text = $3,
    error = $4,
    page_count = $5,
    rendered_page_set_id = $6,
    processing_token = $7,
    updated_at = $8
WHERE id = $1
RETURNING id, batch_id, student_id, label, source_files, page_count, status, progress_text, error,
          total_score, max_score, needs_review_count, export_key, export_detailed_key,
          processing_token, grading_run_id, rendered_page_set_id, answer_sheet_warning,
          created_at, updated_at;

-- name: UpdateSubmissionTotals :one
UPDATE submissions
SET status = $2,
    progress_text = $3,
    error = $4,
    total_score = $5,
    max_score = $6,
    needs_review_count = $7,
    export_key = NULL,
    export_detailed_key = NULL,
    answer_sheet_warning = $8,
    updated_at = $9
WHERE id = $1
RETURNING id, batch_id, student_id, label, source_files, page_count, status, progress_text, error,
          total_score, max_score, needs_review_count, export_key, export_detailed_key,
          processing_token, grading_run_id, rendered_page_set_id, answer_sheet_warning,
          created_at, updated_at;

-- name: UpdateBatchDraftStandard :exec
UPDATE batches
SET draft_standard = $2
WHERE id = $1;

-- name: UpdateBatchAISummary :one
UPDATE batches
SET ai_summary = $2
WHERE id = $1
RETURNING id, ai_summary;

-- name: UpdateBatchPaperID :exec
UPDATE batches
SET paper_id = $2
WHERE id = $1;

-- name: InsertDraftPaper :exec
INSERT INTO papers (
  id, owner_id, title, subject, source_files, answer_files, page_count, status,
  progress_text, error, full_latex, prompt_template_id, source_kind, created_at, updated_at
) VALUES (
  $1, $2, $3, '', '[]'::jsonb, '[]'::jsonb, 0, 'done',
  $4, NULL, '', NULL, 'draft', $5, $5
);

-- name: UpdatePaperFullLatex :exec
UPDATE papers
SET full_latex = $2, updated_at = $3
WHERE id = $1;

-- name: InsertPoolQuestion :exec
INSERT INTO questions (
  id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
  options_json, structured_options, option_layout, parts, answer_latex, analysis_latex,
  answer_source, figure_kind, diagram_spec, figure_svg, figure_tikz, figure_caption,
  figure_image_key, figure_mode, knowledge_points, rubric, content_fingerprint,
  variant_of_id, usage_count, normalized_text, embedding, embedding_space,
  created_at, updated_at
) VALUES (
  $1, $2, $3, '', $4, $5, $6,
  '[]'::jsonb, '[]'::jsonb, 'auto', '[]'::jsonb, $7, $8,
  $9, 'none', NULL, NULL, NULL, NULL,
  NULL, 'auto', '[]'::jsonb, $10, $11,
  NULL, 1, $12, CASE WHEN $13::text = '' THEN NULL ELSE $13::vector END, $14,
  $15, $15
);

-- name: UpgradeIncompletePoolQuestion :exec
UPDATE questions
SET pool_status = 'candidate',
    stem_latex = $2,
    content_fingerprint = $3,
    normalized_text = $4,
    embedding = CASE WHEN $5::text = '' THEN NULL ELSE $5::vector END,
    embedding_space = $6,
    updated_at = $7
WHERE id = $1;

-- name: InsertPaperItem :exec
INSERT INTO paper_items (
  id, paper_id, question_id, owner_id, order_index, no, max_score,
  part_scores_override, rubric_override, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  NULL, NULL, $8, $8
);

-- name: InsertPaperQuestion :exec
INSERT INTO paper_questions (
  id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
  stem_latex, options_json, structured_options, option_layout, parts,
  answer_latex, analysis_latex, answer_source, figure_kind, diagram_spec,
  figure_svg, figure_tikz, figure_caption, figure_image_key, figure_mode,
  knowledge_points, rubric, normalized_text, embedding, embedding_space,
  created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8,
  $9, '[]'::jsonb, '[]'::jsonb, 'auto', '[]'::jsonb,
  $10, $11, $12, 'none', NULL,
  NULL, NULL, NULL, NULL, 'auto',
  '[]'::jsonb, $13, $14, CASE WHEN $15::text = '' THEN NULL ELSE $15::vector END, $16,
  $17, $17
);

-- name: UpgradePaperQuestionStem :exec
UPDATE paper_questions
SET stem_latex = $2,
    normalized_text = $3,
    embedding = CASE WHEN $4::text = '' THEN NULL ELSE $4::vector END,
    embedding_space = $5,
    updated_at = $6
WHERE id = $1;

-- name: UpsertQuestionResult :one
INSERT INTO question_results (
  id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no,
  page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex,
  selected_option, answer_regions, answer_slice_key, part_results, comment,
  wrong_excerpt_latex, student_steps, step_scores, step_scores_overridden, error_tag,
  teacher_overridden, ai_meta, regrade_options, recheck, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12, $13, $14, $15,
  $16, $17, $18, $19, $20,
  $21, $22, $23, $24, $25,
  $26, $27, $28, $29, $30
)
ON CONFLICT (id) DO UPDATE SET
  paper_question_id = EXCLUDED.paper_question_id,
  question_id = EXCLUDED.question_id,
  paper_item_id = EXCLUDED.paper_item_id,
  order_index = EXCLUDED.order_index,
  question_no = EXCLUDED.question_no,
  page = EXCLUDED.page,
  pages = EXCLUDED.pages,
  anchor_y = EXCLUDED.anchor_y,
  verdict = EXCLUDED.verdict,
  score = EXCLUDED.score,
  max_score = EXCLUDED.max_score,
  status = EXCLUDED.status,
  student_answer_latex = EXCLUDED.student_answer_latex,
  selected_option = EXCLUDED.selected_option,
  answer_regions = EXCLUDED.answer_regions,
  answer_slice_key = EXCLUDED.answer_slice_key,
  part_results = EXCLUDED.part_results,
  comment = EXCLUDED.comment,
  wrong_excerpt_latex = EXCLUDED.wrong_excerpt_latex,
  student_steps = EXCLUDED.student_steps,
  step_scores = EXCLUDED.step_scores,
  step_scores_overridden = EXCLUDED.step_scores_overridden,
  error_tag = EXCLUDED.error_tag,
  teacher_overridden = EXCLUDED.teacher_overridden,
  ai_meta = EXCLUDED.ai_meta,
  regrade_options = EXCLUDED.regrade_options,
  recheck = EXCLUDED.recheck,
  updated_at = EXCLUDED.updated_at
RETURNING id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no,
          page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex,
          selected_option, answer_regions, answer_slice_key, part_results, comment,
          wrong_excerpt_latex, student_steps, step_scores, step_scores_overridden, error_tag,
          teacher_overridden, ai_meta, regrade_options, recheck, updated_at;

-- name: DeleteQuestionResultByID :exec
DELETE FROM question_results WHERE id = $1;

-- name: UpdateQuestionResultGuardrail :one
UPDATE question_results
SET answer_regions = $2, ai_meta = $3, updated_at = $4
WHERE id = $1
RETURNING id, submission_id, status;

-- name: FailQuestionResultRegrade :one
UPDATE question_results
SET status = 'needs_review', regrade_options = NULL, comment = $2, updated_at = $3
WHERE id = $1
RETURNING id, submission_id, status;

-- name: UpdateAssignmentSubmissionGraded :exec
UPDATE assignment_submissions
SET state = 'graded', updated_at = $2
WHERE id = $1 AND state = 'grading';

-- name: UpsertMistake :one
INSERT INTO mistakes (
  id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
  student_wrong_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, similar_items, attempt_count, history_result_ids,
  normalized_text, embedding, embedding_space, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12, $13,
  $14, $15, $16, $17, $18, $19,
  $20, CASE WHEN $21::text = '' THEN NULL ELSE $21::vector END, $22, $23, $24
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
  embedding = CASE WHEN $25::boolean THEN mistakes.embedding ELSE EXCLUDED.embedding END,
  embedding_space = CASE WHEN $25::boolean THEN mistakes.embedding_space ELSE EXCLUDED.embedding_space END,
  updated_at = EXCLUDED.updated_at
RETURNING id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
          student_wrong_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, topic_ids,
          favorite, mastered, corrections, similar_items, attempt_count, history_result_ids,
          normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
          created_at, updated_at;

-- name: DeleteMistakeByID :exec
DELETE FROM mistakes WHERE id = $1;

-- name: UpdateMistakeCorrections :one
UPDATE mistakes
SET corrections = $2, updated_at = $3
WHERE id = $1
RETURNING id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
          student_wrong_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, topic_ids,
          favorite, mastered, corrections, similar_items, attempt_count, history_result_ids,
          normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
          created_at, updated_at;

-- name: UpdateMistakeSimilarItems :exec
UPDATE mistakes
SET similar_items = $2, updated_at = $3
WHERE id = $1;

-- name: UpdateMistakeVector :one
UPDATE mistakes
SET normalized_text = $2,
    embedding = $3::vector,
    embedding_space = $4,
    updated_at = $5
WHERE id = $1
RETURNING id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex,
          student_wrong_latex, analysis_latex, figure_svg, figure_image_key, figure_mode, topic_ids,
          favorite, mastered, corrections, similar_items, attempt_count, history_result_ids,
          normalized_text, (embedding IS NOT NULL)::boolean AS has_embedding, embedding_space,
          created_at, updated_at;

-- name: ListDocumentPagesByOwnerSet :many
SELECT id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no,
       printed_page_label, width_px, height_px, rotation_deg, pdf_matrix,
       full_image_key, preview_image_key, created_at
FROM document_pages
WHERE owner_type = $1 AND owner_id = $2 AND page_set_id = $3
ORDER BY page_index ASC;

-- name: UpsertDocumentPage :one
INSERT INTO document_pages (
  id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no,
  printed_page_label, width_px, height_px, rotation_deg, pdf_matrix,
  full_image_key, preview_image_key, created_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12,
  $13, $14, $15
)
ON CONFLICT (owner_type, owner_id, page_set_id, page_index) DO UPDATE SET
  source_file_index = EXCLUDED.source_file_index,
  source_page_no = EXCLUDED.source_page_no,
  printed_page_label = EXCLUDED.printed_page_label,
  width_px = EXCLUDED.width_px,
  height_px = EXCLUDED.height_px,
  rotation_deg = EXCLUDED.rotation_deg,
  pdf_matrix = EXCLUDED.pdf_matrix,
  full_image_key = EXCLUDED.full_image_key,
  preview_image_key = EXCLUDED.preview_image_key
RETURNING id, page_index;

-- name: DeleteDocumentPageByID :exec
DELETE FROM document_pages WHERE id = $1;

-- name: ListSpatialRegionsByTargetID :many
SELECT id, document_page_id, target_type, target_id, sub_key, bbox_norm, raw_reported_page,
       crop_image_key, crop_mode, origin, verification_status, verification_note,
       created_at, updated_at
FROM spatial_regions
WHERE target_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: UpsertSpatialRegion :one
INSERT INTO spatial_regions (
  id, document_page_id, target_type, target_id, sub_key, bbox_norm, raw_reported_page,
  crop_image_key, crop_mode, origin, verification_status, verification_note,
  created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12,
  $13, $14
)
ON CONFLICT (id) DO UPDATE SET
  document_page_id = EXCLUDED.document_page_id,
  bbox_norm = EXCLUDED.bbox_norm,
  raw_reported_page = EXCLUDED.raw_reported_page,
  crop_image_key = EXCLUDED.crop_image_key,
  crop_mode = EXCLUDED.crop_mode,
  origin = EXCLUDED.origin,
  verification_status = EXCLUDED.verification_status,
  verification_note = EXCLUDED.verification_note,
  updated_at = EXCLUDED.updated_at
RETURNING id;

-- name: DeleteSpatialRegionByID :exec
DELETE FROM spatial_regions WHERE id = $1;
