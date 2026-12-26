package service

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

// AICommand reuses the domain lock order on both sides of inference.
// Callbacks are transactional and may be replayed. Never do network I/O here.
type AITransaction struct{ *command }

func (s *Service) AICommand(ctx context.Context, actor Actor, assessment string, apply func(AITransaction) error) (Receipt, error) {
	return s.run(ctx, actor, func(c *command) error {
		if err := c.teacher(); err != nil {
			return err
		}
		if assessment != "" {
			if err := c.root(assessment, false); err != nil {
				return err
			}
			if err := c.lockChildren(); err != nil {
				return err
			}
		}
		return apply(AITransaction{c})
	})
}
func (a AITransaction) Tx() pgx.Tx { return a.tx }

func (a AITransaction) CheckTask(t Target) error {
	v, err := a.target(t)
	if err != nil {
		return err
	}
	if a.a.CollectionState != "sealed" || v.locked || (v.state != "grading" && (v.state != "awaiting_decision" || v.version != 0)) {
		return ErrConflict
	}
	return nil
}

func (a AITransaction) RecordReview(in Score, needsTeacher bool) (Receipt, error) {
	if err := a.CheckTask(in.Target); err != nil {
		return Receipt{}, err
	}
	if !needsTeacher {
		var reviewed bool
		err := a.row(`SELECT EXISTS(SELECT FROM ai_grades g JOIN ai_jobs j USING(tenant_id,job)
   WHERE g.tenant_id=$1 AND g.assessment_id=$2 AND g.job=$3 AND g.run_id=$4
     AND g.attempt_id=$5 AND g.leaf=$6 AND g.expected=$7 AND g.result_id IS NULL
     AND j.expires>clock_timestamp() AND j.result IS NULL
     AND length(g.audit->>'Signature')=64
     AND g.audit#>>'{Choices,0,Outcome}'=$8
     AND (g.audit#>>'{Choices,0,Earned}')::integer IS NOT DISTINCT FROM $9::integer
     AND (SELECT count(DISTINCT tool) FROM ai_calls c WHERE (c.tenant_id,c.job,c.lease)=(j.tenant_id,j.job,j.lease)
       AND c.state='done' AND c.tool IN ('score_candidate','read_answer','recheck_answer'))=3)`,
			a.Tenant, a.a.AssessmentID, in.RequestID, in.Run, in.Attempt, in.Leaf, in.Expected, in.Outcome, in.Earned).Scan(&reviewed)
		if err != nil {
			return Receipt{}, err
		}
		if !reviewed {
			return Receipt{}, ErrConflict
		}
	}
	err := a.score(in, "reviewed", needsTeacher)
	return a.out, err
}

// Resolve a stored alternative with the same CAS and teacher lock as Decide.
func (a AITransaction) SelectReview(in Decision, outcome string, earned *int32) (Receipt, error) {
	d, err := a.readCard(in)
	if err != nil {
		return Receipt{}, err
	}
	if d.kind != "score" || d.state != "pending" {
		return Receipt{}, ErrConflict
	}
	err = check(a.q.ResolveCard(a, db.ResolveCardParams{TenantID: a.Tenant, CardID: in.Card, ExpectedVersion: in.Expected,
		RunID: d.run, RequestID: &in.RequestID, DecidedBy: &a.User, Choice: &in.Option}))
	if err != nil {
		return Receipt{}, err
	}
	a.out.CardID, a.out.State = in.Card, "resolved"
	err = a.score(Score{Target: Target{Request: in.Request, Attempt: d.attempt, Run: d.run, Leaf: d.leaf, Expected: in.Expected, Reason: "alternate"}, Outcome: outcome, Earned: earned}, "teacher", false)
	return a.out, err
}

func (a AITransaction) SourcePage(data []byte, order int32) (string, error) {
	p, err := readPage(data)
	if err != nil {
		return "", err
	}
	return a.savePage(p, nil, order)
}

