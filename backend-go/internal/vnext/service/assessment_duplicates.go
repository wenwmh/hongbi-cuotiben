package service

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

func (c *command) seal() error {
	var missing bool
	err := c.row(`SELECT EXISTS(SELECT FROM assessment_participants p
        LEFT JOIN participant_exemptions e USING(tenant_id,assessment_id,participant_id)
        WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND p.retired_at IS NULL AND e.reason IS NULL
        AND NOT EXISTS (SELECT FROM document_pages d WHERE d.tenant_id=p.tenant_id
            AND d.assessment_id=p.assessment_id AND d.attempt_id=p.current_attempt_id))`,
		c.Tenant, c.a.AssessmentID).Scan(&missing)
	if err != nil {
		return err
	}
	if missing {
		return ErrConflict
	}
	return c.detectDuplicates()
}

func (c *command) supersedeAttempt(id string) error {
	var run string
	err := c.row(`UPDATE submissions SET lifecycle_state='superseded' WHERE tenant_id=$1
        AND assessment_id=$2 AND attempt_id=$3 RETURNING run_id`, c.Tenant, c.a.AssessmentID, id).Scan(&run)
	if err != nil {
		return err
	}
	_, err = c.q.SupersedeCards(c, db.SupersedeCardsParams{TenantID: c.Tenant, AssessmentID: &c.a.AssessmentID, RunID: run})
	if err != nil {
		return err
	}
	return c.exec(`UPDATE decision_cards SET state='superseded' WHERE tenant_id=$1 AND assessment_id=$2
        AND state IN ('pending','deferred') AND card_id IN
        (SELECT card_id FROM duplicate_pages JOIN document_pages USING(tenant_id,assessment_id,page_id)
         WHERE tenant_id=$1 AND assessment_id=$2 AND attempt_id=$3)`, c.Tenant, c.a.AssessmentID, id)
}

type duplicate struct {
	Pages   []string
	Owner   string
	Kind    string
	Version int32
}

// Each distinct set of affected attempts gets one decision. Keep every page
// instance, including repeated copies in one attempt. Order is immaterial.
const duplicateSQL = `
WITH pages AS (
    SELECT s.attempt_id,s.participant_id,s.attempt_no,d.page_id,d.original_sha256,
        count(*) OVER(PARTITION BY s.attempt_id) AS total
    FROM submissions s JOIN assessment_participants p USING(tenant_id,assessment_id,participant_id)
    JOIN document_pages d USING(tenant_id,assessment_id,attempt_id)
    WHERE s.tenant_id=$1 AND s.assessment_id=$2 AND p.retired_at IS NULL
        AND p.current_attempt_id=s.attempt_id
), hashes AS (
    SELECT original_sha256,array_agg(DISTINCT attempt_id ORDER BY attempt_id) AS owners
    FROM pages GROUP BY original_sha256 HAVING count(DISTINCT attempt_id)>1
), matches AS (
    SELECT *,count(*) OVER(PARTITION BY owners,attempt_id) AS shared,
        count(*) OVER(PARTITION BY original_sha256,attempt_id) AS copies
    FROM pages JOIN hashes USING(original_sha256)
), groups AS (
    SELECT *,min(copies) OVER(PARTITION BY original_sha256) AS fewest FROM matches
)
SELECT array_agg(page_id ORDER BY page_id),min(participant_id),
    CASE WHEN bool_and(total=shared AND copies=fewest) THEN 'whole' ELSE 'partial' END,
    (array_agg(attempt_no ORDER BY participant_id))[1]
FROM groups GROUP BY owners ORDER BY owners`

func groupKey(parts ...string) string {
	data, _ := json.Marshal(parts)
	hash := sha256.Sum256(data)
	return hex.EncodeToString(hash[:])
}

