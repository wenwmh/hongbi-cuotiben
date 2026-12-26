package aiengine

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"image/png"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/sqlcgen"
)

func decide(in PanelTask, r FigureResult, option string) FigureCommand {
	return FigureCommand{PanelTask: in, Decision: service.Decision{Request: req(), Card: r.CardID, Expected: int32(r.Version), Option: option}}
}
func TestDefaultTeacherSignoff(t *testing.T) {
	ctx := t.Context()
	critic := model(func(in Turn) Reply {
		if in.Prompt != "圆心O" || len(in.Images) != 1 || len(in.Tools) != 1 || in.Tools[0].Name != review {
			t.Fatal("contaminated critic")
		}
		img, err := png.Decode(bytes.NewReader(in.Images[0]))
		must(t, err)
		r, _, _, _ := img.At(20, 20).RGBA()
		if img.Bounds().Dx() != 640 || r>>8 != 23 {
			t.Fatal("missing original")
		}
		return pass(in)
	})
	e := fixture(t, Config{Tools: client(t), Generator: model(pass), Critic: critic})
	p := draft(t, e, "q")
	result, err := e.Draw(ctx, owner, p)
	must(t, err)
	if result.State != "pending" || result.CardID == "" || result.Rounds != 1 || result.Reason != "" {
		t.Fatal(result)
	}
	preview, err := e.Preview(ctx, owner, p)
	must(t, err)
	if !preview.Approvable || preview.Source != code || !strings.Contains(preview.SVG, "circle") {
		t.Fatal("missing candidate")
	}
	count(t, e, "SELECT count(*) FROM published_questions", 0)
	cmd := decide(p, result, "approve_svg")
	out, err := e.DecideFigure(ctx, owner, cmd)
	must(t, err)
	if out.Published == "" || out.State != "approved" {
		t.Fatal(out)
	}
	replay, err := e.DecideFigure(ctx, owner, cmd)
	must(t, err)
	if replay != out {
		t.Fatal(replay)
	}
	count(t, e, "SELECT count(*) FROM question_figures WHERE carrier='svg' AND python_source IS NOT NULL AND provenance->>'approval'='manual'", 1)
	_, err = e.domain.SaveQuestion(ctx, owner, service.Question{ID: "q", Expected: 2, Subject: "math", Type: "geometry", Stem: "圆心X", Answer: "test"})
	if !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
}

