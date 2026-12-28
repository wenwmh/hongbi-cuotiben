-- name: GetSessionWithUser :one
SELECT
  s.id AS session_id,
  s.user_id,
  s.auth_version AS session_auth_version,
  s.expires_at,
  u.username,
  u.display_name,
  u.temporary_password_expires_at,
  u.role,
  u.password_hash,
  u.auth_version AS user_auth_version,
  u.disabled,
  u.prefs,
  u.created_at
FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.id = $1;

-- name: CreateSession :exec
INSERT INTO sessions (id, user_id, auth_version, expires_at)
VALUES ($1, $2, $3, $4);

-- name: DeleteSessionByID :exec
DELETE FROM sessions
WHERE id = $1;

-- name: DeleteExpiredSessionsByUser :exec
DELETE FROM sessions
WHERE user_id = $1 AND expires_at <= $2;

-- name: DeleteAllSessionsByUser :exec
DELETE FROM sessions
WHERE user_id = $1;