func (c *command) detectDuplicates() error {
	rows, err := c.tx.Query(c, duplicateSQL, c.Tenant, c.a.AssessmentID)
	if err != nil {
		return err
	}
	groups, err := pgx.CollectRows(rows, pgx.RowToStructByPos[duplicate])
	if err != nil {
		return err
	}
	keys := make([]string, len(groups))
	for i, g := range groups {
		keys[i] = groupKey(append([]string{c.a.AssessmentID}, g.Pages...)...)
	}
	err = c.exec(`UPDATE decision_cards c SET state='superseded' FROM decision_inputs i
        WHERE c.tenant_id=$1 AND c.assessment_id=$2 AND c.state IN ('pending','deferred')
        AND (i.tenant_id,i.assessment_id,i.card_id)=(c.tenant_id,c.assessment_id,c.card_id)
        AND i.kind IN ('whole','partial') AND NOT (c.dedup_key=ANY($3::text[]))`, c.Tenant, c.a.AssessmentID, keys)
	if err != nil {
		return err
	}
	for i, g := range groups {
		var seen bool
		err = c.row(`SELECT EXISTS(SELECT FROM decision_cards WHERE tenant_id=$1 AND assessment_id=$2
            AND domain='ingest_identity' AND dedup_key=$3 AND state<>'superseded')`,
			c.Tenant, c.a.AssessmentID, keys[i]).Scan(&seen)
		if err != nil {
			return err
		}
		if seen {
			continue
		}
		if err = c.openGroup(g, keys[i]); err != nil {
			return err
		}
	}
	return c.refreshAttempts("")
}

func (c *command) openGroup(g duplicate, key string) error {
	// Revoke in-flight workers before blocking a late collision. Existing
	// teacher facts survive, but a previous run can no longer submit a score.
	err := c.exec(`WITH rotated AS (
        UPDATE submissions SET run_id=gen_random_uuid()::text WHERE tenant_id=$1 AND assessment_id=$2
          AND lifecycle_state IN ('grading','graded','awaiting_decision','verifying','queued')
          AND attempt_id IN (SELECT attempt_id FROM document_pages WHERE tenant_id=$1
            AND assessment_id=$2 AND page_id=ANY($3))
          AND NOT EXISTS (SELECT FROM attempt_readiness a WHERE a.tenant_id=$1 AND a.assessment_id=$2
            AND a.attempt_id=submissions.attempt_id AND a.blocked)
        RETURNING attempt_id)
        UPDATE decision_cards SET state='superseded' WHERE tenant_id=$1 AND assessment_id=$2
        AND state IN ('pending','deferred') AND result_id IN (SELECT result_id FROM question_results
            JOIN rotated USING(attempt_id) WHERE tenant_id=$1 AND assessment_id=$2)`, c.Tenant, c.a.AssessmentID, g.Pages)
	if err != nil {
		return err
	}
	id := uuid.NewString()
	err = checkTag(c.tx.Exec(c, `INSERT INTO decision_cards(tenant_id,assessment_id,card_id,domain,
        participant_id,expected_version,run_id,dedup_key)
        SELECT $1,$2,$3,'ingest_identity',$4,$5,s.run_id,$6 FROM submissions s
        JOIN assessment_participants p USING(tenant_id,assessment_id,participant_id)
        WHERE s.tenant_id=$1 AND s.assessment_id=$2 AND s.participant_id=$4 AND s.attempt_id=p.current_attempt_id`,
		c.Tenant, c.a.AssessmentID, id, g.Owner, g.Version, key))
	if err != nil {
		return err
	}
	if err = c.exec("INSERT INTO decision_inputs(tenant_id,assessment_id,card_id,kind) VALUES ($1,$2,$3,$4)",
		c.Tenant, c.a.AssessmentID, id, g.Kind); err != nil {
		return err
	}
	return c.exec("INSERT INTO duplicate_pages SELECT $1,$2,$3,unnest($4::text[])", c.Tenant, c.a.AssessmentID, id, g.Pages)
}

func (c *command) refreshAttempts(attempt string) error {
	err := c.exec(`UPDATE submissions s SET lifecycle_state=CASE
        WHEN a.blocked THEN 'blocked'
        WHEN a.reviewing THEN 'awaiting_decision'
        WHEN a.complete THEN 'graded' ELSE 'grading' END
        FROM attempt_readiness a WHERE a.tenant_id=$1 AND a.assessment_id=$2
        AND ($3='' OR a.attempt_id=$3)
        AND (s.tenant_id,s.assessment_id,s.attempt_id)=(a.tenant_id,a.assessment_id,a.attempt_id)
        AND s.lifecycle_state IN ('staged','blocked','grading','graded','awaiting_decision')`,
		c.Tenant, c.a.AssessmentID, attempt)
	if err != nil {
		return err
	}
	return c.exec(`UPDATE assessment_participants p SET current_return_no=NULL FROM submissions s
        WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND p.current_return_no IS NOT NULL
        AND (s.tenant_id,s.assessment_id,s.attempt_id)=(p.tenant_id,p.assessment_id,p.current_attempt_id)
        AND s.lifecycle_state<>'graded'`, c.Tenant, c.a.AssessmentID)
}
