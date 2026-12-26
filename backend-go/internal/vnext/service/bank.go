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
 'id',h.question_id,'version',revision_no,'kind',CASE WHEN question_type IN ('choice','boolean','fill') THEN question_type ELSE 'written' END,
 'updated_at',created_at,'figures',teacher,
 'tags',coalesce((SELECT jsonb_agg(jsonb_build_object('node_id',node_id,'name',name,'is_primary',is_primary)
 ORDER BY is_primary DESC,node_id) FROM question_tags t JOIN taxonomy_nodes USING(tenant_id,node_id)
 WHERE (t.tenant_id,t.revision_id)=(h.tenant_id,h.revision_id)),'[]'),
 'figure_cards',coalesce((SELECT jsonb_agg(jsonb_build_object('card_id',card_id,'expected_version',expected_version,
 'panel_index',panel_index,'subject',coalesce(nullif(panel_label,''),'配图'),'question','配图是否与原题一致？',
 'pages',jsonb_build_array(jsonb_build_object('id',page_id,'caption','原题')),
 'options',jsonb_build_array(jsonb_build_object('key','defer','label','暂挂')),'proposed_figures','[]'::jsonb)
 ORDER BY owner_key,f.option_key NULLS FIRST,panel_index)
 FROM decision_cards d JOIN face_panels f USING(tenant_id,revision_id,figure_id)
 WHERE (d.tenant_id,d.revision_id)=(h.tenant_id,h.revision_id) AND d.state='pending' AND domain='extract_figure'),'[]'))
 ORDER BY created_at DESC,question_id),'[]')
 FROM bank_heads h JOIN question_faces USING(tenant_id,revision_id)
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
 'question_count',(SELECT count(*) FROM question_tags t JOIN bank_heads h USING(tenant_id,revision_id)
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
		err := c.row(`SELECT r.revision_id,r.revision_no,r.subject FROM questions q JOIN question_revisions r
 ON q.tenant_id=r.tenant_id AND q.current_revision_id=r.revision_id
 WHERE q.tenant_id=$1 AND q.owner_id=$2 AND q.question_id=$3 AND q.archived_at IS NULL FOR UPDATE OF q`, a.Tenant, a.User, id).Scan(&old, &version, &subject)
		if err != nil {
			return err
		}
		if version != in.Expected {
			return ErrConflict
		}
		next := uuid.NewString()
		if err = c.cloneRevision(old, next, Question{Tags: []string{}}); err != nil {
			return err
		}
		if err = c.writeContent(next, Question{Subject: subject, Tags: append([]string{in.Primary}, in.Secondary...)}, nil); err != nil {
			return err
		}
		if err = c.q.PublishQuestion(c, db.PublishQuestionParams{TenantID: a.Tenant, QuestionID: id, RevisionID: next}); err != nil {
			return err
		}
		if err = check(c.q.AdvanceQuestion(c, db.AdvanceQuestionParams{TenantID: a.Tenant, QuestionID: id, PreviousRevisionID: &old, CurrentRevisionID: &next})); err != nil {
			return err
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
