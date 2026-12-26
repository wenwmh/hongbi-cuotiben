package aiengine

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type RedrawTarget struct {
	ID          string  `json:"figure_id"`
	Scope       string  `json:"scope"`
	Part        *string `json:"part_id"`
	Option      *string `json:"option_key"`
	Index       int16   `json:"panel_index"`
	Instruction string  `json:"instruction"`
	Expected    int32   `json:"expected_version"`
}

func (e *Engine) cardTask(ctx context.Context, a service.Actor, id, card string, version int32) (PanelTask, error) {
	var task PanelTask
	_, err := e.domain.AICommand(ctx, a, "", func(c service.AITransaction) error {
		err := c.Tx().QueryRow(ctx, `SELECT revision_id,run_id,evidence_unit_id FROM decision_cards d
 JOIN question_figures USING(tenant_id,revision_id,figure_id)
 JOIN bank_heads h USING(tenant_id,revision_id)
 WHERE tenant_id=$1 AND h.owner_id=$2 AND h.question_id=$3 AND card_id=$4
 AND expected_version=$5 AND domain='extract_figure' AND state='pending'`, a.Tenant, a.User, id, card, version).Scan(&task.Revision, &task.Run, &task.Unit)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrStale
		}
		return err
	})
	return task, err
}

func (e *Engine) Decorate(ctx context.Context, a service.Actor, q *service.BankQuestion) error {
	for i := range q.Cards {
		card := &q.Cards[i]
		task, err := e.cardTask(ctx, a, q.ID, card.ID, card.Version)
		if err != nil {
			return err
		}
		preview, err := e.Preview(ctx, a, task)
		if err != nil {
			return err
		}
		if !preview.Approvable {
			continue
		}
		p := preview.Panel
		card.Options = append([]map[string]string{{"key": "approve_svg", "label": "核准配图"}}, card.Options...)
		card.Proposed = append(card.Proposed, map[string]any{"scope": p.Scope, "part_id": optional(p.Part), "option_key": optional(p.Option),
			"panel_index": p.Index, "panel_label": p.Label, "figure_kind": p.Kind, "carrier": "svg", "svg_content": preview.SVG})
	}
	return nil
}

// HTTP decisions require a new transition even if a worker already has an
// idempotent receipt. Replays must reload the question and its current cards.
func (e *Engine) Resolve(ctx context.Context, a service.Actor, id string, in service.Decision) error {
	task, err := e.cardTask(ctx, a, id, in.Card, in.Expected)
	if err != nil {
		return err
	}
	if in.Option != "defer" && in.Option != "approve_svg" {
		return ErrInvalid
	}
	_, err = e.runPanelOnce(ctx, a, FigureCommand{PanelTask: task, Decision: in}, true)
	if errors.Is(err, ErrReview) {
		return ErrStale
	}
	return err
}