// Start a new, unpublished identity. Pending panels and their evidence never
// change. The finalized revision is assembled separately under the row lock.
func (a AITransaction) Draft(q Question, revision string) error {
	if q.Expected != 0 || q.ID == "" || q.Stem == "" || q.Answer == "" || len(q.Tags) == 0 || len(q.Figures) > 0 {
		return ErrInvalid
	}
	if err := a.q.CreateQuestion(a, db.CreateQuestionParams{TenantID: a.Tenant, QuestionID: q.ID, OwnerID: a.User, Subject: q.Subject}); err != nil {
		return err
	}
	if q.Layout == "" {
		q.Layout = "auto"
	}
	source := "teacher"
	err := a.q.CreateQuestionRevision(a, db.CreateQuestionRevisionParams{TenantID: a.Tenant, RevisionID: revision,
		QuestionID: q.ID, Subject: q.Subject, RevisionNo: 1, EditorID: a.User, QuestionType: q.Type, StemLatex: q.Stem,
		AnswerLatex: &q.Answer, AnalysisLatex: &q.Analysis, AnswerSource: &source, OptionLayout: q.Layout, OptionMediaMode: media(q.Media)})
	if err != nil {
		return err
	}
	return a.writeContent(revision, q, nil)
}

func (a AITransaction) PublishDraft(draft string, figures []db.AddQuestionFigureParams) (string, error) {
	r, err := a.q.GetQuestionRevision(a, db.GetQuestionRevisionParams{TenantID: a.Tenant, RevisionID: draft})
	if err != nil {
		return "", err
	}
	if r.EditorID != a.User || len(figures) == 0 {
		return "", ErrForbidden
	}
	var nodes []string
	var prior *string
	if err = a.row(`SELECT q.current_revision_id FROM questions q WHERE q.tenant_id=$1 AND q.question_id=$2 AND q.owner_id=$3 FOR UPDATE`, a.Tenant, r.QuestionID, a.User).Scan(&prior); err != nil {
		return "", err
	}
	if err = a.row(`SELECT h.bank_version,t.nodes FROM review_heads h LEFT JOIN draft_tag_sets t USING(tenant_id,revision_id)
 WHERE tenant_id=$1 AND revision_id=$2`, a.Tenant, draft).Scan(&r.RevisionNo, &nodes); err != nil {
		return "", err
	}
	id := uuid.NewString()
	err = a.q.CreateQuestionRevision(a, db.CreateQuestionRevisionParams{TenantID: a.Tenant, RevisionID: id,
		QuestionID: r.QuestionID, Subject: r.Subject, RevisionNo: r.RevisionNo + 1, EditorID: a.User, QuestionType: r.QuestionType,
		StemLatex: r.StemLatex, AnswerLatex: r.AnswerLatex, AnalysisLatex: r.AnalysisLatex, AnswerSource: r.AnswerSource,
		OptionLayout: r.OptionLayout, OptionMediaMode: r.OptionMediaMode})
	if err != nil {
		return "", err
	}
	if err = a.copyContent(draft, id, Question{Figures: []Figure{}, Tags: nodes}); err != nil {
		return "", err
	}
	if nodes != nil {
		if err = a.writeContent(id, Question{Subject: r.Subject, Tags: nodes}, nil); err != nil {
			return "", err
		}
	}
	err = a.exec(`INSERT INTO evidence_units SELECT tenant_id,$3,evidence_unit_id,page_id,region_id,segment_no,bounds
  FROM evidence_units WHERE tenant_id=$1 AND revision_id=$2`, a.Tenant, draft, id)
	if err != nil {
		return "", err
	}
	var expected int
	if err = a.row("SELECT count(*) FROM ai_panels WHERE tenant_id=$1 AND revision_id=$2", a.Tenant, draft).Scan(&expected); err != nil {
		return "", err
	}
	if expected != len(figures) {
		return "", ErrConflict
	}
	for _, f := range figures {
		f.TenantID, f.RevisionID = a.Tenant, id
		if f.Carrier != "svg" || f.SvgContent == nil || unsafeSVG.MatchString(*f.SvgContent) || !validViewport(*f.SvgContent) {
			return "", ErrInvalid
		}
		var approved bool
		err = a.row(`SELECT EXISTS(SELECT FROM ai_panels p JOIN question_figures q USING(tenant_id,revision_id,figure_id)
   WHERE p.tenant_id=$1 AND p.revision_id=$2 AND p.figure_id=$3 AND p.state='approved' AND p.approval IS NOT NULL
   AND p.candidate->>'SVG'=$4 AND p.candidate->>'Source'=$5 AND p.candidate->>'Gate2'=$6::jsonb->>'gate2'
   AND (q.scope,q.part_id,q.option_key,q.panel_index,q.panel_label,q.figure_kind,q.evidence_unit_id)
     IS NOT DISTINCT FROM ($7::text,$8::text,$9::text,$10::smallint,$11::text,$12::text,$13::text))`,
			a.Tenant, draft, f.FigureID, f.SvgContent, f.PythonSource, f.Provenance, f.Scope, f.PartID, f.OptionKey,
			f.PanelIndex, f.PanelLabel, f.FigureKind, f.EvidenceUnitID).Scan(&approved)
		if err != nil {
			return "", err
		}
		if !approved {
			return "", ErrConflict
		}
		if err = a.q.AddQuestionFigure(a, f); err != nil {
			return "", err
		}
	}
	if prior != nil {
		// Only immutable siblings inherited from a published revision bypass generation.
		err = a.exec(`INSERT INTO question_figures(tenant_id,revision_id,figure_id,scope,part_id,option_key,panel_index,panel_label,figure_kind,
 carrier,svg_content,raster_asset_key,python_source,evidence_unit_id,provenance)
 SELECT f.tenant_id,$3,f.figure_id,f.scope,f.part_id,f.option_key,f.panel_index,f.panel_label,f.figure_kind,
 f.carrier,f.svg_content,f.raster_asset_key,f.python_source,f.evidence_unit_id,f.provenance
 FROM question_figures f JOIN question_figures d USING(tenant_id,figure_id)
 WHERE f.tenant_id=$1 AND f.revision_id=$2 AND d.revision_id=$4 AND NOT EXISTS(SELECT FROM ai_panels p
 WHERE (p.tenant_id,p.revision_id,p.figure_id)=(d.tenant_id,d.revision_id,d.figure_id))`, a.Tenant, prior, id, draft)
		if err != nil {
			return "", err
		}
	}
	if err = a.q.PublishQuestion(a, db.PublishQuestionParams{TenantID: a.Tenant, QuestionID: r.QuestionID, RevisionID: id}); err != nil {
		return "", err
	}
	return id, check(a.q.AdvanceQuestion(a, db.AdvanceQuestionParams{TenantID: a.Tenant, QuestionID: r.QuestionID, CurrentRevisionID: &id, PreviousRevisionID: prior}))
}

