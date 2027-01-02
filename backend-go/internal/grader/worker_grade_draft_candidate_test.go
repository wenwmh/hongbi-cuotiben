package grader

import (
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// @regression HB-REG-REAL-E2E-20261229
func TestAutoDraftCandidateKeepsSlotWhenStemArrives(t *testing.T) {
	pg, owner := setupAnchorPriorityTest(t)
	id, _ := seedAnchorBatch(t, pg.Pool, owner, nil)
	ctx := t.Context()
	tx, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	q := sqlcgen.New(tx)
	stem := "求函数的零点"
	var slot string
	short, placeholder := "略", draftPlaceholder("1")
	// Student WrongExcerptLatex must NEVER upgrade an incomplete draft pool question or pollute stem_latex.
	for _, excerpt := range []*string{nil, &short, &placeholder, &stem} {
		batch, err := q.GetBatchByID(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		rows, err := ensureAutoDraftPaperTx(ctx, q, batch, nil, []GradedQuestion{{QuestionNo: "1", WrongExcerptLatex: excerpt}}, false, false)
		if err != nil {
			t.Fatal(err)
		}
		item := rows["1"]
		got, err := q.GetQuestionByID(ctx, item.QuestionID)
		if err != nil || got.PoolStatus != "incomplete" || (slot != "" && slot != item.ID) || got.StemLatex != placeholder {
			t.Fatalf("wrong excerpt must not upgrade draft pool stem: %v, slot=%s status=%s stem=%s", err, item.ID, got.PoolStatus, got.StemLatex)
		}
		slot = item.ID
	}
	// Once DraftStandard provides a real non-placeholder stem (dq.StemLatex), upgrade in place keeping the same slot!
	draftJSON := mustMarshalNoEscape(DraftStandard{
		Status: "ready", UpdatedAt: "2027-01-02T00:00:00.000Z",
		Questions: []DraftStandardQuestion{{No: "1", Kind: "written", MaxScore: 5, StemLatex: stem, AnswerLatex: "x=1"}},
	})
	if err := q.UpdateBatchDraftStandard(ctx, sqlcgen.UpdateBatchDraftStandardParams{ID: id, DraftStandard: draftJSON}); err != nil {
		t.Fatal(err)
	}
	batch, err := q.GetBatchByID(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := ensureAutoDraftPaperTx(ctx, q, batch, nil, []GradedQuestion{{QuestionNo: "1"}}, false, false)
	if err != nil {
		t.Fatal(err)
	}
	item := rows["1"]
	got, err := q.GetQuestionByID(ctx, item.QuestionID)
	if err != nil || got.PoolStatus != "candidate" || item.ID != slot || got.StemLatex != stem {
		t.Fatalf("expected DraftStandard stem to upgrade existing slot: err=%v slot=%s wantSlot=%s status=%s stem=%s", err, item.ID, slot, got.PoolStatus, got.StemLatex)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestStandardOrderIncludesOmissionsAndModuleParts(t *testing.T) {
	standards := []StandardItem{
		{No: "1"}, {No: "M2-1", Parts: []StandardPartItem{{PartNo: "(1)", ID: "p"}}}, {No: "7"}, {No: "2"},
	}
	rows := ReconcileGrades(map[string]GradedQuestion{
		"2":       {QuestionNo: "2", Verdict: "wrong"},
		"m2-1(1)": {QuestionNo: "M2-1(1)", Verdict: "correct", Score: floatPtr(0)},
		"1":       {QuestionNo: "1", Verdict: "correct"},
	}, standards)
	if len(rows) != len(standards) {
		t.Fatalf("rows: %+v", rows)
	}
	for i, std := range standards {
		if rows[i].QuestionNo != std.No {
			t.Fatalf("unexpected row %d: %+v", i, rows)
		}
	}
	if len(rows[1].PartResults) != 1 || rows[1].PartResults[0].PartID != "p" || rows[2].Verdict != "review" {
		t.Fatalf("lost composite or omission: %+v", rows)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestStandardOrderPromptAndQuestionNoLimit(t *testing.T) {
	std := []StandardItem{{No: "M2-1"}}
	for _, only := range []string{"", "M2-1"} {
		prompt := ComposeGradingPrompt(GradingPromptInput{Standards: std, Only: only})
		if !strings.Contains(prompt, "standards[].no") || !strings.Contains(prompt, "保留模块前缀") {
			t.Fatal("missing canonical number instruction")
		}
	}
	raw := rawGradeRow{QuestionNo: "M2-" + strings.Repeat("甲", 61), Verdict: "review"}
	if err := validateGradeRow(&raw, 0, nil); err != nil {
		t.Fatal(err)
	}
	raw.QuestionNo += "乙"
	if err := validateGradeRow(&raw, 0, nil); err == nil {
		t.Fatal("accepted a 65-rune label")
	}
}
