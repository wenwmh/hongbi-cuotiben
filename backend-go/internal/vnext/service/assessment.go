package service

import (
	"context"
	"strings"

	"github.com/google/uuid"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type Leaf struct {
	ID       string `json:"id"`
	Standard string `json:"standard"`
	Max      *int32 `json:"max_units"`
	Source   string `json:"score_source"`
}

type Item struct {
	ID     string `json:"id"`
	Stem   string `json:"stem"`
	Leaves []Leaf `json:"leaves"`
}

type Assessment struct {
	Title    string  `json:"title"`
	ClassID  string  `json:"class_id"`
	ID       string  `json:"id"`
	Scope    string  `json:"scope_id"`
	Term     string  `json:"term_id"`
	Category string  `json:"category"`
	Delivery string  `json:"delivery_mode"`
	Mode     string  `json:"scoring_mode"`
	Binding  string  `json:"binding_mode"`
	Paper    *string `json:"paper_revision_id"`
	Items    []Item  `json:"items"`
}

func (s *Service) CreateAssessment(ctx context.Context, actor Actor, in Assessment) (Receipt, error) {
	if in.Binding != "" && (in.ID == "" || in.Category == "drill" || (in.Binding == "free") != (in.Paper == nil)) {
		return Receipt{}, ErrInvalid
	}
	return s.run(ctx, actor, func(c *command) error { return c.createAssessment(in) })
}

func (c *command) createAssessment(in Assessment) error {
	if err := c.teacher(); err != nil {
		return err
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.Binding == "" {
		if err := c.quickStart(&in); err != nil {
			return err
		}
	}
	if in.Title == "" {
		in.Title = "未命名测评"
	}
	kind, err := c.scope(in.Scope)
	if err != nil {
		return err
	}
	var class *string
	if kind == "class" {
		class = &in.Scope
	}
	var quarter bool
	if err = c.row("SELECT granularity='quarter' FROM academic_terms WHERE tenant_id=$1 AND term_id=$2",
		c.Tenant, in.Term).Scan(&quarter); err != nil {
		return err
	}
	if !quarter {
		return ErrInvalid
	}
	err = c.q.CreateAssessment(c, db.CreateAssessmentParams{TenantID: c.Tenant, AssessmentID: in.ID, OwnerID: c.User,
		AuthorizationScopeID: in.Scope, ScopeKind: kind, ClassID: class, TermID: in.Term, Category: in.Category,
		DeliveryMode: in.Delivery, BindingMode: in.Binding, PaperRevisionID: in.Paper, ScoringMode: in.Mode})
	if err != nil {
		return err
	}
	if err = c.exec("INSERT INTO assessment_details(tenant_id,assessment_id,title) VALUES($1,$2,$3)", c.Tenant, in.ID, in.Title); err != nil {
		return err
	}
	if err = c.freezeItems(in); err != nil {
		return err
	}
	c.out = Receipt{ID: in.ID, State: "open", Revision: 2}
	return check(c.q.ChangeCollectionState(c, db.ChangeCollectionStateParams{TenantID: c.Tenant, AssessmentID: in.ID,
		CollectionState: "open", InputRevision: 1}))
}

func (c *command) freezeItems(in Assessment) error {
	items := in.Items
	var slots []db.PaperItem
	if in.Paper != nil {
		var owned bool
		err := c.row(`SELECT p.owner_id=$3 AND p.archived_at IS NULL FROM published_papers r JOIN papers p
            USING(tenant_id,paper_id) WHERE r.tenant_id=$1 AND r.paper_revision_id=$2`, c.Tenant, in.Paper, c.User).Scan(&owned)
		if err != nil {
			return err
		}
		if !owned {
			return ErrForbidden
		}
		slots, err = c.q.ListPaperItems(c, db.ListPaperItemsParams{TenantID: c.Tenant, PaperRevisionID: *in.Paper})
		if err != nil {
			return err
		}
		if len(items) == 0 {
			for _, slot := range slots {
				revision, err := c.q.GetQuestionRevision(c, db.GetQuestionRevisionParams{TenantID: c.Tenant, RevisionID: slot.RevisionID})
				if err != nil {
					return err
				}
				if revision.AnswerLatex == nil {
					return ErrInvalid
				}
				leaf := Leaf{ID: slot.PaperItemID, Standard: *revision.AnswerLatex}
				if in.Mode == "points" {
					leaf.Max = slot.MaxUnits
					leaf.Source = slot.ScoreSource
				}
				items = append(items, Item{ID: slot.PaperItemID, Leaves: []Leaf{leaf}})
			}
		}
		if len(items) != len(slots) {
			return ErrInvalid
		}
	}
	if len(items) == 0 {
		return ErrInvalid
	}
	for i, item := range items {
		if item.ID == "" || len(item.Leaves) == 0 {
			return ErrInvalid
		}
		params := db.AddAssessmentItemParams{TenantID: c.Tenant, AssessmentID: in.ID, AssessmentItemID: item.ID,
			OrderIndex: int32(i + 1), BindingMode: in.Binding, PaperRevisionID: in.Paper}
		if in.Paper == nil {
			if strings.TrimSpace(item.Stem) == "" {
				return ErrInvalid
			}
			id := uuid.NewString()
			if err := c.q.CreateFreeItem(c, db.CreateFreeItemParams{TenantID: c.Tenant, AssessmentID: in.ID,
				FreeItemID: id, StemLatex: item.Stem}); err != nil {
				return err
			}
			params.FreeItemID = &id
		} else {
			slot := slots[i]
			if slot.PaperItemID != item.ID || item.Stem != "" {
				return ErrInvalid
			}
			params.PaperItemID = &slot.PaperItemID
			params.RevisionID = &slot.RevisionID
		}
		if err := c.q.AddAssessmentItem(c, params); err != nil {
			return err
		}
		var total int64
		for pos, leaf := range item.Leaves {
			if leaf.ID == "" || strings.TrimSpace(leaf.Standard) == "" || (in.Mode == "points") != (leaf.Max != nil) {
				return ErrInvalid
			}
			if leaf.Max == nil {
				leaf.Source = "unknown"
			} else {
				total += int64(*leaf.Max)
			}
			if err := c.q.AddScoringLeaf(c, db.AddScoringLeafParams{TenantID: c.Tenant, AssessmentID: in.ID,
				AssessmentItemID: item.ID, ScoringLeafID: leaf.ID, ScoringMode: in.Mode, StandardRevision: 1,
				Standard: leaf.Standard, MaxUnits: leaf.Max, ScoreSource: leaf.Source}); err != nil {
				return err
			}
			if err := c.exec("INSERT INTO leaf_positions VALUES($1,$2,$3,$4)", c.Tenant, in.ID, leaf.ID, pos+1); err != nil {
				return err
			}
		}
		if in.Paper != nil && in.Mode == "points" && slots[i].MaxUnits != nil && total != int64(*slots[i].MaxUnits) {
			return ErrInvalid
		}
	}
	return nil
}

type Participant struct {
	Request
	ID        string  `json:"participant_id"`
	Student   *string `json:"student_id"`
	Label     string  `json:"label"`
	Exemption string  `json:"exemption_reason"`
}

func (c *command) collecting() bool {
	return c.a.CollectionState == "open" || c.a.CollectionState == "reopened"
}

func (s *Service) AddParticipant(ctx context.Context, actor Actor, id string, in Participant) (Receipt, error) {
	return s.change(ctx, actor, id, "add", in.RequestID, in, func(c *command) error {
		if !c.collecting() {
			return ErrConflict
		}
		if in.ID == "" || strings.TrimSpace(in.Label) == "" || (in.Student == nil && c.a.DeliveryMode == "online_submit") {
			return ErrInvalid
		}
		if err := c.q.AddParticipant(c, db.AddParticipantParams{TenantID: c.Tenant, AssessmentID: id, ParticipantID: in.ID,
			StudentID: in.Student, Label: in.Label}); err != nil {
			return err
		}
		if in.Student != nil {
			if err := c.enroll(in.ID, *in.Student); err != nil {
				return err
			}
		}
		if in.Exemption != "" {
			if err := c.exec("INSERT INTO participant_exemptions VALUES ($1,$2,$3,$4)", c.Tenant, id, in.ID, in.Exemption); err != nil {
				return err
			}
		}
		c.out.ID = in.ID
		return c.invalidate()
	})
}

type Submission struct {
	Request
	Participant string   `json:"participant_id"`
	Previous    *string  `json:"previous_attempt_id"`
	Pages       [][]byte `json:"pages"`
}

func (s *Service) Submit(ctx context.Context, actor Actor, id string, in Submission) (Receipt, error) {
	if len(in.Pages) == 0 {
		return Receipt{}, ErrInvalid
	}
	pages := make([]page, 0, len(in.Pages))
	for _, raw := range in.Pages {
		p, err := readPage(raw)
		if err != nil {
			return Receipt{}, err
		}
		pages = append(pages, p)
	}
	return s.change(ctx, actor, id, "submit", in.RequestID, in, func(c *command) error {
		if !c.collecting() {
			return ErrConflict
		}
		var student *string
		var matches bool
		var attemptNo int32
		err := c.row(`SELECT p.student_id, p.current_attempt_id IS NOT DISTINCT FROM $4::text,
            1+coalesce((SELECT max(s.attempt_no) FROM submissions s WHERE s.tenant_id=p.tenant_id
                AND s.assessment_id=p.assessment_id AND s.participant_id=p.participant_id),0)
            FROM assessment_participants p WHERE tenant_id=$1 AND assessment_id=$2 AND participant_id=$3
            AND retired_at IS NULL AND NOT EXISTS (SELECT FROM participant_exemptions e
                WHERE e.tenant_id=$1 AND e.assessment_id=$2 AND e.participant_id=$3)`,
			c.Tenant, id, in.Participant, in.Previous).Scan(&student, &matches, &attemptNo)
		if err != nil {
			return err
		}
		if c.role == "student" && (c.a.DeliveryMode != "online_submit" || student == nil || *student != actor.User) {
			return ErrForbidden
		}
		if !matches {
			return ErrConflict
		}
		if in.Previous != nil {
			if err = c.supersedeAttempt(*in.Previous); err != nil {
				return err
			}
		}
		attempt, run := uuid.NewString(), uuid.NewString()
		if err = c.q.CreateAttempt(c, db.CreateAttemptParams{TenantID: c.Tenant, AssessmentID: id, ParticipantID: in.Participant,
			AttemptID: attempt, AttemptNo: attemptNo, RunID: run}); err != nil {
			return err
		}
		for i, p := range pages {
			if _, err = c.savePage(p, &attempt, int32(i+1)); err != nil {
				return err
			}
		}
		err = check(c.q.SetCurrentAttempt(c, db.SetCurrentAttemptParams{TenantID: c.Tenant, AssessmentID: id,
			ParticipantID: in.Participant, CurrentAttemptID: &attempt, PreviousAttemptID: in.Previous}))
		if err != nil {
			return err
		}
		if c.a.DeliveryMode == "online_submit" || c.a.CollectionState == "reopened" {
			if err = c.detectDuplicates(); err != nil {
				return err
			}
		}
		c.out.ID = attempt
		c.out.Version = attemptNo
		if c.role != "student" {
			c.out.RunID = run
		}
		return c.invalidate()
	})
}

type Collection struct {
	Request
	Revision int64  `json:"input_revision"`
	State    string `json:"state"`
}

func (s *Service) Collect(ctx context.Context, actor Actor, id string, in Collection) (Receipt, error) {
	return s.change(ctx, actor, id, "collect", in.RequestID, in, func(c *command) error {
		if in.Revision != c.a.InputRevision {
			return ErrConflict
		}
		switch in.State {
		case "sealed":
			if !c.collecting() {
				return ErrConflict
			}
			if err := c.seal(); err != nil {
				return err
			}
		case "reopened":
			if c.a.CollectionState != "sealed" {
				return ErrConflict
			}
		default:
			return ErrInvalid
		}
		c.out.State = in.State
		c.out.Revision++
		return check(c.q.ChangeCollectionState(c, db.ChangeCollectionStateParams{TenantID: c.Tenant, AssessmentID: id,
			InputRevision: in.Revision, CollectionState: in.State}))
	})
}
