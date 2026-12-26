package aiengine

import (
	"context"
	"encoding/json"
	"image"
	"regexp"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
	db "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

type Panel struct {
	Region
	Unit, Group         string
	Segment             int16
	Scope, Part, Option string
	Index               int16
	Label               string
	Labels              []string
}
type Plan struct {
	Batch, Run string
	Question   service.Question
	Panels     []Panel
}

func (e *Engine) Ingest(ctx context.Context, a service.Actor, batch string, pages [][]byte) ([]string, error) {
	if batch == "" || len(pages) < 1 || len(pages) > 100 {
		return nil, ErrInvalid
	}
	ids := make([]string, len(pages))
	_, err := e.domain.AICommand(ctx, a, "", func(c service.AITransaction) error {
		for i, b := range pages {
			id, err := c.SourcePage(b, int32(i+1))
			if err != nil {
				return err
			}
			ids[i] = id
			if _, err = c.Tx().Exec(ctx, "INSERT INTO ai_sources VALUES($1,$2,$3,$4)", a.Tenant, id, a.User, batch); err != nil {
				return err
			}
		}
		return nil
	})
	return ids, err
}

var kinds = []string{"geometry", "function_plot", "coordinate", "solid_geometry", "number_line", "circuit", "statistical_chart"}
var printedPoint = regexp.MustCompile(`[A-Z]`)
var caption = regexp.MustCompile(`备用图|图[（(]?[0-9]+[）)]?`)

func normalize(s string) string {
	return strings.NewReplacer("(", "", ")", "", "（", "", "）", "", " ", "").Replace(s)
}
func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func validatePlan(plan Plan) error {
	q := plan.Question
	if plan.Batch == "" || plan.Run == "" || len(plan.Panels) == 0 || len(plan.Panels) > 96 || len(q.Tags) == 0 {
		return ErrInvalid
	}
	owners := map[string]string{"": q.Media}
	text := q.Stem
	for _, p := range q.Parts {
		owners[p.ID] = p.Media
		text += "\n" + p.Stem
	}
	options := map[[2]string]string{}
	for _, o := range q.Options {
		part := ""
		if o.PartID != nil {
			part = *o.PartID
		}
		options[[2]string{part, o.Key}] = o.Text
	}
	counts := map[[3]string]int16{}
	labels := map[string]bool{}
	titles := map[string]bool{}
	units := map[string]bool{}
	for i := range plan.Panels {
		p := &plan.Panels[i]
		mode, exists := owners[p.Part]
		key := [3]string{p.Scope, p.Part, p.Option}
		counts[key]++
		if !exists || !slices.Contains(kinds, p.Kind) || p.Unit == "" || units[p.Unit] || p.Group == "" || p.Page == "" ||
			p.Index != counts[key] || p.Index > 12 || p.Segment < 0 || len(p.Label) > 64 {
			return ErrInvalid
		}
		units[p.Unit] = true
		switch p.Scope {
		case "stem", "part":
			if (p.Scope == "part") != (p.Part != "") || p.Option != "" {
				return ErrInvalid
			}
			if p.Label != "" {
				if titles[normalize(p.Label)] {
					return ErrInvalid
				}
				titles[normalize(p.Label)] = true
			}
		case "option":
			if _, ok := options[[2]string{p.Part, p.Option}]; !ok || mode != "per_option_figures" {
				return ErrInvalid
			}
		default:
			return ErrInvalid
		}
		if len(plan.Panels) == 1 {
			p.Labels = append(p.Labels, printedPoint.FindAllString(text, -1)...)
		}
		slices.Sort(p.Labels)
		p.Labels = slices.Compact(p.Labels)
		if len(p.Labels) > 32 {
			return ErrInvalid
		}
		for _, s := range p.Labels {
			if strings.TrimSpace(s) == "" || len(s) > 64 {
				return ErrInvalid
			}
			labels[s] = true
		}
	}
	for _, s := range printedPoint.FindAllString(text, -1) {
		if !labels[s] {
			return ErrEvidence
		}
	}
	for _, s := range caption.FindAllString(text, -1) {
		if !titles[normalize(s)] {
			return ErrEvidence
		}
	}
	for owner, mode := range owners {
		if mode == "shared_stem_diagram" && counts[[3]string{"stem", "", ""}]+counts[[3]string{"part", owner, ""}] == 0 {
			return ErrEvidence
		}
		has := false
		for k, s := range options {
			if k[0] != owner {
				continue
			}
			if counts[[3]string{"option", owner, k[1]}] > 0 {
				has = true
			} else if strings.TrimSpace(s) == "" {
				return ErrEvidence
			}
		}
		if (mode == "per_option_figures") != has {
			return ErrEvidence
		}
	}
	return nil
}

// Plan freezes the whole ownership manifest before the first model call.
// The client-supplied unit is local to this draft; permanent panel IDs are
// derived in the authenticated namespace.
func (e *Engine) Plan(ctx context.Context, a service.Actor, in Plan) (string, error) {
	in.Panels = slices.Clone(in.Panels)
	for i := range in.Panels {
		in.Panels[i].Labels = slices.Clone(in.Panels[i].Labels)
	}
	if err := validatePlan(in); err != nil {
		return "", err
	}
	fp := hash(in)
	rev := uuid.NewString()
	_, err := e.domain.AICommand(ctx, a, "", func(c service.AITransaction) error {
		tx := c.Tx()
		_, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", hash(a.Tenant, in.Question.ID))
		if err != nil {
			return err
		}
		var existing, prev string
		err = tx.QueryRow(ctx, `SELECT revision_id,plan_digest FROM ai_drafts JOIN questions USING(tenant_id,question_id)
    WHERE tenant_id=$1 AND question_id=$2 AND owner_id=$3 AND archived_at IS NULL`, a.Tenant, in.Question.ID, a.User).Scan(&existing, &prev)
		if err == nil {
			if prev != fp {
				return ErrStale
			}
			rev = existing
			return nil
		}
		if err != pgx.ErrNoRows {
			return err
		}
		if err = c.Draft(in.Question, rev); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "INSERT INTO ai_drafts VALUES($1,$2,$3,$4,$5,$6,NULL)", a.Tenant, rev, in.Batch, in.Question.ID, in.Run, fp)
		if err != nil {
			return err
		}
		for index, p := range in.Panels {
			// A new region ID cannot make a whole image and a nested option
			// independent evidence. Adjacent panels may share whitespace.
			rect := panelRect(p)
			for _, prior := range in.Panels[:index] {
				if prior.Page == p.Page && (rect.In(panelRect(prior)) || panelRect(prior).In(rect)) {
					return ErrEvidence
				}
			}
			if err = addPanel(ctx, tx, a, in.Batch, rev, p); err != nil {
				return err
			}
		}
		return nil
	})
	return rev, err
}

