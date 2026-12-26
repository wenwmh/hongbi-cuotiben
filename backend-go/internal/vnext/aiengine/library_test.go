package aiengine

import (
	"errors"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

func TestPublishedPanelRedraw(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{Tools: client(t), Generator: model(pass), Critic: model(pass)})
	task := draft(t, e, "q")
	first, err := e.Draw(ctx, owner, task)
	must(t, err)
	approve := func(d service.Decision) {
		t.Helper()
		must(t, e.Resolve(ctx, owner, "q", d))
		if err := e.Resolve(ctx, owner, "q", d); !errors.Is(err, ErrStale) {
			t.Fatal(err)
		}
	}
	approve(decide(task, first, "approve_svg").Decision)
	target := RedrawTarget{ID: hash(owner.Tenant, task.Revision, task.Unit), Index: 1, Scope: "stem", Expected: 2, Instruction: "加粗线条"}
	must(t, e.Redraw(ctx, owner, "q", target))
	bank, err := e.domain.Library(ctx, owner, "q")
	must(t, err)
	q := bank.Questions[0]
	must(t, e.Decorate(ctx, owner, &q))
	if q.Version != 3 || len(q.Cards) != 1 || len(q.Cards[0].Proposed) != 1 {
		t.Fatalf("missing candidate: %+v", q.Cards)
	}
	_, err = e.domain.CreateNode(ctx, owner, service.Node{ID: "new", Subject: "math", Dimension: "knowledge_point", Name: "新考点"})
	must(t, err)
	_, err = e.domain.ChangeTags(ctx, owner, "q", service.TagChange{Primary: "new", Expected: 3})
	must(t, err)
	card := q.Cards[0]
	approve(service.Decision{Request: req(), Card: card.ID, Expected: card.Version, Option: "approve_svg"})
	count(t, e, "SELECT count(*) FROM published_questions", 2)
	count(t, e, "SELECT count(*) FROM bank_heads JOIN question_tags USING(tenant_id,revision_id) WHERE revision_id=current_revision_id AND revision_no=5 AND node_id='new'", 1)
}

func TestSiblingRedraw(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{Tools: client(t), Generator: model(pass), Critic: model(pass), AutoKinds: []string{"geometry"}})
	pages, err := e.Ingest(ctx, owner, "pair", [][]byte{picture(1), picture(2)})
	must(t, err)
	plan := Plan{Batch: "pair", Run: "run", Question: service.Question{ID: "pair", Subject: "math", Type: "geometry", Stem: "圆心O", Answer: "A", Tags: []string{"tag"}}}
	for i, unit := range []string{"one", "two"} {
		plan.Panels = append(plan.Panels, Panel{Unit: unit, Group: unit, Scope: "stem", Index: int16(i + 1), Labels: []string{"O"}, Region: Region{pages[i], [4]int{0, 0, 320, 240}, "geometry"}})
	}
	rev, err := e.Plan(ctx, owner, plan)
	must(t, err)
	for _, p := range plan.Panels {
		_, err = e.Draw(ctx, owner, PanelTask{rev, plan.Run, p.Unit})
		must(t, err)
	}
	target := RedrawTarget{Index: 1, Scope: "stem", Expected: 2, Instruction: "加粗线条"}
	must(t, e.Redraw(ctx, owner, "pair", target))
	target.Expected = 3
	target.ID = hash(owner.Tenant, rev, "two")
	if err = e.Redraw(ctx, owner, "pair", target); !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	target.Index = 2
	must(t, e.Redraw(ctx, owner, "pair", target))
	bank, err := e.domain.Library(ctx, owner, "pair")
	must(t, err)
	q := bank.Questions[0]
	must(t, e.Decorate(ctx, owner, &q))
	if len(q.Cards) != 2 || q.Version != 3 {
		t.Fatal(q.Cards)
	}
	for i, card := range q.Cards {
		if len(card.Proposed) != 1 {
			t.Fatal(card)
		}
		must(t, e.Resolve(ctx, owner, "pair", service.Decision{Request: req(), Card: card.ID, Expected: card.Version, Option: "approve_svg"}))
		count(t, e, "SELECT count(*) FROM published_questions", 1+i)
	}
	count(t, e, `SELECT count(*) FROM bank_heads h JOIN question_figures f USING(tenant_id,revision_id)
 JOIN ai_drafts d ON d.tenant_id=h.tenant_id AND d.published_id=h.revision_id
 WHERE h.revision_no=4 AND f.provenance->>'draft'=d.revision_id AND f.carrier='svg'`, 2)
}
