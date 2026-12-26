package service

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
)

type Card struct {
	ID          string   `json:"card_id"`
	Version     int32    `json:"expected_version"`
	Kind        string   `json:"kind"`
	State       string   `json:"state"`
	Participant string   `json:"participant_id"`
	Candidate   string   `json:"candidate_student_id,omitempty"`
	Leaf        string   `json:"scoring_leaf_id,omitempty"`
	Outcome     string   `json:"outcome,omitempty"`
	Earned      *int32   `json:"earned_units,omitempty"`
	Pages       []string `json:"page_ids"`
	Options     []string `json:"options"`
	OrderIndex  int32    `json:"order_index"`
	DisplayNo   string   `json:"display_no,omitempty"`
	PartLabel   string   `json:"part_label,omitempty"`
}

type Workspace struct {
	Delivery     string          `json:"delivery_mode"`
	Students     json.RawMessage `json:"available_students,omitempty"`
	Revision     int64           `json:"input_revision"`
	Collection   string          `json:"collection_state"`
	Report       string          `json:"report_state"`
	Show         bool            `json:"show_answers"`
	Participants json.RawMessage `json:"participants"`
	Leaves       json.RawMessage `json:"leaves"`
	Cards        []Card          `json:"cards"`
}

const rosterSQL = `
SELECT coalesce(jsonb_agg(jsonb_build_object(
    'participant_id',p.participant_id,'student_id',p.student_id,'label',p.label,'exemption',x.reason,
    'return_no',p.current_return_no,'attempt_id',s.attempt_id,'run_id',s.run_id,'state',s.lifecycle_state,
    'pages',(SELECT coalesce(jsonb_agg(page_id ORDER BY logical_order),'[]') FROM document_pages d
        WHERE d.tenant_id=$1 AND d.assessment_id=$2 AND d.attempt_id=s.attempt_id),
    'results',(SELECT coalesce(jsonb_agg(jsonb_build_object('scoring_leaf_id',r.scoring_leaf_id,
        'version',r.version,'outcome',r.outcome,'earned_units',r.earned_units,'teacher_locked',r.teacher_locked,
        'origin_event_id',m.event_id,'order_index',o.order_index,'display_no',o.display_no,'part_label',o.part_label) ORDER BY o.order_index,o.part_index),'[]')
        FROM question_results r JOIN paper_order o USING(tenant_id,assessment_id,scoring_leaf_id) LEFT JOIN student_mistake_occurrences m ON m.tenant_id=r.tenant_id
            AND m.assessment_id=r.assessment_id AND m.result_id=r.result_id AND m.reversed_at IS NULL
        WHERE r.tenant_id=$1 AND r.assessment_id=$2 AND r.attempt_id=s.attempt_id)
    ) ORDER BY p.participant_id),'[]')
FROM assessment_participants p LEFT JOIN submissions s
    ON (s.tenant_id,s.assessment_id,s.attempt_id)=(p.tenant_id,p.assessment_id,p.current_attempt_id)
LEFT JOIN participant_exemptions x ON (x.tenant_id,x.assessment_id,x.participant_id)=
    (p.tenant_id,p.assessment_id,p.participant_id)
WHERE p.tenant_id=$1 AND p.assessment_id=$2 AND p.retired_at IS NULL`