func TestThreeRoundsNoFallbackAndRepair(t *testing.T) {
	ctx := t.Context()
	n := 0
	generator := model(func(in Turn) Reply {
		n++
		if len(in.Images) > 2 || n > 1 && !strings.Contains(in.Prompt, code) {
			t.Fatal("lost previous candidate")
		}
		if n == 4 && !strings.Contains(in.Prompt, "去掉辅助线") {
			t.Fatal(in.Prompt)
		}
		return pass(in)
	})
	critic := model(func(in Turn) Reply {
		if n < 4 {
			verdict := Rubric{true, true, true, true, true, "复原印刷图"}
			switch n {
			case 1:
				verdict.Topology = false
			case 2:
				verdict.Markers = false
			case 3:
				verdict.NoSpoiler = false
			}
			return reply(in, verdict)
		}
		return pass(in)
	})
	e := fixture(t, Config{Tools: client(t), Generator: generator, Critic: critic})
	p := draft(t, e, "fail")
	out, err := e.Draw(ctx, owner, p)
	must(t, err)
	if out.Rounds != 3 || out.CardID == "" || out.State != "pending" {
		t.Fatal(out)
	}
	again, err := e.Draw(ctx, owner, p)
	must(t, err)
	if out != again || n != 3 {
		t.Fatal(again)
	}
	count(t, e, "SELECT count(*) FROM ai_draws", 3)
	count(t, e, "SELECT count(*) FROM question_figures WHERE carrier='pending' AND raster_asset_key IS NULL AND svg_content IS NULL", 1)
	count(t, e, "SELECT count(*) FROM decision_cards WHERE state='pending' AND domain='extract_figure'", 1)
	_, err = e.DecideFigure(ctx, owner, decide(p, out, "approve_svg"))
	if !errors.Is(err, ErrReview) {
		t.Fatal(err)
	}
	_, err = e.domain.SaveQuestion(ctx, owner, service.Question{ID: "other", Subject: "math", Type: "fill", Stem: "1+2", Answer: "3", Tags: []string{"tag"}})
	must(t, err)
	deferred, err := e.DecideFigure(ctx, owner, decide(p, out, "defer"))
	must(t, err)
	if deferred.State != "deferred" {
		t.Fatal(deferred)
	}
	resumed, err := e.DecideFigure(ctx, owner, decide(p, out, "resume"))
	must(t, err)
	if resumed.CardID == out.CardID {
		t.Fatal(resumed)
	}
	fix := decide(p, resumed, "redraw")
	fix.Instruction = "去掉辅助线"
	repaired, err := e.DecideFigure(ctx, owner, fix)
	must(t, err)
	if repaired.Version != 2 || repaired.Reason != "" || repaired.State != "pending" {
		t.Fatal(repaired)
	}
	_, err = e.DecideFigure(ctx, owner, decide(p, resumed, "approve_svg"))
	if !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	done, err := e.DecideFigure(ctx, owner, decide(p, repaired, "approve_svg"))
	must(t, err)
	if done.Published == "" {
		t.Fatal(done)
	}
	count(t, e, "SELECT count(*) FROM published_questions", 2)
}

func TestMissingLabelUploadAndTamper(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{Tools: client(t), Generator: model(func(in Turn) Reply {
		return reply(in, map[string]string{"code": "c=Canvas()\nc.circle((0,0),2)"})
	}), Critic: model(pass)})
	p := draft(t, e, "q")
	out, err := e.Draw(ctx, owner, p)
	must(t, err)
	if out.Rounds != 2 || out.CardID == "" || out.Reason == "" {
		t.Fatal(out)
	}
	count(t, e, "SELECT count(*) FROM ai_calls WHERE tool='review_figure'", 0)
	cmd := decide(p, out, "upload_svg")
	cmd.SVG = `<svg viewBox="0 0 300 200"><image href="x"/></svg>`
	_, err = e.DecideFigure(ctx, owner, cmd)
	if !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	cmd.SVG = `<svg viewBox="0 0 300 200"><circle cx="150" cy="100" r="60" stroke="#111827" fill="none"/><text x="150" y="90">O</text></svg>`
	uploaded, err := e.DecideFigure(ctx, owner, cmd)
	must(t, err)
	if uploaded.Version != 2 || uploaded.Reason != "" {
		t.Fatal(uploaded)
	}
	preview, err := e.Preview(ctx, owner, p)
	must(t, err)
	if !preview.Approvable || !strings.Contains(preview.Source, "c.circle") {
		t.Fatal(preview.Reason)
	}
	// An attacker can recompute a plain digest, but cannot sign the new geometry.
	changed := preview.SVG + " "
	_, err = e.pool.Exec(ctx, `UPDATE ai_panels SET candidate=candidate||jsonb_build_object('SVG',$1::text,'SVGHash',$2::text)`, changed, digest([]byte(changed)))
	must(t, err)
	_, err = e.DecideFigure(ctx, owner, decide(p, uploaded, "approve_svg"))
	if !errors.Is(err, ErrReview) {
		t.Fatal(err)
	}
	preview, err = e.Preview(ctx, owner, p)
	must(t, err)
	if preview.Approvable || preview.SVG != "" {
		t.Fatal("tampered output exposed")
	}
	count(t, e, "SELECT count(*) FROM published_questions", 0)
}

