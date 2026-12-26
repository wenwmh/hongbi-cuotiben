-- name: CreateResult :exec
INSERT INTO question_results (tenant_id,assessment_id,result_id,attempt_id,assessment_item_id,scoring_leaf_id,
    outcome,max_units,earned_units,teacher_locked,evidence_revision,action,actor_id,request_id,reason)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15);

-- name: LockResults :many
SELECT * FROM question_results WHERE tenant_id=$1 AND assessment_id=$2
AND result_id=ANY(sqlc.arg(ids)::text[]) ORDER BY result_id FOR UPDATE;

-- name: TeacherScore :execrows
UPDATE question_results SET version=version+1, outcome=$5, earned_units=$6, teacher_locked=true,
    action='teacher', actor_id=$7, request_id=$8, reason=$9, undo_version=NULL
WHERE tenant_id=$1 AND assessment_id=$2 AND result_id=$3 AND version=$4;

-- name: WorkerScore :execrows
UPDATE question_results r SET version=r.version+1, outcome=$5, earned_units=$6,
    action='worker', actor_id=$7, request_id=$8, reason=$9, undo_version=NULL
FROM submissions s
WHERE r.tenant_id=$1 AND r.assessment_id=$2 AND r.result_id=$3 AND r.version=$4 AND NOT r.teacher_locked
AND s.tenant_id=r.tenant_id AND s.assessment_id=r.assessment_id AND s.attempt_id=r.attempt_id
AND s.run_id=$10 AND s.page_set_revision=r.evidence_revision AND s.lifecycle_state='grading';

-- name: UndoScore :execrows
UPDATE question_results r SET version=r.version+1, outcome=e.outcome, earned_units=e.earned_units,
    teacher_locked=e.teacher_locked, evidence_revision=e.evidence_revision, action='undo',
    actor_id=$5, request_id=$6, reason=$7, undo_version=r.version
FROM result_events e
WHERE r.tenant_id=$1 AND r.assessment_id=$2 AND r.result_id=$3 AND r.version=$4
AND e.tenant_id=r.tenant_id AND e.assessment_id=r.assessment_id AND e.result_id=r.result_id
AND e.version=r.version-1;

-- name: ResultHistory :many
SELECT * FROM result_events WHERE tenant_id=$1 AND assessment_id=$2 AND result_id=$3 ORDER BY version;
