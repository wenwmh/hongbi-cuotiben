-- name: CreateAssessment :exec
INSERT INTO assessments (tenant_id,assessment_id,owner_id,authorization_scope_id,scope_kind,class_id,
    term_id,category,delivery_mode,binding_mode,paper_revision_id,scoring_mode)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12);

-- name: LockAssessment :one
SELECT * FROM assessments WHERE tenant_id=$1 AND assessment_id=$2 FOR UPDATE;

-- name: ChangeCollectionState :execrows
UPDATE assessments SET collection_state=$3, input_revision=input_revision+1, report_state='dirty'
WHERE tenant_id=$1 AND assessment_id=$2 AND input_revision=$4;

-- name: InvalidateReport :one
UPDATE assessments SET input_revision=input_revision+1, report_state='dirty'
WHERE tenant_id=$1 AND assessment_id=$2 AND input_revision=$3 RETURNING input_revision;

-- name: StartReport :execrows
UPDATE assessments SET report_state='building'
WHERE tenant_id=$1 AND assessment_id=$2 AND input_revision=$3
AND collection_state='sealed' AND report_state IN ('dirty','failed');

-- name: FinishReport :execrows
WITH ready AS (
    UPDATE assessments a SET report_state='ready'
    WHERE a.tenant_id=$1 AND a.assessment_id=$2 AND a.input_revision=$3 AND report_state='building'
    RETURNING a.tenant_id, a.assessment_id, a.input_revision
)
INSERT INTO report_snapshots (tenant_id,assessment_id,input_revision,report_kind,body)
SELECT tenant_id, assessment_id, input_revision, sqlc.arg(report_kind)::text, sqlc.arg(body)::jsonb FROM ready;

-- name: GetCurrentReport :one
SELECT r.body FROM assessments a JOIN report_snapshots r USING (tenant_id,assessment_id,input_revision)
WHERE a.tenant_id=$1 AND a.assessment_id=$2 AND r.report_kind=$3 AND a.report_state='ready';
