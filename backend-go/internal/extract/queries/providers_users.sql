-- name: GetUserByID :one
SELECT id, username, role, disabled, prefs
FROM users
WHERE id = $1;

-- name: GetProviderByID :one
SELECT id, owner_id, name, api, base_url, model, thinking,
       embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
FROM providers
WHERE id = $1;

-- name: ListSharedProviders :many
SELECT p.id, p.owner_id, p.name, p.api, p.base_url, p.model, p.thinking,
       p.embedding_model, p.encrypted_key, p.shared, p.input_cost, p.output_cost, p.created_at,
       u.role AS creator_role
FROM providers p
JOIN users u ON u.id = p.owner_id
WHERE p.shared = true AND u.disabled = false
ORDER BY (CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END) ASC,
         p.created_at DESC,
         p.id COLLATE "C" ASC;

-- name: GetPromptTemplateByID :one
SELECT id, owner_id, scope, body
FROM prompt_templates
WHERE id = $1;

-- name: LockPromptTemplateByID :one
SELECT id, owner_id, scope, body
FROM prompt_templates
WHERE id = $1
FOR UPDATE;