func TestManifestIsolation(t *testing.T) {
	q := service.Question{ID: "q", Stem: "圆心O", Media: "per_option_figures", Tags: []string{"tag"}}
	plan := Plan{Batch: "b", Run: "r", Question: q, Panels: []Panel{{Unit: "stem", Group: "s", Scope: "stem", Index: 1, Labels: []string{"O"}, Region: Region{Page: "pg", Kind: "geometry"}}}}
	for _, s := range []string{"A", "B", "C", "D"} {
		plan.Question.Options = append(plan.Question.Options, service.Option{Key: s})
		plan.Panels = append(plan.Panels, Panel{Unit: s, Group: "opt" + s, Scope: "option", Index: 1, Option: s, Region: Region{Page: "pg", Kind: "geometry"}})
	}
	must(t, validatePlan(plan))
	plan.Panels[1].Unit = "stem"
	if validatePlan(plan) == nil {
		t.Fatal("double ownership")
	}
	plan.Panels[1].Unit = "A"
	plan.Question.Stem = "图1，图2，备用图"
	if validatePlan(plan) == nil {
		t.Fatal("missing panel")
	}
	if exactLabels(`<svg><text>X</text></svg>`, plan.Panels[0]) {
		t.Fatal("unexpected point")
	}
}

func TestExplicitAutoAndChannelFailure(t *testing.T) {
	ctx := t.Context()
	cfg := Config{Tools: client(t), Generator: model(pass), Critic: model(pass), AutoKinds: []string{"geometry"}}
	e := fixture(t, cfg)
	result, err := e.Draw(ctx, owner, draft(t, e, "ok"))
	must(t, err)
	if result.State != "approved" || result.Published == "" || result.CardID != "" {
		t.Fatal(result)
	}
	e.cfg.Critic = model(func(in Turn) Reply { r := pass(in); r.Delivered = 0; return r })
	p := draft(t, e, "offline")
	out, err := e.Draw(ctx, owner, p)
	must(t, err)
	if out.CardID == "" || out.Published != "" || out.Reason != "图像通道不可用" {
		t.Fatal(out)
	}
	p.Run = "expired"
	if _, err = e.Draw(ctx, owner, p); !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
}

func TestCompleteOptionAssembly(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{Tools: client(t), Generator: model(pass), Critic: model(pass), AutoKinds: []string{"geometry"}})
	pages, err := e.Ingest(ctx, owner, "five", [][]byte{picture(1), picture(2), picture(3), picture(4), picture(5)})
	must(t, err)
	q := service.Question{ID: "assembly", Subject: "math", Type: "choice", Stem: "圆心O", Answer: "A", Tags: []string{"tag"}, Media: "per_option_figures"}
	plan := Plan{Batch: "five", Run: "run", Question: q}
	for i, key := range []string{"", "A", "B", "C", "D"} {
		unit := "image" + key
		p := Panel{Unit: unit, Group: unit, Scope: "stem", Index: 1, Labels: []string{"O"}, Region: Region{pages[i], [4]int{0, 0, 320, 240}, "geometry"}}
		if key != "" {
			p.Scope, p.Option = "option", key
			plan.Question.Options = append(plan.Question.Options, service.Option{Key: key})
		}
		plan.Panels = append(plan.Panels, p)
	}
	plan.Panels[1].Page = pages[0]
	plan.Panels[1].Bounds[2] = 200
	if _, err = e.Plan(ctx, owner, plan); !errors.Is(err, ErrEvidence) {
		t.Fatal(err)
	}
	plan.Panels[1].Page = pages[1]
	rev, err := e.Plan(ctx, owner, plan)
	must(t, err)
	for i, p := range plan.Panels {
		out, err := e.Draw(ctx, owner, PanelTask{rev, plan.Run, p.Unit})
		must(t, err)
		if out.State != "approved" || (out.Published != "") != (i == 4) {
			t.Fatal(i, out)
		}
	}
	count(t, e, "SELECT count(*) FROM question_figures JOIN published_questions USING(tenant_id,revision_id) WHERE carrier='svg'", 5)
	count(t, e, "SELECT count(*) FROM question_figures JOIN published_questions USING(tenant_id,revision_id) WHERE scope='option'", 4)
}

