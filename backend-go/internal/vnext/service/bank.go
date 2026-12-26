package service

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type Bank struct {
	Taxonomy  json.RawMessage `json:"taxonomy"`
	Questions []BankQuestion  `json:"questions"`
}
type BankQuestion struct {
	ID      string          `json:"id"`
	Version int32           `json:"version"`
	Kind    string          `json:"kind"`
	Stem    string          `json:"stem"`
	Layout  string          `json:"option_layout"`
	Media   string          `json:"option_media_mode"`
	Parts   json.RawMessage `json:"parts"`
	Options json.RawMessage `json:"options"`
	Figures json.RawMessage `json:"figures"`
	Tags    json.RawMessage `json:"tags"`
	Updated string          `json:"updated_at"`
	Cards   []FigureCard    `json:"figure_cards"`
}
type FigureCard struct {
	Deferred bool                `json:"deferred"`
	ID       string              `json:"card_id"`
	Version  int32               `json:"expected_version"`
	Panel    int16               `json:"panel_index"`
	Subject  string              `json:"subject"`
	Question string              `json:"question"`
	Pages    json.RawMessage     `json:"pages"`
	Options  []map[string]string `json:"options"`
	Proposed []map[string]any    `json:"proposed_figures"`
}

const bankSQL = `SELECT coalesce(jsonb_agg(face || jsonb_build_object(
 'id',h.question_id,'version',bank_version,'kind',CASE WHEN question_type IN ('choice','boolean','fill') THEN question_type ELSE 'written' END,
 'updated_at',created_at,'figures',CASE WHEN current_revision_id=revision_id THEN teacher ELSE coalesce((
 SELECT jsonb_agg(CASE WHEN EXISTS(SELECT FROM figure_redraw_requests req
 WHERE req.tenant_id=h.tenant_id AND req.revision_id=h.revision_id AND req.figure_id=panel->>'figure_id')
 THEN (panel-'svg_content'-'clean_illustration') || jsonb_build_object('carrier','pending')
 ELSE panel END ORDER BY pos) FROM jsonb_array_elements(teacher) WITH ORDINALITY AS panels(panel,pos)),'[]') END,
 'tags',coalesce((SELECT jsonb_agg(jsonb_build_object('node_id',node_id,'name',name,'is_primary',is_primary)
 ORDER BY is_primary DESC,node_id) FROM bank_tags t JOIN taxonomy_nodes USING(tenant_id,node_id)
 WHERE (t.tenant_id,t.revision_id)=(h.tenant_id,h.revision_id)),'[]'),
 'figure_cards',coalesce((SELECT jsonb_agg(jsonb_build_object('card_id',card_id,'expected_version',expected_version,
 'panel_index',panel_index,'subject',coalesce(nullif(panel_label,''),'配图'),'question','配图是否与原题一致？',
 'pages',jsonb_build_array(jsonb_build_object('id',page_id,'caption','原题')),
 'deferred',d.state='deferred','options',jsonb_build_array(CASE WHEN d.state='deferred'
 THEN jsonb_build_object('key','resume','label','继续核对') ELSE jsonb_build_object('key','defer','label','暂挂') END),'proposed_figures','[]'::jsonb)
 ORDER BY owner_key,f.option_key NULLS FIRST,panel_index)
 FROM decision_cards d JOIN face_panels f USING(tenant_id,revision_id,figure_id)
 WHERE (d.tenant_id,d.revision_id)=(h.tenant_id,h.revision_id) AND d.state IN ('pending','deferred') AND domain='extract_figure'),'[]'))
 ORDER BY created_at DESC,question_id),'[]')
 FROM review_heads h JOIN question_faces USING(tenant_id,revision_id)
 WHERE tenant_id=$1 AND owner_id=$2 AND ($3='' OR question_id=$3)`

func (c *command) bank(id string) ([]BankQuestion, error) {
	var questions []BankQuestion
	err := c.row(bankSQL, c.Tenant, c.User, id).Scan(&questions)
	if err == nil && id != "" && len(questions) != 1 {
		return nil, ErrNotFound
	}
	return questions, err
}
func (s *Service) Library(ctx context.Context, a Actor, id string) (Bank, error) {
	var out Bank
	_, err := s.run(ctx, a, func(c *command) error {
		if err := c.teacher(); err != nil {
			return err
		}
		var err error
		out.Questions, err = c.bank(id)
		if err != nil || id != "" {
			return err
		}
		return c.row(`SELECT coalesce(jsonb_agg(jsonb_build_object('id',node_id,'parent_id',parent_id,'name',name,
 'question_count',(SELECT count(*) FROM bank_tags t JOIN bank_heads h USING(tenant_id,revision_id)
 WHERE t.tenant_id=$1 AND h.owner_id=$2 AND t.node_id=n.node_id)) ORDER BY name,node_id),'[]')
 FROM taxonomy_nodes n WHERE tenant_id=$1 AND archived_at IS NULL AND (scope_type<>'private' OR scope_id=$2)`, a.Tenant, a.User).Scan(&out.Taxonomy)
	})
	return out, err
}

