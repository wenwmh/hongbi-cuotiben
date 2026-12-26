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
	card := q.Cards[0]
	approve(service.Decision{Request: req(), Card: card.ID, Expected: card.Version, Option: "approve_svg"})
	count(t, e, "SELECT count(*) FROM published_questions", 2)
	count(t, e, "SELECT count(*) FROM bank_heads WHERE revision_id=current_revision_id AND revision_no=4", 1)
}
