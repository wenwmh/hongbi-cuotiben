package service

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type Target struct {
	Request
	Attempt  string `json:"attempt_id"`
	Run      string `json:"run_id"`
	Leaf     string `json:"scoring_leaf_id"`
	Expected int32  `json:"expected_version"`
	Reason   string `json:"reason"`
}
type Score struct {
	Target
	Outcome string `json:"outcome"`
	Earned  *int32 `json:"earned_units"`
}

type gradingTarget struct {
	participant, slot, state string
	evidence, version        int32
	max                      *int32
	result                   string
	locked                   bool
}

func (c *command) target(in Target) (gradingTarget, error) {
	var t gradingTarget
	if strings.TrimSpace(in.Reason) == "" || in.Expected < 0 {
		return t, ErrInvalid
	}
	err := c.row(`SELECT p.participant_id,l.assessment_item_id,s.lifecycle_state,s.page_set_revision,
        l.max_units,coalesce(r.result_id,''),coalesce(r.version,0),coalesce(r.teacher_locked,false)
        FROM submissions s JOIN assessment_participants p USING(tenant_id,assessment_id,participant_id)
        JOIN scoring_leaves l USING(tenant_id,assessment_id)
        LEFT JOIN question_results r ON r.tenant_id=s.tenant_id AND r.assessment_id=s.assessment_id
            AND r.attempt_id=s.attempt_id AND r.scoring_leaf_id=l.scoring_leaf_id
        WHERE s.tenant_id=$1 AND s.assessment_id=$2 AND s.attempt_id=$3 AND s.run_id=$4
        AND s.attempt_id=p.current_attempt_id AND p.retired_at IS NULL AND l.scoring_leaf_id=$5
        AND s.lifecycle_state IN ('grading','graded','awaiting_decision')
        AND (r.result_id IS NULL OR r.evidence_revision=s.page_set_revision)`,
		c.Tenant, c.a.AssessmentID, in.Attempt, in.Run, in.Leaf).Scan(&t.participant, &t.slot, &t.state, &t.evidence,
		&t.max, &t.result, &t.version, &t.locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return t, ErrConflict
	}
	if err != nil {
		return t, err
	}
	if t.version != in.Expected {
		return t, ErrConflict
	}
	return t, nil
}

func validScore(outcome string, earned, max *int32) bool {
	switch outcome {
	case "ungraded", "unreadable", "missing", "exempt":
		return earned == nil
	case "partial", "correct", "blank", "wrong":
		if max == nil {
			return earned == nil
		}
		if earned == nil {
			return false
		}
		switch outcome {
		case "partial":
			return *earned > 0 && *earned < *max
		case "correct":
			return *earned == *max
		default:
			return *earned == 0
		}
	}
	return false
}

func (s *Service) Grade(ctx context.Context, actor Actor, id string, in Score) (Receipt, error) {
	return s.change(ctx, actor, id, "grade", in.RequestID, in, func(c *command) error {
		return c.score(in, "teacher", false)
	})
}

// A raw worker has no independent review receipt. Route it to teacher review.
func (s *Service) WorkerScore(ctx context.Context, actor Actor, id string, in Score) (Receipt, error) {
	return s.Propose(ctx, actor, id, in)
}

// Propose records a candidate alongside a non-scoring version. Until a
// teacher confirms it the result cannot contribute to a report or release.
func (s *Service) Propose(ctx context.Context, actor Actor, id string, in Score) (Receipt, error) {
	return s.change(ctx, actor, id, "propose", in.RequestID, in, func(c *command) error {
		return c.score(in, "worker", true)
	})
}

func (s *Service) Undo(ctx context.Context, actor Actor, id string, in Target) (Receipt, error) {
	return s.change(ctx, actor, id, "undo", in.RequestID, in, func(c *command) error {
		t, err := c.target(in)
		if err != nil {
			return err
		}
		if t.version < 2 {
			return ErrConflict
		}
		err = check(c.q.UndoScore(c, db.UndoScoreParams{TenantID: c.Tenant, AssessmentID: id, ResultID: t.result,
			Version: t.version, ActorID: c.User, RequestID: in.RequestID, Reason: in.Reason}))
		if err != nil {
			return err
		}
		if err = c.retireReviews(t.result); err != nil {
			return err
		}
		return c.afterScore(t, in.Attempt)
	})
}

