-- name: ListPromptTemplatesByOwner :many
SELECT id, owner_id, scope, name, description, body, created_at, updated_at
FROM prompt_templates
WHERE owner_id = $1
ORDER BY updated_at DESC, id ASC;

-- name: ListPromptTemplatesByOwnerAndScope :many
SELECT id, owner_id, scope, name, description, body, created_at, updated_at
FROM prompt_templates
WHERE owner_id = $1 AND scope = $2
ORDER BY updated_at DESC, id ASC;

-- name: GetPromptTemplateByID :one
SELECT id, owner_id, scope, name, description, body, created_at, updated_at
FROM prompt_templates
WHERE id = $1;

-- name: LockPromptTemplateByID :one
SELECT id, owner_id, scope, name, description, body, created_at, updated_at
FROM prompt_templates
WHERE id = $1
FOR UPDATE;

-- name: CreatePromptTemplate :one
INSERT INTO prompt_templates (
  id, owner_id, scope, name, description, body, created_at, updated_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8
)
RETURNING id, owner_id, scope, name, description, body, created_at, updated_at;

-- name: UpdatePromptTemplate :one
UPDATE prompt_templates
SET name = $2, description = $3, body = $4, updated_at = $5
WHERE id = $1
RETURNING id, owner_id, scope, name, description, body, created_at, updated_at;

-- name: DeletePromptTemplate :exec
DELETE FROM prompt_templates
WHERE id = $1;

-- name: ListBatchIDsByOwnerAndPromptTemplate :many
SELECT id
FROM batches
WHERE owner_id = $1 AND prompt_template_id = $2
ORDER BY id COLLATE "C" ASC;

-- name: LockBatchByID :one
SELECT id, prompt_template_id
FROM batches
WHERE id = $1
FOR UPDATE;

-- name: ClearBatchPromptTemplate :exec
UPDATE batches
SET prompt_template_id = NULL
WHERE id = $1;

-- name: ListPaperIDsByOwnerAndPromptTemplate :many
SELECT id
FROM papers
WHERE owner_id = $1 AND prompt_template_id = $2
ORDER BY id COLLATE "C" ASC;

-- name: LockPaperByID :one
SELECT id, prompt_template_id
FROM papers
WHERE id = $1
FOR UPDATE;

-- name: ClearPaperPromptTemplate :exec
UPDATE papers
SET prompt_template_id = NULL, updated_at = $2
WHERE id = $1;

-- name: LockUserPrefsByID :one
SELECT id, prefs
FROM users
WHERE id = $1
FOR UPDATE;

-- name: UpdateUserPrefs :exec
UPDATE users
SET prefs = $2
WHERE id = $1;
