package service

import (
	"context"
	"errors"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type Claim struct {
	Request
	Participant string `json:"participant_id"`
	Attempt     string `json:"attempt_id"`
	Student     string `json:"student_id"`
}

func (s *Service) Claim(ctx context.Context, actor Actor, id string, in Claim) (Receipt, error) {
	return s.change(ctx, actor, id, "claim", in.RequestID, in, func(c *command) error {
		var collision bool
		var run string
		var version int32
		err := c.row(`SELECT s.run_id,s.attempt_no,EXISTS(SELECT FROM assessment_participants
            WHERE tenant_id=$1 AND assessment_id=$2 AND student_id=$5 AND retired_at IS NULL)
            FROM assessment_participants p JOIN submissions s USING(tenant_id,assessment_id,participant_id)
            WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND p.participant_id=$3 AND p.student_id IS NULL
            AND p.retired_at IS NULL AND p.current_attempt_id=$4 AND s.attempt_id=$4
            AND s.lifecycle_state NOT IN ('staged','blocked','superseded')`,
			c.Tenant, id, in.Participant, in.Attempt, in.Student).Scan(&run, &version, &collision)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrConflict
		}
		if err != nil {
			return err
		}
		c.out.ID = in.Participant
		if !collision {
			if err = c.bind(in.Participant, in.Student); err != nil {
				return err
			}
			return c.invalidate()
		}
		card := db.CreateCardParams{TenantID: c.Tenant, AssessmentID: &id, Domain: "ingest_identity",
			ParticipantID: &in.Participant, ExpectedVersion: version, RunID: run, CardID: uuid.NewString(),
			DedupKey: groupKey(id, in.Attempt, "claim")}
		if err = c.q.CreateCard(c, card); err != nil {
			return err
		}
		err = c.exec(`INSERT INTO decision_inputs(tenant_id,assessment_id,card_id,kind,candidate_student_id)
            VALUES ($1,$2,$3,'claim',$4)`, c.Tenant, id, card.CardID, in.Student)
		if err != nil {
			return err
		}
		c.out.CardID = card.CardID
		c.out.Version = version
		if err = c.refreshAttempts(in.Attempt); err != nil {
			return err
		}
		return c.invalidate()
	})
}

func (c *command) bind(participant, student string) error {
	if err := c.enroll(participant, student); err != nil {
		return err
	}
	return check(c.q.ClaimParticipant(c, db.ClaimParticipantParams{TenantID: c.Tenant, AssessmentID: c.a.AssessmentID,
		ParticipantID: participant, StudentID: &student}))
}

type Decision struct {
	Request
	Card     string `json:"card_id"`
	Expected int32  `json:"expected_version"`
	Option   string `json:"option_key"`
}

type decisionInput struct {
	kind, state, run, attempt, participant string
	leaf, student, outcome                 string
	earned                                 *int32
}

func options(kind, state, outcome string) []string {
	if state == "deferred" {
		return []string{"resume"}
	}
	switch kind {
	case "claim":
		return []string{"bind", "keep_anonymous", "defer"}
	case "partial", "whole":
		return []string{"confirm_shared", "defer"}
	case "score":
		if outcome == "unreadable" || outcome == "missing" {
			return []string{"request_evidence", "manual_review", "defer"}
		}
		return []string{"confirm", "request_evidence", "manual_review", "defer"}
	}
	return nil
}