func (s *Service) Workspace(ctx context.Context, actor Actor, id string) (Workspace, error) {
	var w Workspace
	_, err := s.run(ctx, actor, func(c *command) error {
		if err := c.root(id, false); err != nil {
			return err
		}
		w = Workspace{Delivery: c.a.DeliveryMode, Revision: c.a.InputRevision, Collection: c.a.CollectionState, Report: c.a.ReportState, Show: c.a.ShowAnswers}
		if c.a.ClassID != nil && c.a.DeliveryMode == "teacher_upload" && c.collecting() {
			if err := c.row(availableStudents, c.Tenant, c.a.ClassID, id).Scan(&w.Students); err != nil {
				return err
			}
		}
		if err := c.row(rosterSQL, c.Tenant, id).Scan(&w.Participants); err != nil {
			return err
		}
		err := c.row(`SELECT coalesce(jsonb_agg(jsonb_build_object('scoring_leaf_id',l.scoring_leaf_id,
            'item_id',l.assessment_item_id,'standard',l.standard,'max_units',l.max_units,
            'order_index',l.order_index,'display_no',l.display_no,
            'part_label',l.part_label) ORDER BY l.order_index,l.part_index), '[]')
            FROM paper_order l WHERE l.tenant_id=$1 AND l.assessment_id=$2`, c.Tenant, id).Scan(&w.Leaves)
		if err != nil {
			return err
		}
		rows, err := c.tx.Query(c, `SELECT b.card_id,b.expected_version,i.kind,b.state,
            coalesce(b.participant_id,s.participant_id),coalesce(i.candidate_student_id,''),
            coalesce(r.scoring_leaf_id,''),coalesce(i.outcome,''),i.earned_units,
            ARRAY(SELECT page_id FROM duplicate_pages d WHERE d.tenant_id=$1 AND d.assessment_id=$2
                AND d.card_id=b.card_id ORDER BY page_id), coalesce(o.order_index,0), coalesce(o.display_no,''),coalesce(o.part_label,'')
            FROM decision_cards b JOIN decision_inputs i USING(tenant_id,assessment_id,card_id)
            LEFT JOIN question_results r USING(tenant_id,assessment_id,result_id)
            LEFT JOIN paper_order o ON (o.tenant_id,o.assessment_id,o.scoring_leaf_id)=(r.tenant_id,r.assessment_id,r.scoring_leaf_id)
            LEFT JOIN submissions s ON (s.tenant_id,s.assessment_id,s.attempt_id)=(r.tenant_id,r.assessment_id,r.attempt_id)
            WHERE b.tenant_id=$1 AND b.assessment_id=$2 AND b.state IN ('pending','deferred') ORDER BY o.order_index,o.part_index,b.card_id`, c.Tenant, id)
		if err != nil {
			return err
		}
		w.Cards, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Card, error) {
			var card Card
			err := row.Scan(&card.ID, &card.Version, &card.Kind, &card.State, &card.Participant, &card.Candidate,
				&card.Leaf, &card.Outcome, &card.Earned, &card.Pages, &card.OrderIndex, &card.DisplayNo, &card.PartLabel)
			card.Options = options(card.Kind, card.State, card.Outcome)
			return card, err
		})
		return err
	})
	if err != nil {
		return Workspace{}, err
	}
	return w, nil
}

// Page references are scoped to a teacher's current assessment and attempt.
func (s *Service) Evidence(ctx context.Context, actor Actor, id, pageID string) ([]byte, error) {
	var data []byte
	_, err := s.run(ctx, actor, func(c *command) error {
		if err := c.root(id, false); err != nil {
			return err
		}
		return c.row(`SELECT contents FROM restricted_pages JOIN document_pages d USING(tenant_id,page_id)
            JOIN assessment_participants p ON (p.tenant_id,p.assessment_id,p.current_attempt_id)=
                (d.tenant_id,d.assessment_id,d.attempt_id)
            WHERE d.tenant_id=$1 AND d.assessment_id=$2 AND d.page_id=$3 AND p.retired_at IS NULL`,
			c.Tenant, id, pageID).Scan(&data)
	})
	if err != nil {
		return nil, err
	}
	return data, nil
}

const availableStudents = `SELECT coalesce(jsonb_agg(jsonb_build_object('id',u.user_id,'name',u.display_name)
 ORDER BY u.display_name,u.user_id),'[]')
 FROM memberships m JOIN users u USING(tenant_id,user_id)
 WHERE m.tenant_id=$1 AND m.class_id=$2 AND m.role='student' AND u.role='student' AND u.disabled_at IS NULL
 AND m.valid_from<=statement_timestamp() AND (m.valid_until IS NULL OR m.valid_until>statement_timestamp())
 AND NOT EXISTS(SELECT FROM assessment_participants p WHERE p.tenant_id=$1 AND p.assessment_id=$3
 AND p.student_id=u.user_id AND p.retired_at IS NULL)`
