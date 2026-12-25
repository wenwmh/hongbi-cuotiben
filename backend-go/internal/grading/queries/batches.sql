-- name: ListBatchFeedSummaries :many
SELECT
  b.id,
  b.owner_id,
  b.title,
  b.class_id,
  CASE
    WHEN p.id IS NOT NULL AND NOT (p.source_kind = 'draft' AND jsonb_array_length(p.source_files) = 0)
    THEN b.paper_id
    ELSE NULL
  END AS paper_id,
  CASE
    WHEN p.id IS NOT NULL AND NOT (p.source_kind = 'draft' AND jsonb_array_length(p.source_files) = 0)
    THEN p.title
    ELSE NULL
  END AS paper_title,
  b.created_at,
  b.published,
  count(s.id)::int AS total_count,
  count(*) FILTER (WHERE s.status IN ('queued', 'grading'))::int AS running_count,
  count(*) FILTER (WHERE s.status = 'done')::int AS done_count,
  count(*) FILTER (WHERE s.status = 'failed')::int AS failed_count,
  count(*) FILTER (WHERE s.needs_review_count > 0)::int AS needs_review_count
FROM batches b
LEFT JOIN papers p ON p.id = b.paper_id AND p.owner_id = b.owner_id
LEFT JOIN submissions s ON s.batch_id = b.id
WHERE ($1::text = '' OR b.owner_id = $1)
GROUP BY b.id, p.id
ORDER BY b.created_at DESC, b.id COLLATE "C" ASC;

-- name: ListBatchSummaries :many
SELECT
  b.id,
  b.owner_id,
  b.title,
  b.class_id,
  b.paper_id,
  b.provider_id,
  b.reference_text,
  b.reference_files,
  b.instructions,
  b.published,
  b.show_answers,
  b.ai_summary,
  b.prompt_template_id,
  b.high_res,
  b.solve_before_grade,
  b.draft_standard,
  b.recheck_mode,
  b.request_id,
  b.request_fingerprint,
  b.created_at,
  count(s.id)::int AS total_count,
  count(*) FILTER (WHERE s.status IN ('queued', 'grading'))::int AS running_count,
  count(*) FILTER (WHERE s.status = 'done')::int AS done_count,
  count(*) FILTER (WHERE s.status = 'failed')::int AS failed_count,
  count(*) FILTER (WHERE s.needs_review_count > 0)::int AS needs_review_count
FROM batches b
LEFT JOIN submissions s ON s.batch_id = b.id
WHERE ($1::text = '' OR b.owner_id = $1)
GROUP BY b.id
ORDER BY b.created_at DESC, b.id COLLATE "C" ASC;

-- name: GetBatchByID :one
SELECT *
FROM batches
WHERE id = $1;

-- name: LockBatchByID :one
SELECT *
FROM batches
WHERE id = $1
FOR UPDATE;

-- name: GetBatchByOwnerAndRequestID :one
SELECT *
FROM batches
WHERE owner_id = $1 AND request_id = $2
LIMIT 1;

-- name: ListBatchesByPaperID :many
SELECT id, owner_id, paper_id
FROM batches
WHERE paper_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: InsertBatch :one
INSERT INTO batches (
  id, owner_id, title, class_id, paper_id, provider_id,
  reference_text, reference_files, instructions,
  published, show_answers, ai_summary, prompt_template_id,
  high_res, solve_before_grade, draft_standard, recheck_mode,
  request_id, request_fingerprint, created_at
) VALUES (
  $1, $2, $3, $4, $5, $6,
  $7, $8, $9,
  $10, $11, $12, $13,
  $14, $15, $16, $17,
  $18, $19, $20
)
RETURNING *;

-- name: UpdateBatch :one
UPDATE batches
SET
  title = $2,
  paper_id = $3,
  provider_id = $4,
  prompt_template_id = $5,
  high_res = $6,
  solve_before_grade = $7,
  recheck_mode = $8,
  instructions = $9,
  published = $10,
  show_answers = $11,
  draft_standard = $12
WHERE id = $1
RETURNING *;

-- name: DeleteBatchByID :exec
DELETE FROM batches
WHERE id = $1;
