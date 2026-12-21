-- name: LockPromptTemplateByID :one
SELECT id, owner_id, scope, name, description, body, created_at, updated_at
FROM prompt_templates
WHERE id = $1
FOR UPDATE;
