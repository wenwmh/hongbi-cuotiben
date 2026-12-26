package service

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type Release struct {
	Request
	Participant string `json:"participant_id"`
	Attempt     string `json:"attempt_id"`
	Revision    int64  `json:"input_revision"`
	Expected    int32  `json:"expected_return_no"`
}

func (s *Service) Return(ctx context.Context, actor Actor, id string, in Release) (Receipt, error) {
	return s.change(ctx, actor, id, "return", in.RequestID, in, func(c *command) error {
		if in.Revision != c.a.InputRevision || c.a.CollectionState != "sealed" {
			return ErrConflict
		}
		version, err := c.publish(in.Participant, in.Attempt, in.Expected)
		if err != nil {
			return err
		}
		c.out.ID = in.Participant
		c.out.Version = version
		return nil
	})
}

func (s *Service) Withdraw(ctx context.Context, actor Actor, id string, in Release) (Receipt, error) {
	return s.change(ctx, actor, id, "withdraw", in.RequestID, in, func(c *command) error {
		if in.Expected <= 0 {
			return ErrInvalid
		}
		// The pointer trigger withdraws the exact snapshot and reverses all
		// its active contributions. Withdrawal stays available after departure.
		return checkTag(c.tx.Exec(c, `UPDATE assessment_participants SET current_return_no=NULL
            WHERE tenant_id=$1 AND assessment_id=$2 AND participant_id=$3
            AND current_return_no=$4 AND current_attempt_id=$5`, c.Tenant, id, in.Participant, in.Expected, in.Attempt))
	})
}

func (c *command) publish(participant, attempt string, expected int32) (int32, error) {
	a := c.a
	var student string
	var version int32
	err := c.row(`SELECT u.student_id,1+coalesce((SELECT max(return_no) FROM participant_returns
        WHERE tenant_id=$1 AND assessment_id=$2 AND participant_id=$3),0)
        FROM active_audience u JOIN assessment_participants p USING(tenant_id,assessment_id,participant_id)
        JOIN attempt_readiness r USING(tenant_id,assessment_id,participant_id)
        JOIN submissions s USING(tenant_id,assessment_id,participant_id,attempt_id)
        WHERE u.tenant_id=$1 AND u.assessment_id=$2 AND u.participant_id=$3 AND r.attempt_id=$4
        AND coalesce(p.current_return_no,0)=$5 AND s.lifecycle_state='graded'
        AND NOT r.blocked AND NOT r.reviewing AND r.complete`, c.Tenant, a.AssessmentID, participant, attempt, expected).Scan(&student, &version)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrConflict
	}
	if err != nil {
		return 0, err
	}
	r := db.RecordReturnParams{TenantID: c.Tenant, AssessmentID: a.AssessmentID, ParticipantID: participant,
		ReturnNo: version, AttemptID: attempt, StudentID: student, InputRevision: a.InputRevision}
	if err = c.q.RecordReturn(c, r); err != nil {
		return 0, err
	}
	if err = check(c.q.ActivateReturn(c, db.ActivateReturnParams{TenantID: c.Tenant, AssessmentID: a.AssessmentID,
		ParticipantID: participant, CurrentReturnNo: &version})); err != nil {
		return 0, err
	}
	return version, c.postMistakes(r)
}

type contribution struct {
	LearningItem string
	Slot         string
	Result       string
	Version      int32
}

func (c *command) postMistakes(r db.RecordReturnParams) error {
	if c.a.Category == "drill" {
		return nil
	}
	rows, err := c.tx.Query(c, `SELECT DISTINCT ON (i.learning_item_id,i.assessment_item_id)
            i.learning_item_id,i.assessment_item_id,q.result_id,q.version
        FROM question_results q JOIN assessment_items i USING(tenant_id,assessment_id,assessment_item_id)
        WHERE q.tenant_id=$1 AND q.assessment_id=$2 AND q.attempt_id=$3
          AND q.outcome IN ('wrong','partial','blank')
        ORDER BY i.learning_item_id,i.assessment_item_id,q.scoring_leaf_id`, c.Tenant, r.AssessmentID, r.AttemptID)
	if err != nil {
		return err
	}
	facts, err := pgx.CollectRows(rows, pgx.RowToStructByPos[contribution])
	if err != nil {
		return err
	}
	for _, f := range facts {
		key := db.GetMistakeByKeyParams{TenantID: c.Tenant, AuthorizationScopeID: c.a.AuthorizationScopeID,
			StudentID: r.StudentID, TermID: c.a.TermID, LearningItemID: f.LearningItem}
		err = c.q.EnsureMistake(c, db.EnsureMistakeParams{TenantID: c.Tenant, MistakeID: uuid.NewString(),
			AuthorizationScopeID: key.AuthorizationScopeID, StudentID: r.StudentID, TermID: key.TermID, LearningItemID: f.LearningItem})
		if err != nil {
			return err
		}
		bucket, err := c.q.GetMistakeByKey(c, key)
		if err != nil {
			return err
		}
		err = c.q.RecordMistake(c, db.RecordMistakeParams{TenantID: c.Tenant, EventID: uuid.NewString(),
			MistakeID: bucket.MistakeID, AuthorizationScopeID: key.AuthorizationScopeID, StudentID: r.StudentID,
			TermID: key.TermID, LearningItemID: f.LearningItem, AssessmentID: r.AssessmentID, ParticipantID: r.ParticipantID,
			ReturnNo: r.ReturnNo, AttemptID: r.AttemptID, AssessmentItemID: f.Slot, ResultID: f.Result, ResultVersion: f.Version})
		if err != nil {
			return err
		}
	}
	return nil
}

type Drill struct {
	Request
	Event    string `json:"origin_event_id"`
	Attempt  int32  `json:"drill_attempt"`
	Mastered *bool  `json:"mastered"`
}

func (s *Service) RecordDrill(ctx context.Context, actor Actor, id string, in Drill) (Receipt, error) {
	if in.Attempt <= 0 || in.Mastered == nil {
		return Receipt{}, ErrInvalid
	}
	return s.change(ctx, actor, id, "drill", in.RequestID, in, func(c *command) error {
		var mistake, student string
		err := c.row(`SELECT m.mistake_id,m.student_id FROM student_mistake_occurrences m
            JOIN authorized_returns USING(tenant_id,assessment_id,participant_id,student_id,attempt_id,return_no)
            WHERE m.tenant_id=$1 AND m.assessment_id=$2 AND m.event_id=$3 AND m.reversed_at IS NULL FOR UPDATE OF m`,
			c.Tenant, id, in.Event).Scan(&mistake, &student)
		if err != nil {
			return err
		}
		c.out.ID = mistake
		c.out.Version = in.Attempt
		return c.q.RecordDrill(c, db.RecordDrillParams{TenantID: c.Tenant, OriginMistakeID: mistake,
			OriginEventID: in.Event, TargetStudentID: student, DrillAttempt: in.Attempt, Mastered: *in.Mastered})
	})
}
