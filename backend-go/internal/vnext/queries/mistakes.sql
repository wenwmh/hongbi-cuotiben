-- name: EnsureMistake :exec
INSERT INTO student_mistakes (tenant_id,mistake_id,authorization_scope_id,student_id,term_id,learning_item_id)
VALUES ($1,$2,$3,$4,$5,$6)
ON CONFLICT (tenant_id,authorization_scope_id,student_id,term_id,learning_item_id) DO NOTHING;

-- name: GetMistakeByKey :one
SELECT * FROM student_mistakes
WHERE tenant_id=$1 AND authorization_scope_id=$2 AND student_id=$3 AND term_id=$4 AND learning_item_id=$5;

-- name: LockMistakes :many
SELECT * FROM student_mistakes WHERE tenant_id=$1 AND mistake_id=ANY(sqlc.arg(ids)::text[])
ORDER BY mistake_id FOR UPDATE;

-- name: RecordMistake :exec
INSERT INTO student_mistake_occurrences (tenant_id,event_id,mistake_id,authorization_scope_id,student_id,term_id,
    learning_item_id,assessment_id,participant_id,return_no,attempt_id,assessment_item_id,result_id,result_version)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14);

-- name: ReverseMistake :execrows
UPDATE student_mistake_occurrences SET reversed_at=now(), reversal_request_id=$3
WHERE tenant_id=$1 AND event_id=$2 AND reversed_at IS NULL;

-- name: CountActiveMistakes :one
SELECT count(*) AS wrong_count, max(occurred_at)::timestamptz AS last_wrong_at
FROM student_mistake_occurrences WHERE tenant_id=$1 AND mistake_id=$2 AND reversed_at IS NULL;

-- name: RecordDrill :exec
INSERT INTO drill_attempts (tenant_id,origin_mistake_id,origin_event_id,target_student_id,drill_attempt,mastered)
VALUES ($1,$2,$3,$4,$5,$6);

-- name: LatestDrill :one
SELECT drill_attempt, mastered FROM drill_attempts
WHERE tenant_id=$1 AND origin_mistake_id=$2 ORDER BY drill_attempt DESC LIMIT 1;
