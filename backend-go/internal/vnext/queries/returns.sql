-- name: RecordReturn :exec
INSERT INTO participant_returns (tenant_id,assessment_id,participant_id,return_no,attempt_id,student_id,input_revision)
VALUES ($1,$2,$3,$4,$5,$6,$7);

-- name: ActivateReturn :execrows
UPDATE assessment_participants p SET current_return_no=$4
FROM participant_returns r
WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND p.participant_id=$3 AND p.retired_at IS NULL
AND r.tenant_id=p.tenant_id AND r.assessment_id=p.assessment_id AND r.participant_id=p.participant_id
AND r.student_id=p.student_id AND r.attempt_id=p.current_attempt_id AND r.return_no=$4 AND r.withdrawn_at IS NULL
AND (p.current_return_no IS NULL OR p.current_return_no < $4);

-- name: WithdrawReturn :execrows
UPDATE participant_returns SET withdrawn_at=GREATEST(clock_timestamp(), returned_at)
WHERE tenant_id=$1 AND assessment_id=$2 AND participant_id=$3 AND return_no=$4 AND withdrawn_at IS NULL;

-- name: GetAuthorizedReturn :one
SELECT attempt_id, return_no, show_answers FROM authorized_returns
WHERE tenant_id=$1 AND assessment_id=$2 AND student_id=$3;
