package aiengine

import (
	"context"
	"crypto/hmac"
	"encoding/json"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

func loadPanel(ctx context.Context, c service.AITransaction, in PanelTask) (panelData, error) {
	p := panelData{PanelTask: in, Tenant: c.Tenant}
	if in.Run == "" || in.Unit == "" || in.Revision == "" {
		return p, ErrInvalid
	}
	var raw, proposal []byte
	err := c.Tx().QueryRow(ctx, `SELECT f.figure_id,d.batch,d.question_id,r.stem_latex||coalesce(E'\n'||s.stem_latex,''),
  p.spec,p.version,p.state,p.candidate,coalesce(p.approval,''),coalesce(d.published_id,'')
  FROM ai_drafts d JOIN ai_panels p USING(tenant_id,revision_id)
  JOIN question_revisions r USING(tenant_id,revision_id,question_id)
  JOIN questions q USING(tenant_id,question_id)
  JOIN question_figures f USING(tenant_id,revision_id,figure_id)
  LEFT JOIN question_parts s USING(tenant_id,revision_id,part_id)
  WHERE d.tenant_id=$1 AND d.revision_id=$2 AND d.run_id=$3 AND f.evidence_unit_id=$4
    AND q.owner_id=$5 AND q.archived_at IS NULL FOR UPDATE OF d`,
		c.Tenant, in.Revision, in.Run, in.Unit, c.User).Scan(&p.ID, &p.Batch, &p.Question, &p.Text, &raw, &p.Version, &p.State, &proposal, &p.Approval, &p.Published)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, ErrStale
	}
	if err != nil {
		return p, err
	}
	if err = json.Unmarshal(raw, &p.Spec); err != nil {
		return p, err
	}
	if proposal != nil {
		err = json.Unmarshal(proposal, &p.Candidate)
	}
	return p, err
}

func checkCommand(ctx context.Context, c service.AITransaction, p panelData, in FigureCommand) error {
	if p.Published != "" {
		return ErrStale
	}
	if in.Card == "" && p.State == "planned" {
		return nil
	}
	if in.Card == "" || in.Expected != p.Version || p.State != "pending" {
		return ErrStale
	}
	var state string
	err := c.Tx().QueryRow(ctx, `SELECT state FROM decision_cards WHERE tenant_id=$1 AND card_id=$2 AND domain='extract_figure'
  AND revision_id=$3 AND figure_id=$4 AND run_id=$5 AND expected_version=$6 FOR UPDATE`,
		p.Tenant, in.Card, p.Revision, p.ID, p.Run, in.Expected).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrStale
	}
	if err != nil {
		return err
	}
	if in.Option == "resume" && state == "deferred" || in.Option != "resume" && state == "pending" {
		return nil
	}
	return ErrStale
}

func (t *task) storePanel(ctx context.Context, c service.AITransaction, p panelData, in FigureCommand, out *FigureResult) error {
	tx := c.Tx()
	q := db.New(tx)
	if in.Option == "resume" {
		if _, err := tx.Exec(ctx, `UPDATE decision_cards SET state='superseded' WHERE tenant_id=$1 AND card_id=$2`, p.Tenant, in.Card); err != nil {
			return err
		}
	} else if in.Card != "" {
		n, err := q.ResolveCard(ctx, db.ResolveCardParams{TenantID: p.Tenant, CardID: in.Card, ExpectedVersion: in.Expected,
			RunID: in.Run, Choice: &in.Option, RequestID: &in.RequestID, DecidedBy: &c.User})
		if err != nil {
			return err
		}
		if n != 1 {
			return ErrStale
		}
		if in.Option == "defer" {
			out.State, out.CardID = "deferred", in.Card
			return nil
		}
	}
	raw, err := json.Marshal(p.Candidate)
	if err != nil {
		return err
	}
	if p.State == "approved" {
		mode := "reviewed"
		if in.Option == "approve_svg" {
			mode = "manual"
		}
		p.Approval = mode + ":" + t.sign(mode, p.Candidate.Gate2, c.User)
	}
	_, err = tx.Exec(ctx, `UPDATE ai_panels SET version=$4,state=$5,candidate=$6,approval=$7
 WHERE tenant_id=$1 AND revision_id=$2 AND figure_id=$3`, p.Tenant, p.Revision, p.ID, p.Version, p.State, raw, p.Approval)
	if err != nil {
		return err
	}
	if p.State == "pending" {
		out.CardID = uuid.NewString()
		return q.CreateCard(ctx, db.CreateCardParams{TenantID: p.Tenant, RevisionID: &p.Revision, FigureID: &p.ID,
			RunID: p.Run, CardID: out.CardID, Domain: "extract_figure", ExpectedVersion: p.Version, DedupKey: hash(p.Revision, p.ID)})
	}
	out.Published, err = t.publish(ctx, c, p)
	return err
}