func panelRect(p Panel) image.Rectangle {
	b := p.Bounds
	return image.Rect(b[0], b[1], b[2], b[3])
}

func addPanel(ctx context.Context, tx pgx.Tx, a service.Actor, batch, rev string, p Panel) error {
	var w, h, angle int
	err := tx.QueryRow(ctx, `SELECT width_px,height_px,rotation_applied FROM ai_sources JOIN document_pages USING(tenant_id,page_id)
  WHERE tenant_id=$1 AND page_id=$2 AND owner_id=$3 AND batch=$4`, a.Tenant, p.Page, a.User, batch).Scan(&w, &h, &angle)
	if err != nil {
		return err
	}
	if angle == 90 || angle == 270 {
		w, h = h, w
	}
	if !valid(p.Bounds, w, h) {
		return ErrEvidence
	}
	q := db.New(tx)
	b := make([]int32, 4)
	for i, v := range p.Bounds {
		b[i] = int32(v)
	}
	err = q.AddEvidenceUnit(ctx, db.AddEvidenceUnitParams{TenantID: a.Tenant, RevisionID: rev, PageID: p.Page,
		EvidenceUnitID: p.Unit, RegionID: p.Group, SegmentNo: p.Segment, Bounds: b})
	if err != nil {
		return err
	}
	id := hash(a.Tenant, rev, p.Unit)
	err = q.AddQuestionFigure(ctx, db.AddQuestionFigureParams{TenantID: a.Tenant, RevisionID: rev, FigureID: id, Scope: p.Scope,
		PartID: optional(p.Part), OptionKey: optional(p.Option), PanelIndex: p.Index, PanelLabel: p.Label, FigureKind: p.Kind,
		Carrier: "pending", EvidenceUnitID: p.Unit, Provenance: []byte("{}")})
	if err != nil {
		return err
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "INSERT INTO ai_panels(tenant_id,revision_id,figure_id,spec) VALUES($1,$2,$3,$4)", a.Tenant, rev, id, raw)
	return err
}
