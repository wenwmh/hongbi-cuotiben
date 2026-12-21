-- name: LockProviderByID :one
SELECT
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
FROM providers
WHERE id = $1
FOR UPDATE;

-- name: GetProviderCreatorStatus :one
SELECT id, role, disabled
FROM users
WHERE id = $1;
