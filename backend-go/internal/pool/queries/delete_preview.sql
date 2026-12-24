-- name: BatchQuestionsForDeletePreview :many
SELECT id, owner_id, stem_latex
FROM questions
WHERE id = ANY($1::text[]);

-- name: BatchPaperItemsByQuestionIDs :many
SELECT id, paper_id, question_id, owner_id, no, order_index, created_at
FROM paper_items
WHERE question_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: BatchPaperQuestionsByQuestionIDs :many
SELECT id, paper_id, question_id, owner_id, no, order_index, created_at
FROM paper_questions
WHERE question_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: BatchResultQuestionIDs :many
SELECT DISTINCT question_id::text AS question_id
FROM question_results
WHERE question_id = ANY($1::text[]);

-- name: BatchMistakeQuestionIDs :many
SELECT DISTINCT question_id::text AS question_id
FROM mistakes
WHERE question_id = ANY($1::text[]);

-- name: BatchResultPaperItemIDs :many
SELECT DISTINCT paper_item_id::text AS paper_item_id
FROM question_results
WHERE paper_item_id = ANY($1::text[]);

-- name: BatchResultPaperQuestionIDs :many
SELECT DISTINCT paper_question_id::text AS paper_question_id
FROM question_results
WHERE paper_question_id = ANY($1::text[]);

-- name: BatchMistakePaperQuestionIDs :many
SELECT DISTINCT paper_question_id::text AS paper_question_id
FROM mistakes
WHERE paper_question_id = ANY($1::text[]);

-- name: BatchPapersByIDs :many
SELECT id, owner_id, title, status
FROM papers
WHERE id = ANY($1::text[]);

-- name: BatchBatchesByPaperIDs :many
SELECT id, paper_id, title, published
FROM batches
WHERE paper_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: BatchAssignmentsByBatchIDs :many
SELECT id, batch_id, title, status
FROM assignments
WHERE batch_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: BatchSubmissionsByBatchIDs :many
SELECT DISTINCT batch_id, status
FROM submissions
WHERE batch_id = ANY($1::text[]);

-- name: ListSubmissionIDsByBatchIDs :many
SELECT id
FROM submissions
WHERE batch_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: BatchAssignmentSubsByAssignmentIDs :many
SELECT DISTINCT assignment_id, state
FROM assignment_submissions
WHERE assignment_id = ANY($1::text[]);

-- name: LockBatchesByIDs :many
SELECT id, paper_id, title, published
FROM batches
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockPapersByIDs :many
SELECT id, owner_id, title, status, updated_at
FROM papers
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockAssignmentsByIDs :many
SELECT id, batch_id, title, status
FROM assignments
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockSubmissionsByIDs :many
SELECT id, batch_id, status
FROM submissions
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockPaperItemByID :one
SELECT id, paper_id, question_id, owner_id, order_index, no, max_score, part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE id = $1
FOR UPDATE;

-- name: GetPaperItemByID :one
SELECT id, paper_id, question_id, owner_id, order_index, no, max_score, part_scores_override, rubric_override, created_at, updated_at
FROM paper_items
WHERE id = $1;

-- name: LockPaperItemsByPaperIDs :many
SELECT id, paper_id, question_id, order_index, updated_at
FROM paper_items
WHERE paper_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockPaperQuestionsByPaperIDs :many
SELECT id, paper_id, question_id, order_index, figure_image_key, structured_options, parts, updated_at
FROM paper_questions
WHERE paper_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: LockPaperQuestionByID :one
SELECT id, paper_id, owner_id, question_id, order_index, no, updated_at
FROM paper_questions
WHERE id = $1
FOR UPDATE;

-- name: FindPaperQuestionByPaperAndNo :many
SELECT id, paper_id, owner_id, question_id, order_index, no, updated_at
FROM paper_questions
WHERE paper_id = $1 AND no = $2
ORDER BY id COLLATE "C" ASC;

-- name: HasQuestionDirectHistory :one
SELECT
  EXISTS (SELECT 1 FROM paper_items pi WHERE pi.question_id = sqlc.arg(question_id)::text) AS has_items,
  EXISTS (SELECT 1 FROM paper_questions pq WHERE pq.question_id = sqlc.arg(question_id)::text) AS has_pqs,
  EXISTS (SELECT 1 FROM question_results qr WHERE qr.question_id = sqlc.arg(question_id)::text) AS has_results,
  EXISTS (SELECT 1 FROM mistakes m WHERE m.question_id = sqlc.arg(question_id)::text) AS has_mistakes;

-- name: HasPositionHistory :one
SELECT
  EXISTS (
    SELECT 1 FROM question_results qr
    WHERE (cardinality(sqlc.arg(item_ids)::text[]) > 0 AND qr.paper_item_id = ANY(sqlc.arg(item_ids)::text[]))
       OR (cardinality(sqlc.arg(pq_ids)::text[]) > 0 AND qr.paper_question_id = ANY(sqlc.arg(pq_ids)::text[]))
  ) AS has_results,
  EXISTS (
    SELECT 1 FROM mistakes m
    WHERE cardinality(sqlc.arg(pq_ids)::text[]) > 0 AND m.paper_question_id = ANY(sqlc.arg(pq_ids)::text[])
  ) AS has_mistakes;

-- name: HasAssignmentSubStates :one
SELECT
  EXISTS (
    SELECT 1 FROM assignment_submissions a1
    WHERE a1.assignment_id = sqlc.arg(assignment_id)::text AND a1.state IN ('submitted', 'grading')
  ) AS has_active,
  EXISTS (
    SELECT 1 FROM assignment_submissions a2
    WHERE a2.assignment_id = sqlc.arg(assignment_id)::text
  ) AS has_any;

-- name: DeletePaperItemsByIDs :exec
DELETE FROM paper_items WHERE id = ANY($1::text[]);

-- name: DeletePaperQuestionsByIDs :exec
DELETE FROM paper_questions WHERE id = ANY($1::text[]);

-- name: DeleteQuestionByID :exec
DELETE FROM questions WHERE id = $1;

-- name: UpdatePaperQuestionOrderIndex :exec
UPDATE paper_questions
SET order_index = $2, updated_at = $3
WHERE id = $1;

-- name: UpdatePaperItemOrderIndex :exec
UPDATE paper_items
SET order_index = $2, updated_at = $3
WHERE id = $1;

-- name: ListRemainingPaperQuestionsOrder :many
SELECT id, order_index, updated_at
FROM paper_questions
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;

-- name: ListRemainingPaperItemsOrder :many
SELECT id, order_index, updated_at
FROM paper_items
WHERE paper_id = $1
ORDER BY order_index ASC, id COLLATE "C" ASC;
