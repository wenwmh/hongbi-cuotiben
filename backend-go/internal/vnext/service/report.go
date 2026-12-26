package service

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type ReportInput struct {
	Revision int64 `json:"input_revision"`
}

func (c *command) eligible(revision int64) error {
	if c.a.CollectionState != "sealed" || revision != c.a.InputRevision {
		return ErrConflict
	}
	var ok bool
	err := c.row(`SELECT NOT EXISTS (
        SELECT FROM assessment_participants p
        LEFT JOIN participant_exemptions e USING(tenant_id,assessment_id,participant_id)
        LEFT JOIN attempt_readiness r USING(tenant_id,assessment_id,participant_id)
        LEFT JOIN submissions s USING(tenant_id,assessment_id,participant_id,attempt_id)
        WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND p.retired_at IS NULL AND e.reason IS NULL
          AND (s.lifecycle_state IS DISTINCT FROM 'graded' OR NOT r.complete OR r.blocked OR r.reviewing)
    ) AND NOT EXISTS (
        SELECT FROM decision_cards WHERE tenant_id=$1 AND assessment_id=$2 AND state IN ('pending','deferred')
    ) AND EXISTS (SELECT FROM scoring_leaves WHERE tenant_id=$1 AND assessment_id=$2)`,
		c.Tenant, c.a.AssessmentID).Scan(&ok)
	if err != nil {
		return err
	}
	if !ok {
		return ErrConflict
	}
	return nil
}

// Collapse leaves to slots before counting people. A zero denominator and
// an unknown maximum stay NULL. Tag joins cannot multiply the score facts.
const reportSQL = `
WITH slots AS (
    SELECT p.participant_id,r.assessment_item_id,bool_and(r.outcome='correct') AS correct,
        sum(r.earned_units) AS units
    FROM assessment_participants p JOIN question_results r
        ON (r.tenant_id,r.assessment_id,r.attempt_id)=(p.tenant_id,p.assessment_id,p.current_attempt_id)
    LEFT JOIN participant_exemptions x ON (x.tenant_id,x.assessment_id,x.participant_id)=
        (p.tenant_id,p.assessment_id,p.participant_id)
    WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND p.retired_at IS NULL AND x.reason IS NULL
        AND r.outcome<>'exempt' AND r.max_units IS DISTINCT FROM 0
    GROUP BY p.participant_id,r.assessment_item_id
), people AS (
    SELECT participant_id,sum(units) AS units FROM slots GROUP BY participant_id
), items AS (
    SELECT i.order_index,i.assessment_item_id,count(s.participant_id) AS applicable,
        avg(s.correct::int) AS correct_rate
    FROM assessment_items i LEFT JOIN slots s USING(assessment_item_id)
    WHERE i.tenant_id=$1 AND i.assessment_id=$2 GROUP BY i.order_index,i.assessment_item_id
), tags AS (
    SELECT t.node_id,(array_agg(regexp_replace(t.path_snapshot[array_upper(t.path_snapshot,1)],'^[^:]*:','')
           ORDER BY i.order_index))[1] AS display_name,
        count(DISTINCT s.participant_id) AS people,count(*) AS mistakes
    FROM assessment_items i JOIN question_tags t USING(tenant_id,revision_id)
    JOIN slots s USING(assessment_item_id)
    WHERE i.tenant_id=$1 AND i.assessment_id=$2 AND NOT s.correct GROUP BY t.node_id
)
SELECT jsonb_build_object('input_revision',a.input_revision,'scoring_mode',a.scoring_mode,
    'applicable',(SELECT count(*) FROM people),'average_units',(SELECT avg(units) FROM people),
    'correct_rate',(SELECT avg(correct::int) FROM slots),
    'items',(SELECT jsonb_agg(to_jsonb(i) ORDER BY order_index) FROM items i),
    'weak_tags',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY mistakes DESC,node_id),'[]') FROM tags t))
FROM assessments a WHERE a.tenant_id=$1 AND a.assessment_id=$2 AND a.input_revision=$3`

const reportKind = "class"

func (c *command) snapshot() (json.RawMessage, error) {
	body, err := c.q.GetCurrentReport(c, db.GetCurrentReportParams{TenantID: c.Tenant, AssessmentID: c.a.AssessmentID, ReportKind: reportKind})
	if err != nil {
		return nil, err
	}
	// Older immutable snapshots only contain node IDs. Enrich the read projection
	// from the paper's frozen paths without touching counts or saved JSON.
	var result json.RawMessage
	err = c.row(`SELECT jsonb_set($3::jsonb,'{weak_tags}',coalesce(jsonb_agg(
 CASE WHEN tag ? 'display_name' THEN tag ELSE tag || jsonb_build_object('display_name',coalesce((
 SELECT regexp_replace(t.path_snapshot[cardinality(t.path_snapshot)],'^[^:]*:','')
 FROM assessment_items i JOIN question_tags t USING(tenant_id,revision_id)
 WHERE i.tenant_id=$1 AND i.assessment_id=$2 AND t.node_id=tag->>'node_id'
 ORDER BY i.order_index LIMIT 1),'未分类')) END ORDER BY pos),'[]'))
 FROM jsonb_array_elements($3::jsonb->'weak_tags') WITH ORDINALITY AS tags(tag,pos)`, c.Tenant, c.a.AssessmentID, body).Scan(&result)
	return result, err
}

func (s *Service) Report(ctx context.Context, actor Actor, id string) (json.RawMessage, error) {
	var body json.RawMessage
	_, err := s.run(ctx, actor, func(c *command) error {
		if err := c.root(id, false); err != nil {
			return err
		}
		var err error
		body, err = c.snapshot()
		return err
	})
	return body, err
}

// Build with a single statement snapshot outside the command transactions.
// A competing builder may win, or a teacher edit may retire this revision.
func (s *Service) BuildReport(ctx context.Context, actor Actor, id string, in ReportInput) (json.RawMessage, error) {
	var body json.RawMessage
	commit := func(c *command) error {
		if err := c.root(id, false); err != nil {
			return err
		}
		if err := c.eligible(in.Revision); err != nil {
			return err
		}
		if c.a.ReportState == "ready" {
			var err error
			body, err = c.snapshot()
			return err
		}
		if body == nil {
			return nil
		}
		if err := check(c.q.StartReport(c, db.StartReportParams{TenantID: c.Tenant, AssessmentID: id,
			InputRevision: in.Revision})); err != nil {
			return err
		}
		return check(c.q.FinishReport(c, db.FinishReportParams{TenantID: c.Tenant, AssessmentID: id,
			InputRevision: in.Revision, ReportKind: reportKind, Body: body}))
	}
	if _, err := s.run(ctx, actor, commit); err != nil {
		return nil, err
	}
	if body != nil {
		return body, nil
	}
	err := s.pool.QueryRow(ctx, reportSQL, actor.Tenant, id, in.Revision).Scan(&body)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrConflict
	}
	if err != nil {
		return nil, err
	}
	if _, err = s.run(ctx, actor, commit); err != nil {
		return nil, err
	}
	return body, nil
}
