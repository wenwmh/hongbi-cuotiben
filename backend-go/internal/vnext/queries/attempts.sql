-- name: AddParticipant :exec
INSERT INTO assessment_participants (tenant_id,assessment_id,participant_id,label,student_id) VALUES ($1,$2,$3,$4,$5);

-- name: LockParticipants :many
SELECT * FROM assessment_participants WHERE tenant_id=$1 AND assessment_id=$2
AND participant_id=ANY(sqlc.arg(ids)::text[]) ORDER BY participant_id FOR UPDATE;

-- name: ClaimParticipant :execrows
UPDATE assessment_participants SET student_id=$4
WHERE tenant_id=$1 AND assessment_id=$2 AND participant_id=$3 AND student_id IS NULL AND retired_at IS NULL;

-- name: CreateAttempt :exec
INSERT INTO submissions (tenant_id,assessment_id,participant_id,attempt_id,attempt_no,run_id)
VALUES ($1,$2,$3,$4,$5,$6);

-- name: SetCurrentAttempt :execrows
UPDATE assessment_participants SET current_attempt_id=$4,
    current_return_no=CASE WHEN current_attempt_id IS NOT DISTINCT FROM $4 THEN current_return_no ELSE NULL END
WHERE tenant_id=$1 AND assessment_id=$2 AND participant_id=$3 AND retired_at IS NULL
AND current_attempt_id IS NOT DISTINCT FROM sqlc.narg(previous_attempt_id)::text;

-- name: LockAttempts :many
SELECT * FROM submissions WHERE tenant_id=$1 AND assessment_id=$2
AND attempt_id=ANY(sqlc.arg(ids)::text[]) ORDER BY attempt_id FOR UPDATE;

-- name: ChangeLifecycle :execrows
UPDATE submissions SET lifecycle_state=$5
WHERE tenant_id=$1 AND assessment_id=$2 AND attempt_id=$3 AND run_id=$4
AND lifecycle_state=sqlc.arg(previous_state)::text AND lifecycle_state <> 'superseded';