type TagChange struct {
	Primary   string   `json:"primary_node_id"`
	Secondary []string `json:"secondary_node_ids"`
	Expected  int32    `json:"expected_version"`
}

// Keep answer provenance, figures and immutable snapshots of previously used versions.
func (s *Service) ChangeTags(ctx context.Context, a Actor, id string, in TagChange) (BankQuestion, error) {
	var out BankQuestion
	_, err := s.run(ctx, a, func(c *command) error {
		if err := c.teacher(); err != nil {
			return err
		}
		if in.Primary == "" {
			return ErrInvalid
		}
		var old string
		var version int32
		var subject string
		if err := c.row(`SELECT question_id FROM questions WHERE tenant_id=$1 AND question_id=$2 AND owner_id=$3
 AND archived_at IS NULL FOR UPDATE`, a.Tenant, id, a.User).Scan(&id); err != nil {
			return err
		}
		var draft bool
		err := c.row(`SELECT revision_id,bank_version,subject,current_revision_id IS DISTINCT FROM revision_id
 FROM review_heads WHERE tenant_id=$1 AND question_id=$2`, a.Tenant, id).Scan(&old, &version, &subject, &draft)
		if err != nil {
			return err
		}
		if version != in.Expected {
			return ErrConflict
		}
		nodes := append([]string{in.Primary}, in.Secondary...)
		if draft {
			err = checkTag(c.tx.Exec(c, `INSERT INTO draft_tag_sets
 SELECT $1,$2,$3,$4::text[] WHERE (SELECT count(*) FROM taxonomy_nodes
 WHERE tenant_id=$1 AND subject=$5 AND archived_at IS NULL AND (scope_type<>'private' OR scope_id=$6)
 AND node_id=ANY($4) AND (node_id<>$7 OR dimension='knowledge_point'))=cardinality($4)
 ON CONFLICT(tenant_id,revision_id) DO UPDATE SET version=excluded.version,nodes=excluded.nodes`,
				a.Tenant, old, version+1, nodes, subject, a.User, in.Primary))
			if err != nil {
				return err
			}
		} else {
			next := uuid.NewString()
			if err = c.cloneRevision(old, next, Question{Tags: []string{}}); err != nil {
				return err
			}
			if err = c.writeContent(next, Question{Subject: subject, Tags: nodes}, nil); err != nil {
				return err
			}
			if err = c.q.PublishQuestion(c, db.PublishQuestionParams{TenantID: a.Tenant, QuestionID: id, RevisionID: next}); err != nil {
				return err
			}
			if err = check(c.q.AdvanceQuestion(c, db.AdvanceQuestionParams{TenantID: a.Tenant, QuestionID: id, PreviousRevisionID: &old, CurrentRevisionID: &next})); err != nil {
				return err
			}
		}
		questions, err := c.bank(id)
		if err == nil {
			out = questions[0]
		}
		return err
	})
	return out, err
}

func (c *command) cloneRevision(old, next string, in Question) error {
	err := checkTag(c.tx.Exec(c, `INSERT INTO question_revisions(tenant_id,revision_id,question_id,subject,revision_no,editor_id,
 question_type,stem_latex,answer_latex,answer_source,analysis_latex,option_layout,option_media_mode)
 SELECT tenant_id,$3,question_id,subject,revision_no+1,$4,question_type,stem_latex,answer_latex,answer_source,
 analysis_latex,option_layout,option_media_mode FROM question_revisions WHERE tenant_id=$1 AND revision_id=$2`, c.Tenant, old, next, c.User))
	if err != nil {
		return err
	}
	return c.copyContent(old, next, in)
}

func (s *Service) LibraryPage(ctx context.Context, a Actor, id string) ([]byte, error) {
	var data []byte
	_, err := s.run(ctx, a, func(c *command) error {
		if err := c.teacher(); err != nil {
			return err
		}
		return c.row(`SELECT contents FROM restricted_pages JOIN document_pages USING(tenant_id,page_id)
 JOIN evidence_units USING(tenant_id,page_id) JOIN question_revisions USING(tenant_id,revision_id)
 JOIN questions USING(tenant_id,question_id) WHERE tenant_id=$1 AND owner_id=$2 AND page_id=$3
 AND archived_at IS NULL AND attempt_id IS NULL`, a.Tenant, a.User, id).Scan(&data)
	})
	return data, err
}
