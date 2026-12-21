-- name: ListAllProviders :many
SELECT
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
FROM providers
ORDER BY created_at DESC, id ASC;

-- name: ListAllProvidersByIDAsc :many
SELECT
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
FROM providers
ORDER BY id COLLATE "C" ASC;

-- name: ListVisibleProviders :many
SELECT
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
FROM providers
WHERE owner_id = $1 OR shared = true
ORDER BY created_at DESC, id ASC;

-- name: GetProviderByID :one
SELECT
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
FROM providers
WHERE id = $1;

-- name: LockProviderByID :one
SELECT
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
FROM providers
WHERE id = $1
FOR UPDATE;

-- name: CreateProvider :one
INSERT INTO providers (
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at
) VALUES (
  $1, $2, $3, $4, $5, $6, $7,
  $8, $9, $10, $11, $12, $13
)
RETURNING
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at;

-- name: UpdateProvider :one
UPDATE providers
SET
  name = $2,
  api = $3,
  base_url = $4,
  model = $5,
  thinking = $6,
  embedding_model = $7,
  encrypted_key = $8,
  shared = $9,
  input_cost = $10,
  output_cost = $11
WHERE id = $1
RETURNING
  id, owner_id, name, api, base_url, model, thinking,
  embedding_model, encrypted_key, shared, input_cost, output_cost, created_at;

-- name: UpdateProviderPricing :exec
UPDATE providers
SET input_cost = $2, output_cost = $3
WHERE id = $1;

-- name: DeleteProvider :exec
DELETE FROM providers
WHERE id = $1;

-- name: ListBatchIDsByProvider :many
SELECT id
FROM batches
WHERE provider_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: LockBatchByID :one
SELECT id, provider_id
FROM batches
WHERE id = $1
FOR UPDATE;

-- name: ClearBatchProvider :exec
UPDATE batches
SET provider_id = NULL
WHERE id = $1;

-- name: GetUserRoleAndStatus :one
SELECT id, role, disabled
FROM users
WHERE id = $1;

-- name: ListUserIDsReferencingProvider :many
SELECT id
FROM users
WHERE
  prefs->>'providerId' = $1::text
  OR prefs->>'helperProviderId' = $1::text
  OR prefs->>'paperProviderId' = $1::text
  OR prefs->>'recheckProviderId' = $1::text
  OR prefs->>'embeddingProviderId' = $1::text
ORDER BY id COLLATE "C" ASC;

-- name: LockUserPrefsByID :one
SELECT id, prefs
FROM users
WHERE id = $1
FOR UPDATE;

-- name: UpdateUserPrefs :exec
UPDATE users
SET prefs = $2
WHERE id = $1;
