-- name: ListAllClasses :many
SELECT id, owner_id, name, code, created_at
FROM classes
ORDER BY created_at ASC, id COLLATE "C" ASC;

-- name: ListClassesByOwner :many
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE owner_id = $1
ORDER BY created_at ASC, id COLLATE "C" ASC;

-- name: GetClassByID :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE id = $1;

-- name: GetClassByCode :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE code = $1;

-- name: LockClassByID :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE id = $1
FOR UPDATE;

-- name: ListClassesByIDs :many
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE id = ANY($1::text[]);

-- name: InsertClass :one
INSERT INTO classes (id, owner_id, name, code, created_at)
VALUES ($1, $2, $3, $4, $5)
RETURNING id, owner_id, name, code, created_at;

-- name: ListClassStudentUsers :many
SELECT u.id, u.username, u.display_name, m.allow_password_reset, u.role, u.disabled, u.prefs, u.created_at
FROM memberships m
JOIN users u ON u.id = m.student_id
WHERE m.class_id = $1
ORDER BY m.joined_at ASC, m.id COLLATE "C" ASC;

-- name: ListClassMemberships :many
SELECT id, class_id, student_id, joined_at
FROM memberships
WHERE class_id = $1
ORDER BY joined_at ASC, id COLLATE "C" ASC;

-- name: GetMembershipByClassAndStudent :one
SELECT id, class_id, student_id, joined_at
FROM memberships
WHERE class_id = $1 AND student_id = $2;

-- name: InsertMembership :exec
INSERT INTO memberships (id, class_id, student_id, joined_at)
VALUES ($1, $2, $3, $4)
ON CONFLICT (class_id, student_id) DO NOTHING;

-- name: DeleteMembershipByID :exec
DELETE FROM memberships
WHERE id = $1;

-- name: DeleteMembershipsByClassAndStudent :execrows
DELETE FROM memberships
WHERE class_id = $1 AND student_id = $2;

-- name: ListStudentClasses :many
SELECT c.id, c.name, c.code, COALESCE(u.username, '')::text AS teacher_username, m.joined_at
FROM memberships m
JOIN classes c ON c.id = m.class_id
LEFT JOIN users u ON u.id = c.owner_id
WHERE m.student_id = $1
ORDER BY m.joined_at DESC, c.id COLLATE "C" ASC;

-- name: GetUserByID :one
SELECT id, username, display_name, role, auth_version, disabled, prefs, created_at
FROM users
WHERE id = $1;

-- name: GetUserByUsername :one
SELECT id, username, display_name, role, auth_version, disabled, prefs, created_at
FROM users
WHERE username = $1;

-- name: LockUserByID :one
SELECT id, username, display_name, role, auth_version, disabled, prefs, created_at
FROM users
WHERE id = $1
FOR UPDATE;

-- name: ListUsersByIDs :many
SELECT id, username, display_name, role, auth_version, disabled, prefs, created_at
FROM users
WHERE id = ANY($1::text[]);

-- name: ListUsersByUsernames :many
SELECT id, username, display_name, role, auth_version, disabled, prefs, created_at
FROM users
WHERE username = ANY($1::text[]);

-- name: InsertStudentUser :one
INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at, display_name, temporary_password_expires_at)
VALUES ($1, $2, 'student', $3, 1, false, '{}'::jsonb, $4, $5, $6)
ON CONFLICT (username) DO NOTHING
RETURNING id, username, display_name, role, auth_version, disabled, prefs, created_at;

-- name: ListActiveProvidersWithOwner :many
SELECT p.id, p.owner_id, p.shared, p.embedding_model, u.role AS owner_role, u.disabled AS owner_disabled, p.created_at
FROM providers p
JOIN users u ON u.id = p.owner_id
WHERE NOT u.disabled;

-- name: GetActiveProviderByID :one
SELECT p.id, p.owner_id, p.shared, u.disabled AS owner_disabled
FROM providers p
JOIN users u ON u.id = p.owner_id
WHERE p.id = $1;

-- name: FindStudentConflicts :many
SELECT username, display_name FROM users
WHERE username = ANY(sqlc.arg(logins)::text[])
   OR (username NOT LIKE 'roster_%' AND display_name = ANY(sqlc.arg(names)::text[]));

-- name: InsertLinkedMembership :exec
INSERT INTO memberships (id, class_id, student_id, joined_at, allow_password_reset)
VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (class_id, student_id) DO NOTHING;

-- name: LockResetMembership :one
SELECT allow_password_reset FROM memberships
WHERE class_id = $1 AND student_id = $2 FOR UPDATE;

-- name: ResetTemporaryPassword :exec
UPDATE users SET password_hash = $2, temporary_password_expires_at = $3,
  auth_version = auth_version + 1 WHERE id = $1 AND role = 'student';

-- name: DeleteStudentSessions :exec
DELETE FROM sessions WHERE user_id = $1;