func (a AITransaction) RedrawDraft(old, next, target, replacement string) error {
	if err := a.cloneRevision(old, next, Question{Figures: []Figure{}}); err != nil {
		return err
	}
	if err := a.exec(`INSERT INTO evidence_units SELECT tenant_id,$3,evidence_unit_id,page_id,region_id,segment_no,bounds
 FROM evidence_units WHERE tenant_id=$1 AND revision_id=$2`, a.Tenant, old, next); err != nil {
		return err
	}
	return a.exec(`INSERT INTO question_figures(tenant_id,revision_id,figure_id,scope,part_id,option_key,panel_index,panel_label,figure_kind,
 carrier,svg_content,raster_asset_key,python_source,evidence_unit_id,provenance)
 SELECT tenant_id,$3,CASE WHEN figure_id=$4 THEN $5 ELSE figure_id END,scope,part_id,option_key,panel_index,panel_label,figure_kind,
 CASE WHEN figure_id=$4 THEN 'pending' ELSE carrier END,CASE WHEN figure_id<>$4 THEN svg_content END,
 CASE WHEN figure_id<>$4 THEN raster_asset_key END,python_source,evidence_unit_id,
 CASE WHEN figure_id=$4 THEN '{}'::jsonb ELSE provenance END
 FROM question_figures WHERE tenant_id=$1 AND revision_id=$2`, a.Tenant, old, next, target, replacement)
}
