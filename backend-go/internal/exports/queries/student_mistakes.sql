-- name: ListStudentMistakesByOwner :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, attempt_count, history_result_ids,
  created_at, updated_at
FROM mistakes
WHERE owner_id = $1
ORDER BY updated_at DESC, id ASC;

-- name: ListMistakesByQuestionResultIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, attempt_count, history_result_ids,
  created_at, updated_at
FROM mistakes
WHERE question_result_id = ANY($1::text[])
   OR history_result_ids ?| $1::text[];

-- name: ListMistakesByQuestionIDs :many
SELECT
  id, owner_id, question_result_id, paper_question_id, question_id,
  title, stem_latex, student_wrong_latex, analysis_latex,
  figure_svg, figure_image_key, figure_mode, topic_ids,
  favorite, mastered, corrections, attempt_count, history_result_ids,
  created_at, updated_at
FROM mistakes
WHERE question_id = ANY($1::text[]);

-- name: ListAssignmentsByBatchIDs :many
SELECT
  id, owner_id, class_id, batch_id, title, status
FROM assignments
WHERE batch_id = ANY($1::text[]);

-- name: ListAssignmentSubmissionsByStudent :many
SELECT
  id, assignment_id, student_id, submission_id, state, returned_at
FROM assignment_submissions
WHERE student_id = $1
  AND assignment_id = ANY($2::text[]);

-- name: ListStudentExportSources :many
SELECT s.id, b.show_answers
FROM submissions s
JOIN batches b ON b.id = s.batch_id
LEFT JOIN assignments a ON a.batch_id = b.id
WHERE s.student_id = $1::text AND s.id = ANY($2::text[]) AND b.published
  AND (b.class_id IS NULL OR EXISTS (
    SELECT 1 FROM memberships m WHERE m.class_id = b.class_id AND m.student_id = s.student_id
  ))
  AND (a.id IS NULL OR (a.class_id = b.class_id AND a.owner_id = b.owner_id AND EXISTS (
    SELECT 1 FROM assignment_submissions h
    WHERE h.assignment_id = a.id AND h.student_id = s.student_id
      AND h.submission_id = s.id AND h.state = 'returned'
  )))
ORDER BY s.id;