func (c *command) readCard(in Decision) (decisionInput, error) {
	var d decisionInput
	err := c.row(`SELECT i.kind,b.state,b.run_id,s.attempt_id,p.participant_id,
        coalesce(r.scoring_leaf_id,''),coalesce(i.candidate_student_id,''),coalesce(i.outcome,''),i.earned_units
        FROM decision_cards b JOIN decision_inputs i USING(tenant_id,assessment_id,card_id)
        JOIN submissions s USING(tenant_id,assessment_id,run_id)
        JOIN assessment_participants p ON (p.tenant_id,p.assessment_id,p.participant_id,p.current_attempt_id)=
            (s.tenant_id,s.assessment_id,s.participant_id,s.attempt_id)
        LEFT JOIN question_results r ON (r.tenant_id,r.assessment_id,r.attempt_id,r.result_id)=
            (b.tenant_id,b.assessment_id,s.attempt_id,b.result_id)
        WHERE b.tenant_id=$1 AND b.assessment_id=$2 AND b.card_id=$3 AND b.expected_version=$4
        AND b.state IN ('pending','deferred') AND p.retired_at IS NULL AND s.lifecycle_state<>'superseded'
        AND ((b.domain='ingest_identity' AND b.participant_id=p.participant_id AND s.attempt_no=$4)
          OR (b.domain='review_result' AND r.version=$4 AND r.evidence_revision=s.page_set_revision
              AND NOT r.teacher_locked AND s.lifecycle_state='awaiting_decision'))`,
		c.Tenant, c.a.AssessmentID, in.Card, in.Expected).Scan(&d.kind, &d.state, &d.run, &d.attempt, &d.participant,
		&d.leaf, &d.student, &d.outcome, &d.earned)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, ErrConflict
	}
	if err != nil {
		return d, err
	}
	if d.state == "deferred" && in.Option != "resume" {
		return d, ErrConflict
	}
	if !slices.Contains(options(d.kind, d.state, d.outcome), in.Option) {
		return d, ErrInvalid
	}
	return d, nil
}

func (s *Service) Decide(ctx context.Context, actor Actor, id string, in Decision) (Receipt, error) {
	return s.change(ctx, actor, id, "decide", in.RequestID, in, func(c *command) error {
		d, err := c.readCard(in)
		if err != nil {
			return err
		}
		c.out.CardID = in.Card
		c.out.Version = in.Expected
		if in.Option == "resume" {
			return c.resume(in.Card)
		}
		err = check(c.q.ResolveCard(c, db.ResolveCardParams{TenantID: c.Tenant, CardID: in.Card, ExpectedVersion: in.Expected,
			RunID: d.run, RequestID: &in.RequestID, DecidedBy: &c.User, Choice: &in.Option}))
		if err != nil {
			return err
		}
		c.out.State = "resolved"
		switch in.Option {
		case "defer":
			c.out.State = "deferred"
		case "bind":
			if err = c.bind(d.participant, d.student); err != nil {
				return err
			}
		case "confirm", "request_evidence", "manual_review":
			target := Target{Request: in.Request, Attempt: d.attempt, Run: d.run, Leaf: d.leaf, Expected: in.Expected, Reason: in.Option}
			if in.Option == "request_evidence" {
				d.outcome = "unreadable"
				d.earned = nil
			}
			if in.Option == "manual_review" {
				d.outcome = "ungraded"
				d.earned = nil
			}
			return c.score(Score{Target: target, Outcome: d.outcome, Earned: d.earned}, "teacher", false)
		}
		if err = c.refreshAttempts(""); err != nil {
			return err
		}
		return c.invalidate()
	})
}

// Deferred decisions are permanent records. Retire and reissue their exact
// typed inputs so an old browser cannot choose an option on a resumed card.
func (c *command) resume(old string) error {
	next := uuid.NewString()
	err := checkTag(c.tx.Exec(c, `WITH old AS (
        UPDATE decision_cards SET state='superseded' WHERE tenant_id=$1 AND assessment_id=$2
        AND card_id=$3 AND state='deferred' RETURNING *)
        INSERT INTO decision_cards(tenant_id,assessment_id,card_id,domain,participant_id,result_id,run_id,
            expected_version,dedup_key)
        SELECT tenant_id,assessment_id,$4,domain,participant_id,result_id,run_id,expected_version,dedup_key FROM old`,
		c.Tenant, c.a.AssessmentID, old, next))
	if err != nil {
		return err
	}
	for _, sql := range []string{
		`INSERT INTO decision_inputs SELECT tenant_id,assessment_id,$4,kind,candidate_student_id,outcome,earned_units
          FROM decision_inputs WHERE tenant_id=$1 AND assessment_id=$2 AND card_id=$3`,
		`INSERT INTO duplicate_pages SELECT tenant_id,assessment_id,$4,page_id
          FROM duplicate_pages WHERE tenant_id=$1 AND assessment_id=$2 AND card_id=$3`,
	} {
		if err = c.exec(sql, c.Tenant, c.a.AssessmentID, old, next); err != nil {
			return err
		}
	}
	c.out.CardID = next
	c.out.State = "pending"
	return c.invalidate()
}
