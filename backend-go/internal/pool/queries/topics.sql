-- name: ListTopicsByOwner :many
SELECT id, owner_id, title, created_at
FROM topics
WHERE owner_id = $1
ORDER BY id COLLATE "C" ASC;

-- name: CreateTopic :one
INSERT INTO topics (id, owner_id, title, created_at)
VALUES ($1, $2, $3, $4)
RETURNING id, owner_id, title, created_at;

-- name: GetTopicByID :one
SELECT id, owner_id, title, created_at
FROM topics
WHERE id = $1;

-- name: LockTopicByID :one
SELECT id, owner_id, title, created_at
FROM topics
WHERE id = $1
FOR UPDATE;

-- name: UpdateTopicTitle :one
UPDATE topics
SET title = $2
WHERE id = $1
RETURNING id, owner_id, title, created_at;

-- name: LockMistakesWithTopic :many
SELECT id, topic_ids, updated_at
FROM mistakes
WHERE owner_id = $1
  AND topic_ids @> $2::jsonb
ORDER BY id COLLATE "C" ASC
FOR UPDATE;

-- name: UpdateMistakeTopicIDs :exec
UPDATE mistakes
SET topic_ids = $2, updated_at = $3
WHERE id = $1;

-- name: DeleteTopicByID :exec
DELETE FROM topics
WHERE id = $1;
