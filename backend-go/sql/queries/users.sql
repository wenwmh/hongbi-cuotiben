-- name: GetUserByID :one
SELECT id, username, role, password_hash, auth_version, disabled, prefs, created_at
FROM users
WHERE id = $1;

-- name: GetUserByUsername :one
SELECT id, username, role, password_hash, auth_version, disabled, prefs, created_at
FROM users
WHERE username = $1;

-- name: LockUserByID :one
SELECT id, username, role, password_hash, auth_version, disabled, prefs, created_at
FROM users
WHERE id = $1
FOR UPDATE;

-- name: CountActiveAdmins :one
SELECT COUNT(*)::bigint
FROM users
WHERE role = 'admin' AND disabled = false;

-- name: CreateUser :one
INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
RETURNING id, username, role, password_hash, auth_version, disabled, prefs, created_at;

-- name: InsertUserIfAbsent :exec
INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT (username) DO NOTHING;

-- name: UpdateUserPrefs :one
UPDATE users
SET prefs = $2
WHERE id = $1
RETURNING id, username, role, password_hash, auth_version, disabled, prefs, created_at;

-- name: UpdateUserPasswordAndVersion :one
UPDATE users
SET password_hash = $2, auth_version = $3
WHERE id = $1
RETURNING id, username, role, password_hash, auth_version, disabled, prefs, created_at;

-- name: UpdateUserAdminFields :one
UPDATE users
SET role = $2, disabled = $3, password_hash = $4, auth_version = $5
WHERE id = $1
RETURNING id, username, role, password_hash, auth_version, disabled, prefs, created_at;
