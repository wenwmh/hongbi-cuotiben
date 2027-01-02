-- name: GetBatchByID :one
SELECT
  id, owner_id, title, class_id, paper_id, published, show_answers,
  draft_standard, created_at
FROM batches
WHERE id = $1;

-- name: ListDoneSubmissionsByBatchID :many
SELECT
  id, batch_id, student_id, label, page_count, status,
  total_score, max_score, needs_review_count,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at
FROM submissions
WHERE batch_id = $1
  AND status = 'done'
ORDER BY created_at ASC, label ASC, id ASC;

-- name: ListQuestionResultsBySubmissionIDs :many
SELECT
  id, submission_id, paper_question_id, question_id, paper_item_id,
  order_index, question_no, page, pages, anchor_y, verdict, score, max_score,
  status, student_answer_latex, selected_option, answer_regions,
  answer_slice_key, part_results, comment, wrong_excerpt_latex,
  student_steps, step_scores, step_scores_overridden, error_tag,
  teacher_overridden, review_hold, recheck, updated_at
FROM question_results
WHERE submission_id = ANY($1::text[])
ORDER BY submission_id ASC, order_index ASC, id ASC;

-- name: ListMistakesByOwnerAndResultOrQuestionIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, attempt_count, history_result_ids,
  created_at, updated_at
FROM mistakes
WHERE owner_id = $1
  AND (
    question_result_id = ANY($2::text[])
    OR history_result_ids ?| $2::text[]
    OR question_id = ANY($3::text[])
  );

-- name: ListSubmissionsByIDs :many
SELECT
  id, batch_id, student_id, label, page_count, status,
  total_score, max_score, needs_review_count,
  COALESCE(grading_anomalies, '[]'::jsonb) AS grading_anomalies,
  created_at, updated_at
FROM submissions
WHERE id = ANY($1::text[]);

-- name: ListBatchesByIDs :many
SELECT
  id, owner_id, title, class_id, paper_id, published, show_answers,
  draft_standard, created_at
FROM batches
WHERE id = ANY($1::text[]);
