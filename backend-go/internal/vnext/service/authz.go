package service

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

func (c *command) enroll(participant, student string) error {
	if c.a.ClassID == nil {
		var valid bool
		err := c.row(`SELECT EXISTS(SELECT FROM users WHERE tenant_id=$1 AND user_id=$2
            AND role='student' AND disabled_at IS NULL)`, c.Tenant, student).Scan(&valid)
		if err != nil {
			return err
		}
		if !valid {
			return ErrForbidden
		}
		return nil
	}
	tag, err := c.tx.Exec(c, `INSERT INTO participant_enrollments
        SELECT m.tenant_id,$2,$3,m.class_id,m.user_id,m.valid_from,m.member_version FROM memberships m
        JOIN users u USING(tenant_id,user_id)
        WHERE m.tenant_id=$1 AND m.class_id=$4 AND m.user_id=$5 AND m.role='student'
        AND u.role='student' AND u.disabled_at IS NULL AND m.valid_from<=statement_timestamp()
        AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp())`,
		c.Tenant, c.a.AssessmentID, participant, c.a.ClassID, student)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrForbidden
	}
	return nil
}

func (c *command) studentAccess() error {
	var ok bool
	err := c.row(`SELECT EXISTS(SELECT FROM active_audience WHERE tenant_id=$1 AND assessment_id=$2 AND student_id=$3)`,
		c.Tenant, c.a.AssessmentID, c.User).Scan(&ok)
	if err != nil {
		return err
	}
	if !ok {
		return ErrForbidden
	}
	return nil
}

type Visibility struct {
	Request
	Show *bool `json:"show_answers"`
}

func (s *Service) SetVisibility(ctx context.Context, actor Actor, id string, in Visibility) (Receipt, error) {
	if in.Show == nil {
		return Receipt{}, ErrInvalid
	}
	return s.change(ctx, actor, id, "visibility", in.RequestID, in, func(c *command) error {
		return c.exec("UPDATE assessments SET show_answers=$3 WHERE tenant_id=$1 AND assessment_id=$2",
			c.Tenant, id, *in.Show)
	})
}

// No general object serializer is used for student responses. Each nested
// array is built from public fields of the frozen revision. Internal standards,
// evidence, storage references, edits and teacher annotations never enter it.
const publicItems = `SELECT coalesce(jsonb_agg(
    jsonb_build_object('id',i.assessment_item_id,'stem',coalesce(q.stem_latex,f.stem_latex),
    'section_title',b.section_title,'display_no',b.display_no,'option_layout',q.option_layout,
    'option_media_mode',q.option_media_mode,
    'parts',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',part_id,'stem',stem_latex,
        'option_media_mode',option_media_mode) ORDER BY position),'[]')
        FROM question_parts WHERE tenant_id=i.tenant_id AND revision_id=i.revision_id),
    'options',(SELECT coalesce(jsonb_agg(jsonb_build_object('part_id',part_id,'key',option_key,
        'text',content_latex) ORDER BY owner_key,option_key),'[]')
        FROM question_options WHERE tenant_id=i.tenant_id AND revision_id=i.revision_id),
    'figures',(SELECT coalesce(jsonb_agg(jsonb_build_object('scope',g.scope,'part_id',g.part_id,
        'option_key',g.option_key,'panel_index',g.panel_index,'panel_label',g.panel_label,
        'svg',g.svg_content,'png',encode(pic.contents,'base64')) ORDER BY g.scope,g.owner_key,g.option_key,g.panel_index),'[]')
        FROM question_figures g LEFT JOIN clean_illustrations pic
        ON pic.tenant_id=g.tenant_id AND pic.asset_key=g.raster_asset_key
        WHERE g.tenant_id=i.tenant_id AND g.revision_id=i.revision_id AND g.provenance->>'approval' IN ('manual','reviewed')))
    || CASE WHEN $3 THEN jsonb_build_object('answer',q.answer_latex,'analysis',q.analysis_latex) ELSE '{}' END
    ORDER BY i.order_index),'[]')
    FROM assessment_items i LEFT JOIN paper_items b USING(tenant_id,paper_revision_id,paper_item_id,revision_id)
    LEFT JOIN question_revisions q ON q.tenant_id=i.tenant_id AND q.revision_id=i.revision_id
    LEFT JOIN free_items f ON f.tenant_id=i.tenant_id AND f.free_item_id=i.free_item_id
    WHERE i.tenant_id=$1 AND i.assessment_id=$2`

