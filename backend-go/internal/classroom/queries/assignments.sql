-- name: ListAssignmentSummaries :many
SELECT
  a.id,
  a.owner_id,
  a.class_id,
  a.batch_id,
  a.title,
  a.description,
  a.attachments,
  a.due_at,
  a.allow_resubmit,
  a.status,
  a.created_at,
  a.updated_at,
  COALESCE(jsonb_array_length(a.question_snapshot), 0)::int AS question_snapshot_count,
  COALESCE(c.name, '')::text AS class_name,
  COALESCE(b.show_answers, false)::boolean AS show_answers,
  b.paper_id,
  COALESCE(p.id IS NOT NULL AND p.source_kind = 'draft' AND jsonb_array_length(p.source_files) = 0, false)::boolean AS is_auto_draft_paper,
  ((SELECT count(*) FROM memberships m2 WHERE m2.class_id = a.class_id)
    + count(h.id) FILTER (WHERE m.id IS NULL))::bigint AS student_count,
  count(h.id)::bigint AS submitted_count,
  (count(*) FILTER (WHERE h.state = 'grading' AND s.status IS DISTINCT FROM 'failed'))::bigint AS grading_count,
  (count(*) FILTER (WHERE h.state IN ('graded', 'returned')))::bigint AS graded_count,
  (count(*) FILTER (WHERE COALESCE(s.needs_review_count, 0) > 0))::bigint AS needs_review_count,
  (count(*) FILTER (WHERE h.state = 'returned'))::bigint AS returned_count
FROM assignments a
LEFT JOIN classes c ON c.id = a.class_id AND (sqlc.arg(owner_id)::text = '' OR c.owner_id = sqlc.arg(owner_id))
LEFT JOIN batches b ON b.id = a.batch_id AND (sqlc.arg(owner_id)::text = '' OR b.owner_id = sqlc.arg(owner_id))
LEFT JOIN papers p ON p.id = b.paper_id
LEFT JOIN assignment_submissions h ON h.assignment_id = a.id
LEFT JOIN memberships m ON m.class_id = a.class_id AND m.student_id = h.student_id
LEFT JOIN submissions s ON s.id = h.submission_id AND s.batch_id = a.batch_id
WHERE (sqlc.arg(owner_id)::text = '' OR a.owner_id = sqlc.arg(owner_id))
  AND (sqlc.arg(class_id)::text = '' OR a.class_id = sqlc.arg(class_id))
  AND (sqlc.arg(batch_id)::text = '' OR a.batch_id = sqlc.arg(batch_id))
GROUP BY a.id, c.id, b.id, p.id
ORDER BY a.created_at DESC, a.id COLLATE "C" ASC;

-- name: GetAssignmentByID :one
SELECT id, owner_id, class_id, batch_id, title, description, attachments, due_at, allow_resubmit, status, created_at, updated_at, question_snapshot, question_snapshot_figure_keys
FROM assignments
WHERE id = $1;

-- name: LockAssignmentByID :one
SELECT id, owner_id, class_id, batch_id, title, description, attachments, due_at, allow_resubmit, status, created_at, updated_at, question_snapshot, question_snapshot_figure_keys
FROM assignments
WHERE id = $1
FOR UPDATE;

-- name: ListAssignmentsByBatchIDs :many
SELECT id, owner_id, class_id, batch_id, title, description, attachments, due_at, allow_resubmit, status, created_at, updated_at, question_snapshot, question_snapshot_figure_keys
FROM assignments
WHERE batch_id = ANY($1::text[]);

-- name: InsertAssignment :one
INSERT INTO assignments (
  id, owner_id, class_id, batch_id, title, description, attachments,
  due_at, allow_resubmit, status, created_at, updated_at, question_snapshot, question_snapshot_figure_keys
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12, $13, $14
)
RETURNING id, owner_id, class_id, batch_id, title, description, attachments, due_at, allow_resubmit, status, created_at, updated_at, question_snapshot, question_snapshot_figure_keys;

-- name: UpdateAssignment :one
UPDATE assignments
SET
  title = $2,
  description = $3,
  due_at = $4,
  allow_resubmit = $5,
  status = $6,
  updated_at = $7
WHERE id = $1
RETURNING id, owner_id, class_id, batch_id, title, description, attachments, due_at, allow_resubmit, status, created_at, updated_at, question_snapshot, question_snapshot_figure_keys;

-- name: ListAssignmentSubmissionsByAssignment :many
SELECT id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at
FROM assignment_submissions
WHERE assignment_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: GetAssignmentSubmissionByStudent :one
SELECT id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at
FROM assignment_submissions
WHERE assignment_id = $1 AND student_id = $2;

