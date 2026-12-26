package service

import (
	"context"
	"strings"

	"github.com/google/uuid"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type Node struct {
	ID        string  `json:"id"`
	Subject   string  `json:"subject"`
	Dimension string  `json:"dimension"`
	Name      string  `json:"name"`
	Parent    *string `json:"parent_id"`
}

func (s *Service) CreateNode(ctx context.Context, actor Actor, in Node) (Receipt, error) {
	return s.run(ctx, actor, func(c *command) error {
		if err := c.teacher(); err != nil {
			return err
		}
		if in.ID == "" || strings.TrimSpace(in.Name) == "" {
			return ErrInvalid
		}
		c.out.ID = in.ID
		return c.q.CreateTaxonomyNode(c, db.CreateTaxonomyNodeParams{TenantID: c.Tenant, NodeID: in.ID,
			ScopeType: "private", ScopeID: c.User, Subject: in.Subject, Dimension: in.Dimension, Name: in.Name,
			Code: strings.ToLower(in.ID), ParentID: in.Parent})
	})
}

type Part struct {
	ID    string `json:"id"`
	Stem  string `json:"stem"`
	Media string `json:"option_media_mode"`
}
type Option struct {
	PartID *string `json:"part_id"`
	Key    string  `json:"key"`
	Text   string  `json:"text"`
}
type Question struct {
	ID       string   `json:"id"`
	Expected int32    `json:"expected_version"`
	Subject  string   `json:"subject"`
	Type     string   `json:"type"`
	Stem     string   `json:"stem"`
	Answer   string   `json:"answer"`
	Analysis string   `json:"analysis"`
	Layout   string   `json:"option_layout"`
	Media    string   `json:"option_media_mode"`
	Tags     []string `json:"tags"` // Primary knowledge point first.
	Parts    []Part   `json:"parts"`
	Options  []Option `json:"options"`
	Figures  []Figure `json:"figures"`
}

func media(mode string) string {
	if mode == "" {
		return "text_only"
	}
	return mode
}

// Each revision receives a complete immutable snapshot. A layout/text edit
// may omit collections to copy them from the expected predecessor.
func (s *Service) SaveQuestion(ctx context.Context, actor Actor, in Question) (Receipt, error) {
	if in.ID == "" || in.Expected < 0 || strings.TrimSpace(in.Stem) == "" || strings.TrimSpace(in.Answer) == "" {
		return Receipt{}, ErrInvalid
	}
	figures, err := prepareFigures(in.Figures)
	if err != nil {
		return Receipt{}, err
	}
	return s.run(ctx, actor, func(c *command) error {
		if err := c.teacher(); err != nil {
			return err
		}
		var old *string
		if in.Expected == 0 {
			if err := c.q.CreateQuestion(c, db.CreateQuestionParams{TenantID: c.Tenant, QuestionID: in.ID,
				OwnerID: c.User, Subject: in.Subject}); err != nil {
				return err
			}
		} else {
			var version int32
			var previousMedia, previousLayout string
			err := c.row(`SELECT q.current_revision_id,r.revision_no,r.option_media_mode,r.option_layout
                FROM questions q JOIN question_revisions r ON r.tenant_id=q.tenant_id AND r.revision_id=q.current_revision_id
                WHERE q.tenant_id=$1 AND q.question_id=$2 AND q.owner_id=$3 AND q.archived_at IS NULL FOR UPDATE OF q`,
				c.Tenant, in.ID, c.User).Scan(&old, &version, &previousMedia, &previousLayout)
			if err != nil {
				return err
			}
			if version != in.Expected {
				return ErrConflict
			}
			if in.Figures == nil {
				var changed bool
				err = c.row(`SELECT EXISTS(SELECT FROM question_figures f JOIN question_revisions r USING(tenant_id,revision_id)
      WHERE f.tenant_id=$1 AND f.revision_id=$2 AND f.provenance ? 'gate2'
      AND (r.stem_latex<>$3 OR $4))`, c.Tenant, old, in.Stem, in.Parts != nil || in.Options != nil || in.Media != "" && in.Media != previousMedia).Scan(&changed)
				if err != nil {
					return err
				}
				if changed {
					return ErrConflict
				}
			}
			if in.Media == "" {
				in.Media = previousMedia
			}
			if in.Layout == "" {
				in.Layout = previousLayout
			}
		}
		if in.Layout == "" {
			in.Layout = "auto"
		}
		revision, source := uuid.NewString(), "teacher"
		err := c.q.CreateQuestionRevision(c, db.CreateQuestionRevisionParams{TenantID: c.Tenant, RevisionID: revision,
			QuestionID: in.ID, Subject: in.Subject, RevisionNo: in.Expected + 1, EditorID: c.User, QuestionType: in.Type,
			StemLatex: in.Stem, AnswerLatex: &in.Answer, AnalysisLatex: &in.Analysis, AnswerSource: &source,
			OptionLayout: in.Layout, OptionMediaMode: media(in.Media)})
		if err != nil {
			return err
		}
		if old != nil {
			if err := c.copyContent(*old, revision, in); err != nil {
				return err
			}
		}
		if err := c.writeContent(revision, in, figures); err != nil {
			return err
		}
		if err := c.q.PublishQuestion(c, db.PublishQuestionParams{TenantID: c.Tenant, QuestionID: in.ID, RevisionID: revision}); err != nil {
			return err
		}
		c.out = Receipt{ID: revision, Version: in.Expected + 1}
		return check(c.q.AdvanceQuestion(c, db.AdvanceQuestionParams{TenantID: c.Tenant, QuestionID: in.ID,
			CurrentRevisionID: &revision, PreviousRevisionID: old}))
	})
}

func (c *command) copyContent(old, id string, in Question) error {
	copies := []struct {
		inherit bool
		sql     string
	}{
		{in.Tags == nil, `INSERT INTO question_tags SELECT tenant_id,$3,node_id,subject,dimension,is_primary,path_snapshot
            FROM question_tags WHERE tenant_id=$1 AND revision_id=$2`},
		{in.Parts == nil, `INSERT INTO question_parts SELECT tenant_id,$3,part_id,position,stem_latex,option_media_mode
            FROM question_parts WHERE tenant_id=$1 AND revision_id=$2`},
		{in.Options == nil, `INSERT INTO question_options(tenant_id,revision_id,part_id,option_key,content_latex)
            SELECT tenant_id,$3,part_id,option_key,content_latex FROM question_options WHERE tenant_id=$1 AND revision_id=$2`},
		{in.Figures == nil, `INSERT INTO evidence_units SELECT tenant_id,$3,evidence_unit_id,page_id,region_id,segment_no,bounds
            FROM evidence_units WHERE tenant_id=$1 AND revision_id=$2`},
		{in.Figures == nil, `INSERT INTO question_figures(tenant_id,revision_id,figure_id,scope,part_id,option_key,
            panel_index,panel_label,figure_kind,carrier,svg_content,raster_asset_key,python_source,evidence_unit_id,provenance)
            SELECT tenant_id,$3,figure_id,scope,part_id,option_key,panel_index,panel_label,figure_kind,carrier,
            svg_content,raster_asset_key,python_source,evidence_unit_id,provenance
            FROM question_figures WHERE tenant_id=$1 AND revision_id=$2`},
	}
	for _, item := range copies {
		if item.inherit {
			if err := c.exec(item.sql, c.Tenant, old, id); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *command) writeContent(id string, in Question, figures []preparedFigure) error {
	for i, node := range in.Tags {
		err := checkTag(c.tx.Exec(c, `WITH RECURSIVE path AS (
            SELECT node_id,parent_id,dimension,code,name,1 AS depth FROM taxonomy_nodes
            WHERE tenant_id=$1 AND node_id=$2 AND subject=$3 AND archived_at IS NULL
              AND (scope_type<>'private' OR scope_id=$4)
            UNION ALL
            SELECT n.node_id,n.parent_id,n.dimension,n.code,n.name,p.depth+1
            FROM taxonomy_nodes n JOIN path p ON n.node_id=p.parent_id WHERE n.tenant_id=$1
        ) INSERT INTO question_tags(tenant_id,revision_id,node_id,subject,dimension,is_primary,path_snapshot)
          SELECT $1,$5,$2,$3,dimension,$6,array_agg(code||':'||name ORDER BY depth DESC) FROM path GROUP BY dimension`,
			c.Tenant, node, in.Subject, c.User, id, i == 0))
		if err != nil {
			return err
		}
	}
	for i, part := range in.Parts {
		if err := c.q.AddQuestionPart(c, db.AddQuestionPartParams{TenantID: c.Tenant, RevisionID: id, PartID: part.ID,
			Position: int32(i + 1), StemLatex: part.Stem, OptionMediaMode: media(part.Media)}); err != nil {
			return err
		}
	}
	for _, option := range in.Options {
		if err := c.q.AddQuestionOption(c, db.AddQuestionOptionParams{TenantID: c.Tenant, RevisionID: id, PartID: option.PartID,
			OptionKey: option.Key, ContentLatex: option.Text}); err != nil {
			return err
		}
	}
	return c.addFigures(id, figures)
}

type Slot struct {
	ID       string `json:"id"`
	Section  string `json:"section_title"`
	Number   string `json:"display_no"`
	Revision string `json:"revision_id"`
	Max      *int32 `json:"max_units"`
	Source   string `json:"score_source"`
}
type Paper struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Expected int32  `json:"expected_version"`
	Slots    []Slot `json:"slots"`
}

func (s *Service) SavePaper(ctx context.Context, actor Actor, in Paper) (Receipt, error) {
	if in.ID == "" || in.Expected < 0 || len(in.Slots) == 0 || in.Title == "" {
		return Receipt{}, ErrInvalid
	}
	return s.run(ctx, actor, func(c *command) error { return c.savePaper(in) })
}

func (c *command) savePaper(in Paper) error {
	if err := c.teacher(); err != nil {
		return err
	}
	var old *string
	if in.Expected == 0 {
		if err := c.q.CreatePaper(c, db.CreatePaperParams{TenantID: c.Tenant, PaperID: in.ID, OwnerID: c.User}); err != nil {
			return err
		}
	} else {
		var version int32
		err := c.row(`SELECT p.current_revision_id,r.revision_no FROM papers p JOIN paper_revisions r
                ON p.tenant_id=r.tenant_id AND p.current_revision_id=r.paper_revision_id
                WHERE p.tenant_id=$1 AND p.paper_id=$2 AND p.owner_id=$3 AND p.archived_at IS NULL FOR UPDATE OF p`,
			c.Tenant, in.ID, c.User).Scan(&old, &version)
		if err != nil {
			return err
		}
		if version != in.Expected {
			return ErrConflict
		}
	}
	revision := uuid.NewString()
	if err := c.q.CreatePaperRevision(c, db.CreatePaperRevisionParams{TenantID: c.Tenant, PaperID: in.ID,
		PaperRevisionID: revision, RevisionNo: in.Expected + 1, Title: in.Title}); err != nil {
		return err
	}
	for i, slot := range in.Slots {
		if slot.ID == "" {
			return ErrInvalid
		}
		if slot.Source == "" {
			slot.Source = "unknown"
		}
		err := checkTag(c.tx.Exec(c, `INSERT INTO paper_items
                SELECT $1,$2,$3,$4,$5,$6,r.revision_id,$8,$9 FROM published_questions r
                JOIN questions q USING(tenant_id,question_id)
                WHERE r.tenant_id=$1 AND r.revision_id=$7 AND q.owner_id=$10 AND q.archived_at IS NULL`,
			c.Tenant, revision, slot.ID, i+1, slot.Section, slot.Number, slot.Revision, slot.Max, slot.Source, c.User))
		if err != nil {
			return err
		}
	}
	if err := c.q.PublishPaper(c, db.PublishPaperParams{TenantID: c.Tenant, PaperID: in.ID, PaperRevisionID: revision}); err != nil {
		return err
	}
	c.out = Receipt{ID: revision, Version: in.Expected + 1}
	return check(c.q.AdvancePaper(c, db.AdvancePaperParams{TenantID: c.Tenant, PaperID: in.ID,
		CurrentRevisionID: &revision, PreviousRevisionID: old}))
}
