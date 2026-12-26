-- name: CreateCard :exec
INSERT INTO decision_cards (tenant_id,card_id,domain,assessment_id,participant_id,revision_id,figure_id,
    result_id,scoring_leaf_id,run_id,expected_version,dedup_key)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12);

-- name: LockCards :many
SELECT * FROM decision_cards WHERE tenant_id=$1 AND card_id=ANY(sqlc.arg(ids)::text[])
ORDER BY card_id FOR UPDATE;

-- name: ResolveCard :execrows
UPDATE decision_cards c SET state=CASE WHEN sqlc.arg(choice)::text='defer' THEN 'deferred' ELSE 'resolved' END,
    option_key=sqlc.arg(choice), request_id=$5, decided_by=$6
WHERE c.tenant_id=$1 AND c.card_id=$2 AND c.expected_version=$3 AND c.run_id=$4 AND c.state='pending'
AND (c.domain <> 'review_result' OR EXISTS (
    SELECT FROM question_results r JOIN submissions s USING (tenant_id,assessment_id,attempt_id)
    WHERE r.tenant_id=c.tenant_id AND r.assessment_id=c.assessment_id AND r.result_id=c.result_id
    AND r.version=c.expected_version AND s.run_id=c.run_id AND s.lifecycle_state <> 'superseded'
));

-- name: SupersedeCards :execrows
UPDATE decision_cards SET state='superseded'
WHERE tenant_id=$1 AND assessment_id=$2 AND run_id=$3 AND state IN ('pending','deferred');

-- name: SupersedeFigureCards :execrows
UPDATE decision_cards SET state='superseded'
WHERE tenant_id=$1 AND domain='extract_figure' AND revision_id=$2 AND run_id=$3
AND state IN ('pending','deferred');
