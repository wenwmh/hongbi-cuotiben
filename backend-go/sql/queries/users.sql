-- name: GetUserByID :one
SELECT *
FROM users
WHERE id = $1;

-- name: GetUserByUsername :one
SELECT *
FROM users
WHERE username = $1;

-- name: LockUserByID :one
SELECT *
FROM users
WHERE id = $1
FOR UPDATE;

-- name: CountActiveAdmins :one
SELECT COUNT(*)::bigint
FROM users
WHERE role = 'admin' AND disabled = false;

-- name: CreateUser :one
INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at, display_name, temporary_password_expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
RETURNING *;

-- name: InsertUserIfAbsent :exec
INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
ON CONFLICT DO NOTHING;

-- name: UpdateUserPrefs :one
UPDATE users
SET prefs = $2
WHERE id = $1
RETURNING *;

-- name: UpdateUserPasswordAndVersion :one
UPDATE users
SET password_hash = $2, auth_version = $3, temporary_password_expires_at = NULL
WHERE id = $1
RETURNING *;

-- name: UpdateUserAdminFields :one
UPDATE users
SET role = $2, disabled = $3, password_hash = $4, auth_version = $5,
    temporary_password_expires_at = CASE WHEN password_hash = $4 THEN temporary_password_expires_at END
WHERE id = $1
RETURNING *;

-- name: HasStudentDisplayName :one
SELECT EXISTS(SELECT 1 FROM users WHERE display_name = $1 AND role = 'student')::boolean;