-- name: LockAssignmentSubmissionByID :one
SELECT id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at
FROM assignment_submissions
WHERE id = $1
FOR UPDATE;

-- name: ListStudentAssignmentSubmissions :many
SELECT id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at
FROM assignment_submissions
WHERE student_id = $1 AND assignment_id = ANY($2::text[]);

-- name: UpsertAssignmentSubmission :one
INSERT INTO assignment_submissions (
  id, assignment_id, student_id, submission_id, files, note, revision,
  state, teacher_note, submitted_at, returned_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12
)
ON CONFLICT (id) DO UPDATE SET
  submission_id = EXCLUDED.submission_id,
  files = EXCLUDED.files,
  note = EXCLUDED.note,
  revision = EXCLUDED.revision,
  state = EXCLUDED.state,
  teacher_note = EXCLUDED.teacher_note,
  submitted_at = EXCLUDED.submitted_at,
  returned_at = EXCLUDED.returned_at,
  updated_at = EXCLUDED.updated_at
RETURNING id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at;

-- name: ListStudentAssignments :many
SELECT
  a.id,
  a.class_id,
  c.name AS class_name,
  a.title,
  a.description,
  a.due_at,
  a.allow_resubmit,
  a.status,
  jsonb_array_length(a.attachments)::int AS attachment_count,
  a.created_at,
  COALESCE(h.state, 'not_submitted')::text AS state,
  COALESCE(h.revision, 0)::int AS revision,
  COALESCE(jsonb_array_length(h.files), 0)::int AS file_count,
  h.submitted_at,
  s.total_score,
  s.max_score,
  COALESCE(b.published, false)::boolean AS is_published_returned,
  h.returned_at,
  COALESCE(h.teacher_note, '')::text AS raw_teacher_note
FROM memberships m
JOIN classes c ON c.id = m.class_id
JOIN assignments a ON a.class_id = c.id
LEFT JOIN assignment_submissions h ON h.assignment_id = a.id AND h.student_id = m.student_id
LEFT JOIN batches b ON b.id = a.batch_id AND h.state = 'returned' AND b.published
LEFT JOIN submissions s ON s.id = h.submission_id AND s.batch_id = b.id AND s.student_id = m.student_id
WHERE m.student_id = $1;

-- name: GetBatchByID :one
SELECT
  id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files,
  instructions, published, show_answers, ai_summary, prompt_template_id,
  high_res, solve_before_grade, draft_standard, recheck_mode, created_at
FROM batches
WHERE id = $1;

-- name: LockBatchByID :one
SELECT
  id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files,
  instructions, published, show_answers, ai_summary, prompt_template_id,
  high_res, solve_before_grade, draft_standard, recheck_mode, created_at
FROM batches
WHERE id = $1
FOR UPDATE;

-- name: ListBatchesByIDs :many
SELECT
  id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files,
  instructions, published, show_answers, ai_summary, prompt_template_id,
  high_res, solve_before_grade, draft_standard, recheck_mode, created_at
FROM batches
WHERE id = ANY($1::text[]);

-- name: ListClassBatches :many
SELECT
  id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files,
  instructions, published, show_answers, ai_summary, prompt_template_id,
  high_res, solve_before_grade, draft_standard, recheck_mode, created_at
FROM batches
WHERE owner_id = $1 AND class_id = $2
ORDER BY created_at DESC, id COLLATE "C" ASC;

-- name: InsertBatch :one
INSERT INTO batches (
  id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files,
  instructions, published, show_answers, prompt_template_id, high_res,
  solve_before_grade, recheck_mode, created_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8,
  $9, $10, $11, $12, $13,
  $14, $15, $16
)
RETURNING
  id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files,
  instructions, published, show_answers, ai_summary, prompt_template_id,
  high_res, solve_before_grade, draft_standard, recheck_mode, created_at;

-- name: UpdateBatchTitleAndShowAnswers :exec
UPDATE batches
SET title = $2, show_answers = $3
WHERE id = $1;

-- name: SetBatchPublished :exec
UPDATE batches
SET published = true
WHERE id = $1;

-- name: DeleteBatchByID :exec
DELETE FROM batches
WHERE id = $1;

-- name: CountOtherBatchesUsingPaper :one
SELECT count(*)::bigint
FROM batches
WHERE paper_id = $1 AND id <> $2;

-- name: GetPromptTemplateByID :one
SELECT id, owner_id, scope
FROM prompt_templates
WHERE id = $1;

-- name: LockPromptTemplateByID :one
SELECT id, owner_id, scope
FROM prompt_templates
WHERE id = $1
FOR UPDATE;