// A redraw of a published panel forks a draft and preserves every sibling.
// The frozen page and owner tuple are read from the server, never the request.
func (e *Engine) Redraw(ctx context.Context, a service.Actor, id string, in RedrawTarget) error {
	if in.ID == "" || in.Scope == "" || in.Index < 1 || strings.TrimSpace(in.Instruction) == "" || len(in.Instruction) > 1024 {
		return ErrInvalid
	}
	var cmd FigureCommand
	_, err := e.domain.AICommand(ctx, a, "", func(c service.AITransaction) error {
		tx := c.Tx()
		var p Panel
		var old, source, svg string
		var current bool
		err := tx.QueryRow(ctx, `SELECT h.revision_id,h.current_revision_id IS NOT DISTINCT FROM h.revision_id,
 f.evidence_unit_id,f.scope,f.owner_key,coalesce(f.option_key,''),f.panel_index,f.panel_label,f.figure_kind,
 e.page_id,e.bounds,e.region_id,e.segment_no,coalesce(f.python_source,''),coalesce(f.svg_content,'')
 FROM bank_heads h JOIN questions q USING(tenant_id,question_id)
 JOIN question_figures f USING(tenant_id,revision_id) JOIN evidence_units e USING(tenant_id,revision_id,evidence_unit_id)
 WHERE h.tenant_id=$1 AND h.owner_id=$2 AND h.question_id=$3 AND h.revision_no=$4 AND f.figure_id=$5
 AND f.scope=$6 AND f.part_id IS NOT DISTINCT FROM $7 AND f.option_key IS NOT DISTINCT FROM $8 AND f.panel_index=$9
 FOR UPDATE OF q`, a.Tenant, a.User, id, in.Expected, in.ID, in.Scope, in.Part, in.Option, in.Index).Scan(&old, &current, &p.Unit, &p.Scope, &p.Part, &p.Option, &p.Index, &p.Label, &p.Kind, &p.Page, &p.Bounds, &p.Group, &p.Segment, &source, &svg)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrStale
		}
		if err != nil {
			return err
		}
		cmd = FigureCommand{PanelTask: PanelTask{Revision: old, Unit: p.Unit}, Instruction: in.Instruction,
			Decision: service.Decision{Request: service.Request{RequestID: uuid.NewString()}, Option: "redraw"}}
		figure := in.ID
		if current {
			cmd.Revision, cmd.Run, cmd.Card, cmd.Expected = uuid.NewString(), uuid.NewString(), uuid.NewString(), 1
			figure = hash(a.Tenant, cmd.Revision, p.Unit)
			if err = c.RedrawDraft(old, cmd.Revision, in.ID, figure); err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `INSERT INTO ai_drafts VALUES($1,$2,$3,$4,$5,$6,NULL)`, a.Tenant, cmd.Revision, old, id, cmd.Run, hash(in)); err != nil {
				return err
			}
			if svg != "" && !visitLabels(svg, func(text string) bool {
				p.Labels = append(p.Labels, printedPoint.FindAllString(text, -1)...)
				return true
			}) {
				return ErrInvalid
			}
			slices.Sort(p.Labels)
			p.Labels = slices.Compact(p.Labels)
			if _, err = tx.Exec(ctx, `INSERT INTO ai_panels(tenant_id,revision_id,figure_id,spec,state,candidate)
 VALUES($1,$2,$3,$4,'pending',$5)`, a.Tenant, cmd.Revision, figure, p, candidate{Source: source}); err != nil {
				return err
			}
			err = db.New(tx).CreateCard(ctx, db.CreateCardParams{TenantID: a.Tenant, CardID: cmd.Card, RevisionID: &cmd.Revision,
				FigureID: &figure, Domain: "extract_figure", RunID: cmd.Run, ExpectedVersion: 1, DedupKey: hash(cmd.Revision, figure)})
		} else {
			err = tx.QueryRow(ctx, `SELECT card_id,run_id,expected_version FROM decision_cards WHERE tenant_id=$1
 AND revision_id=$2 AND figure_id=$3 AND state='pending' FOR UPDATE`, a.Tenant, old, figure).Scan(&cmd.Card, &cmd.Run, &cmd.Expected)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrStale
			}
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "INSERT INTO figure_redraw_requests VALUES($1,$2,$3,$4,$5)", a.Tenant, cmd.Revision, figure, cmd.Card, cmd.Instruction)
		return err
	})
	if err != nil {
		return err
	}
	worker := *e
	if resolve := worker.cfg.ResolveModel; resolve != nil {
		worker.cfg.Generator = resolve(ctx, a.User, "paper")
		worker.cfg.Critic = resolve(ctx, a.User, "recheck")
	}
	_, err = worker.DecideFigure(ctx, a, cmd)
	return err
}

func (e Engine) WithModelResolver(resolve func(context.Context, string, string) Model) *Engine {
	e.cfg.ResolveModel = resolve
	return &e
}
