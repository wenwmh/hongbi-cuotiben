-- name: GetSubmissionByID :one
SELECT *
FROM submissions
WHERE id = $1;

-- name: LockSubmissionByID :one
SELECT *
FROM submissions
WHERE id = $1
FOR UPDATE;

-- name: ListSubmissionsByBatchID :many
SELECT *
FROM submissions
WHERE batch_id = $1
ORDER BY created_at ASC, label ASC, id COLLATE "C" ASC;

-- name: ListSubmissionsByBatchIDAndStatus :many
SELECT *
FROM submissions
WHERE batch_id = $1 AND status = $2
ORDER BY created_at ASC, id COLLATE "C" ASC;

-- name: LockSubmissionsByBatchID :many
SELECT *
FROM submissions
WHERE batch_id = $1
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: GetSubmissionByBatchAndRequestID :one
SELECT *
FROM submissions
WHERE batch_id = $1 AND request_id = $2
LIMIT 1;

-- name: InsertSubmission :one
INSERT INTO submissions (
  id, batch_id, student_id, label, source_files, page_count,
  status, progress_text, error, total_score, max_score, needs_review_count,
  export_key, export_detailed_key, request_id, request_fingerprint,
  processing_token, grading_run_id, rendered_page_set_id, source_revision,
  answer_sheet_warning, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11, $12,
  $13, $14, $15, $16,
  $17, $18, $19, $20,
  $21, $22, $23
)
RETURNING *;

-- name: UpdateSubmissionForRun :one
UPDATE submissions
SET
  label = $2,
  source_files = $3,
  source_revision = $4,
  status = 'queued',
  grading_run_id = $5,
  processing_token = NULL,
  export_key = NULL,
  export_detailed_key = NULL,
  error = NULL,
  progress_text = '',
  updated_at = $6
WHERE id = $1
RETURNING *;

-- name: UpdateSubmissionRecompute :one
UPDATE submissions
SET
  total_score = $2,
  max_score = $3,
  needs_review_count = $4,
  export_key = NULL,
  export_detailed_key = NULL,
  updated_at = $5
WHERE id = $1
RETURNING *;

-- name: ClearSubmissionExports :exec
UPDATE submissions
SET
  export_key = NULL,
  export_detailed_key = NULL,
  updated_at = $2
WHERE id = $1;

-- name: SetSubmissionExportKey :exec
UPDATE submissions
SET export_key = $2
WHERE id = $1;

-- name: SetSubmissionExportDetailedKey :exec
UPDATE submissions
SET export_detailed_key = $2
WHERE id = $1;

-- name: ClearSubmissionAnswerSheetWarning :exec
UPDATE submissions
SET answer_sheet_warning = NULL, updated_at = $2
WHERE id = $1;

-- name: DeleteSubmissionByID :exec
DELETE FROM submissions
WHERE id = $1;

-- name: DeleteSubmissionAssetHashesBySubmissionID :exec
DELETE FROM submission_asset_hashes
WHERE submission_id = $1;

-- name: InsertSubmissionAssetHash :exec
INSERT INTO submission_asset_hashes (
  batch_id, submission_id, page_index, sha256, asset_key, created_at
) VALUES (
  $1, $2, $3, $4, $5, $6
)
ON CONFLICT (submission_id, page_index) DO UPDATE SET
  batch_id = EXCLUDED.batch_id,
  sha256 = EXCLUDED.sha256,
  asset_key = EXCLUDED.asset_key,
  created_at = EXCLUDED.created_at;

-- name: ListSubmissionAssetHashesByBatchID :many
SELECT
  h.submission_id,
  h.page_index,
  h.sha256,
  h.asset_key,
  s.student_id,
  s.label,
  COALESCE(NULLIF(BTRIM(s.label), ''), NULLIF(BTRIM(u.username), ''), '')::text AS student_name
FROM submission_asset_hashes h
JOIN submissions s ON s.id = h.submission_id
LEFT JOIN users u ON u.id = s.student_id
WHERE h.batch_id = $1 AND s.student_id IS NOT NULL
ORDER BY h.sha256 ASC, h.submission_id ASC, h.page_index ASC;

-- name: GetUserByID :one
SELECT id, username, role, disabled, prefs, created_at
FROM users
WHERE id = $1;

-- name: LockUserByID :one
SELECT id, username, role, disabled, prefs, created_at
FROM users
WHERE id = $1
FOR UPDATE;

-- name: LockUsersByIDs :many
SELECT id, username, role, disabled, prefs, created_at
FROM users
WHERE id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: GetClassByID :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE id = $1;

-- name: LockClassByID :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE id = $1
FOR UPDATE;

-- name: HasMembership :one
SELECT EXISTS (
  SELECT 1 FROM memberships
  WHERE class_id = $1 AND student_id = $2
)::boolean AS exists;

-- name: GetPromptTemplateByID :one
SELECT id, owner_id, scope
FROM prompt_templates
WHERE id = $1;

-- name: LockPromptTemplateByID :one
SELECT id, owner_id, scope
FROM prompt_templates
WHERE id = $1
FOR UPDATE;

-- name: GetProviderWithOwner :one
SELECT p.id, p.owner_id, p.shared, p.embedding_model, p.created_at, u.disabled AS owner_disabled, u.role AS owner_role
FROM providers p
JOIN users u ON u.id = p.owner_id
WHERE p.id = $1;

-- name: ListActiveSharedProviders :many
SELECT p.id, p.owner_id, p.embedding_model, p.created_at, u.role AS owner_role
FROM providers p
JOIN users u ON u.id = p.owner_id
WHERE p.shared = true AND u.disabled = false;

-- name: ListAssignmentsByBatchID :many
SELECT *
FROM assignments
WHERE batch_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: LockAssignmentsByBatchID :many
SELECT *
FROM assignments
WHERE batch_id = $1
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: ListAssignmentSubmissionsByAssignmentID :many
SELECT *
FROM assignment_submissions
WHERE assignment_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: ListAssignmentSubmissionsByAssignmentIDs :many
SELECT *
FROM assignment_submissions
WHERE assignment_id = ANY($1::text[])
ORDER BY id COLLATE "C" ASC;

-- name: ListAssignmentSubmissionsByAssignmentIDsAndStudent :many
SELECT *
FROM assignment_submissions
WHERE assignment_id = ANY($1::text[]) AND student_id = $2
ORDER BY id COLLATE "C" ASC;

-- name: GetAssignmentSubmissionByAssignmentAndStudent :one
SELECT *
FROM assignment_submissions
WHERE assignment_id = $1 AND student_id = $2
LIMIT 1;

-- name: GetAssignmentSubmissionBySubmissionID :one
SELECT *
FROM assignment_submissions
WHERE submission_id = $1
LIMIT 1;

-- name: LockAssignmentSubmissionByID :one
SELECT *
FROM assignment_submissions
WHERE id = $1
FOR UPDATE;

-- name: InsertAssignmentSubmission :one
INSERT INTO assignment_submissions (
  id, assignment_id, student_id, submission_id, files, note,
  revision, state, teacher_note, submitted_at, returned_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9, $10, $11, $12
)
RETURNING *;

-- name: ResetAssignmentSubmissionOnSubDelete :exec
UPDATE assignment_submissions
SET submission_id = NULL, state = 'submitted', returned_at = NULL, updated_at = $2
WHERE id = $1;