// Re-read every signed panel under the same draft lock. No candidate SVG
// comes from the decision request or from a caller-provided storage key.
func (t *task) publish(ctx context.Context, c service.AITransaction, p panelData) (string, error) {
	tx := c.Tx()
	var missing bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM ai_panels WHERE tenant_id=$1 AND revision_id=$2
  AND state<>'approved')`, p.Tenant, p.Revision).Scan(&missing)
	if err != nil || missing {
		return "", err
	}
	rows, err := tx.Query(ctx, `SELECT f.evidence_unit_id FROM ai_panels p JOIN question_figures f USING(tenant_id,revision_id,figure_id)
 WHERE p.tenant_id=$1 AND p.revision_id=$2 ORDER BY f.figure_id`, p.Tenant, p.Revision)
	if err != nil {
		return "", err
	}
	units, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", err
	}
	figures := make([]db.AddQuestionFigureParams, 0, len(units))
	for _, unit := range units {
		item, err := loadPanel(ctx, c, PanelTask{p.Revision, p.Run, unit})
		if err != nil {
			return "", err
		}
		v := item.Candidate
		if item.State != "approved" || !t.verified(item, v) {
			return "", ErrReview
		}
		approval := "manual"
		if !hmac.Equal([]byte(item.Approval), []byte("manual:"+t.sign("manual", v.Gate2, c.User))) {
			approval = "reviewed"
			if !hmac.Equal([]byte(item.Approval), []byte("reviewed:"+t.sign("reviewed", v.Gate2, c.User))) {
				return "", ErrReview
			}
		}
		prov, err := json.Marshal(map[string]string{"approval": approval, "draft": p.Revision, "gate2": v.Gate2, "sha256": v.SVGHash})
		if err != nil {
			return "", err
		}
		figures = append(figures, db.AddQuestionFigureParams{FigureID: item.ID, Scope: item.Spec.Scope, PartID: optional(item.Spec.Part),
			OptionKey: optional(item.Spec.Option), PanelIndex: item.Spec.Index, PanelLabel: item.Spec.Label, FigureKind: item.Spec.Kind, Carrier: "svg",
			SvgContent: &v.SVG, PythonSource: &v.Source, EvidenceUnitID: unit, Provenance: prov})
	}
	id, err := c.PublishDraft(p.Revision, figures)
	if err != nil {
		return "", err
	}
	_, err = tx.Exec(ctx, "UPDATE ai_drafts SET published_id=$3 WHERE tenant_id=$1 AND revision_id=$2", p.Tenant, p.Revision, id)
	return id, err
}

type FigurePreview struct {
	Panel               Panel
	SVG, Source, Reason string
	Approvable          bool
}

func (e *Engine) Preview(ctx context.Context, a service.Actor, in PanelTask) (FigurePreview, error) {
	var out FigurePreview
	_, err := e.domain.AICommand(ctx, a, "", func(c service.AITransaction) error {
		p, err := loadPanel(ctx, c, in)
		if err != nil {
			return err
		}
		v := p.Candidate
		out = FigurePreview{Panel: p.Spec, Source: v.Source, Reason: v.Failure, Approvable: e.verified(p, v)}
		if out.Approvable {
			out.SVG = v.SVG
		}
		return nil
	})
	return out, err
}
