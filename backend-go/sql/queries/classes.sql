-- name: GetClassByCode :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE code = $1;

-- name: GetClassByID :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE id = $1;

-- name: LockClassByIDForKeyShare :one
SELECT id, owner_id, name, code, created_at
FROM classes
WHERE id = $1
FOR KEY SHARE;

-- name: CreateMembership :exec
INSERT INTO memberships (id, class_id, student_id, joined_at)
VALUES ($1, $2, $3, $4);