func TestExactLabelsNestedText(t *testing.T) {
	if exactLabels(`<svg><text>1<tspan>X</tspan></text></svg>`, Panel{}) {
		t.Fatal("unexpected point in direct text child")
	}
	p := Panel{Label: "图1", Labels: []string{"A", "B"}}
	for _, tc := range []struct {
		name, body string
		want       bool
	}{
		{"valid", `<text>A<tspan>1</tspan></text><text>B</text><text>图<tspan>1</tspan></text>`, true},
		{"extra point", `<text>A</text><g><text>X</text></g>`, false},
		{"wrong caption", `<text>图2</text>`, false},
		{"split caption", `<text>图<tspan>2</tspan></text>`, false},
		{"nested point", `<text>1<tspan>X</tspan></text>`, false},
		{"raw math", `<text>1<tspan>\frac</tspan></text>`, false},
		{"malformed", `<text>A</g>`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svg := `<svg xmlns="http://www.w3.org/2000/svg"><g><text>A</text></g><g transform="translate(20,0)">` + tc.body + `</g></svg>`
			if got := exactLabels(svg, p); got != tc.want {
				t.Fatalf("exactLabels=%v, want %v", got, tc.want)
			}
		})
	}
}

func TestRotatedPanelBounds(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{})
	data := picture(12)
	sum := sha256.Sum256(data)
	for _, tc := range []struct {
		id     string
		angle  int16
		matrix []float64
	}{
		{"cw", 90, []float64{0, -1, 240, 1, 0, 0, 0, 0, 1}},
		{"ccw", 270, []float64{0, 1, 0, -1, 0, 320, 0, 0, 1}},
	} {
		t.Run(tc.id, func(t *testing.T) {
			must(t, sqlcgen.New(e.pool).CreatePage(ctx, sqlcgen.CreatePageParams{
				TenantID: owner.Tenant, PageID: tc.id, FileID: tc.id, FilePage: 1, LogicalOrder: 1,
				WidthPx: 320, HeightPx: 240, RotationApplied: tc.angle, Transform: tc.matrix,
				AlgorithmVersion: "rotate", OriginalSha256: sum[:], PageSha256: sum[:],
			}))
			_, err := e.pool.Exec(ctx, "INSERT INTO ai_sources VALUES($1,$2,$3,'batch')", owner.Tenant, tc.id, owner.User)
			must(t, err)
			_, err = e.pool.Exec(ctx, "INSERT INTO restricted_pages VALUES($1,$2,$3)", owner.Tenant, tc.id, data)
			must(t, err)
			plan := Plan{Batch: "batch", Run: "run", Question: service.Question{ID: tc.id, Subject: "math", Type: "geometry", Stem: "圆心O", Answer: "O", Tags: []string{"tag"}},
				Panels: []Panel{{Unit: "u", Group: "g", Scope: "stem", Index: 1, Region: Region{tc.id, [4]int{0, 0, 241, 240}, "geometry"}}}}
			if _, err = e.Plan(ctx, owner, plan); !errors.Is(err, ErrEvidence) {
				t.Fatalf("accepted out-of-view width: %v", err)
			}
			region := Region{tc.id, [4]int{0, 0, 240, 320}, "geometry"}
			plan.Panels[0].Region = region
			rev, err := e.Plan(ctx, owner, plan)
			must(t, err)
			_, err = e.domain.AICommand(ctx, owner, "", func(c service.AITransaction) error {
				_, err := readSlice(ctx, c.Tx(), owner.Tenant, "", rev, "u", region)
				return err
			})
			must(t, err)
		})
	}
}