type StudentView struct {
	Participant string          `json:"participant_id"`
	Attempt     *string         `json:"attempt_id,omitempty"`
	Items       json.RawMessage `json:"items"`
	Version     int32           `json:"return_no,omitempty"`
	Results     json.RawMessage `json:"results,omitempty"`
	Mistakes    json.RawMessage `json:"mistakes,omitempty"`
}

func (s *Service) Assignment(ctx context.Context, actor Actor, id string) (StudentView, error) {
	return s.studentView(ctx, actor, id, false)
}
func (s *Service) Feedback(ctx context.Context, actor Actor, id string) (StudentView, error) {
	return s.studentView(ctx, actor, id, true)
}

func (s *Service) studentView(ctx context.Context, actor Actor, id string, feedback bool) (StudentView, error) {
	var view StudentView
	_, err := s.run(ctx, actor, func(c *command) error {
		if c.role != "student" {
			return ErrForbidden
		}
		if err := c.root(id, true); err != nil {
			return err
		}
		if err := c.studentAccess(); err != nil {
			return err
		}
		if !feedback && (c.a.DeliveryMode != "online_submit" || c.a.CollectionState == "draft" || c.a.CollectionState == "archived") {
			return ErrForbidden
		}
		err := c.row(`SELECT participant_id,current_attempt_id FROM assessment_participants
            WHERE tenant_id=$1 AND assessment_id=$2 AND student_id=$3 AND retired_at IS NULL`,
			c.Tenant, id, c.User).Scan(&view.Participant, &view.Attempt)
		if err != nil {
			return err
		}
		show := false
		if feedback {
			release, err := c.q.GetAuthorizedReturn(c, db.GetAuthorizedReturnParams{TenantID: c.Tenant, AssessmentID: id, StudentID: c.User})
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrForbidden
			}
			if err != nil {
				return err
			}
			view.Version = release.ReturnNo
			show = release.ShowAnswers
			if err = c.feedback(&view); err != nil {
				return err
			}
		}
		return c.row(publicItems, c.Tenant, id, show).Scan(&view.Items)
	})
	if err != nil {
		return StudentView{}, err
	}
	return view, nil
}

func (c *command) feedback(v *StudentView) error {
	err := c.row(`SELECT jsonb_agg(jsonb_build_object('item_id',r.assessment_item_id,'leaf_id',r.scoring_leaf_id,
        'outcome',e.outcome,'earned_units',e.earned_units,'max_units',e.max_units) ORDER BY r.scoring_leaf_id)
        FROM returned_results rr JOIN result_events e USING(tenant_id,assessment_id,result_id)
        JOIN question_results r USING(tenant_id,assessment_id,result_id)
        WHERE rr.tenant_id=$1 AND rr.assessment_id=$2 AND rr.participant_id=$3 AND rr.return_no=$4
        AND e.version=rr.result_version`, c.Tenant, c.a.AssessmentID, v.Participant, v.Version).Scan(&v.Results)
	if err != nil {
		return err
	}
	// Count only active contributions visible to this student. A bucket is
	// already unique by scope, quarter, student and frozen learning item.
	return c.row(`WITH current_slots AS (
        SELECT * FROM student_mistake_occurrences WHERE tenant_id=$1 AND assessment_id=$2
            AND participant_id=$3 AND return_no=$4 AND reversed_at IS NULL
    ), totals AS (
        SELECT mistake_id,count(*) AS wrong_count,max(occurred_at) AS last_wrong_at
        FROM student_mistake_occurrences m JOIN authorized_returns
            USING(tenant_id,assessment_id,student_id,participant_id,return_no,attempt_id)
        WHERE m.tenant_id=$1 AND m.reversed_at IS NULL AND mistake_id IN (SELECT mistake_id FROM current_slots)
        GROUP BY mistake_id
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('item_id',s.assessment_item_id,
        'mistake_id',s.mistake_id,'event_id',s.event_id,'term_id',s.term_id,
        'wrong_count',t.wrong_count,'last_wrong_at',t.last_wrong_at,'mastered',d.mastered)
        ORDER BY s.assessment_item_id),'[]')
    FROM current_slots s JOIN totals t USING(mistake_id)
    LEFT JOIN LATERAL (SELECT mastered FROM drill_attempts WHERE tenant_id=$1
        AND origin_mistake_id=s.mistake_id AND target_student_id=s.student_id
        ORDER BY drill_attempt DESC LIMIT 1) d ON true`,
		c.Tenant, c.a.AssessmentID, v.Participant, v.Version).Scan(&v.Mistakes)
}