func (c *command) retireReviews(result string) error {
	return c.exec(`UPDATE decision_cards SET state='superseded' WHERE tenant_id=$1 AND assessment_id=$2
        AND result_id=$3 AND state IN ('pending','deferred')`, c.Tenant, c.a.AssessmentID, result)
}

func (c *command) score(in Score, action string, propose bool) error {
	t, err := c.target(in.Target)
	if err != nil {
		return err
	}
	if action == "worker" && (t.locked || t.state != "grading") {
		return ErrConflict
	}
	if !validScore(in.Outcome, in.Earned, t.max) {
		return ErrInvalid
	}
	if action == "reviewed" {
		if t.locked || (t.state != "grading" && (t.state != "awaiting_decision" || t.version != 0)) {
			return ErrConflict
		}
		action = "worker"
	}
	candidate := in
	if propose {
		if in.Outcome == "ungraded" || in.Outcome == "exempt" {
			return ErrInvalid
		}
		in.Outcome = "ungraded"
		in.Earned = nil
	}
	if t.version == 0 {
		t.result = uuid.NewString()
		err = c.q.CreateResult(c, db.CreateResultParams{TenantID: c.Tenant, AssessmentID: c.a.AssessmentID,
			AttemptID: in.Attempt, AssessmentItemID: t.slot, ResultID: t.result, ScoringLeafID: in.Leaf,
			Outcome: in.Outcome, MaxUnits: t.max, EarnedUnits: in.Earned, TeacherLocked: action == "teacher",
			EvidenceRevision: t.evidence, Action: action, ActorID: c.User, RequestID: in.RequestID, Reason: in.Reason})
	} else if action == "teacher" {
		err = check(c.q.TeacherScore(c, db.TeacherScoreParams{TenantID: c.Tenant, AssessmentID: c.a.AssessmentID,
			ResultID: t.result, Version: t.version, Outcome: in.Outcome, EarnedUnits: in.Earned, ActorID: c.User,
			RequestID: in.RequestID, Reason: in.Reason}))
	} else {
		err = check(c.q.WorkerScore(c, db.WorkerScoreParams{TenantID: c.Tenant, AssessmentID: c.a.AssessmentID,
			ResultID: t.result, Version: t.version, Outcome: in.Outcome, EarnedUnits: in.Earned, ActorID: c.User,
			RequestID: in.RequestID, Reason: in.Reason, RunID: in.Run}))
	}
	if err != nil {
		return err
	}
	if err = c.retireReviews(t.result); err != nil {
		return err
	}
	if propose {
		card := db.CreateCardParams{TenantID: c.Tenant, CardID: uuid.NewString(), Domain: "review_result",
			AssessmentID: &c.a.AssessmentID, RunID: in.Run, ResultID: &t.result, ExpectedVersion: t.version + 1,
			DedupKey: groupKey(c.a.AssessmentID, in.Run, t.result)}
		if err = c.q.CreateCard(c, card); err != nil {
			return err
		}
		if err = c.exec(`INSERT INTO decision_inputs(tenant_id,assessment_id,card_id,kind,outcome,earned_units)
            VALUES ($1,$2,$3,'score',$4,$5)`, c.Tenant, c.a.AssessmentID, card.CardID, candidate.Outcome, candidate.Earned); err != nil {
			return err
		}
		c.out.CardID = card.CardID
	}
	return c.afterScore(t, in.Attempt)
}

func (c *command) afterScore(t gradingTarget, attempt string) error {
	c.out.ID = t.result
	c.out.Version = t.version + 1
	if err := c.refreshAttempts(attempt); err != nil {
		return err
	}
	if err := c.invalidate(); err != nil {
		return err
	}
	var current *int32
	var active bool
	err := c.row(`SELECT p.current_return_no,u.student_id IS NOT NULL FROM assessment_participants p
        LEFT JOIN active_audience u USING(tenant_id,assessment_id,participant_id)
        WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND p.participant_id=$3`,
		c.Tenant, c.a.AssessmentID, t.participant).Scan(&current, &active)
	if err != nil || current == nil {
		return err
	}
	if !active {
		return c.exec(`UPDATE assessment_participants SET current_return_no=NULL
            WHERE tenant_id=$1 AND assessment_id=$2 AND participant_id=$3`, c.Tenant, c.a.AssessmentID, t.participant)
	}
	_, err = c.publish(t.participant, attempt, *current)
	return err
}
