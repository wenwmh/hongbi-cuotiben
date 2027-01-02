package grader

import (
	"testing"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestMultiModuleReconcile_CompositeFoldAndExpand(t *testing.T) {
	standards := []StandardItem{
		{PaperItemID: "slot-c1", No: "1", Kind: "choice", MaxScore: 3, StemLatex: "选择第1题"},
		{PaperItemID: "slot-c2", No: "2", Kind: "choice", MaxScore: 3, StemLatex: "选择第2题"},
		{PaperItemID: "slot-f1", No: "1", Kind: "fill", MaxScore: 4, StemLatex: "填空第1题"},
		{PaperItemID: "slot-f2", No: "2", Kind: "fill", MaxScore: 4, StemLatex: "填空第2题"},
		{
			PaperItemID: "slot-w18", No: "18", Kind: "written", MaxScore: 10, StemLatex: "综合解答第18题",
			Parts: []StandardPartItem{
				{ID: "p18-1", PartNo: "(1)", Kind: "written", MaxScore: 4},
				{ID: "p18-2", PartNo: "(2)", Kind: "written", MaxScore: 6},
			},
		},
		{PaperItemID: "slot-19a", No: "19(1)", Kind: "written", MaxScore: 5, StemLatex: "第19题第一问"},
		{PaperItemID: "slot-19b", No: "19(2)", Kind: "written", MaxScore: 5, StemLatex: "第19题第二问"},
	}

	merged := map[string]GradedQuestion{
		"slot:slot-c1": {PaperItemID: "slot-c1", QuestionNo: "1", Page: 1, Pages: []int{1}, Verdict: "correct", Score: f64p(3), MaxScore: 3, Status: "ok"},
		"slot:slot-c2": {PaperItemID: "slot-c2", QuestionNo: "2", Page: 1, Pages: []int{1}, Verdict: "correct", Score: f64p(3), MaxScore: 3, Status: "ok"},
		"slot:slot-f1": {PaperItemID: "slot-f1", QuestionNo: "1", Page: 1, Pages: []int{1}, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok"},
		"slot:slot-f2": {PaperItemID: "slot-f2", QuestionNo: "2", Page: 1, Pages: []int{1}, Verdict: "wrong", Score: f64p(0), MaxScore: 4, Status: "ok"},
		// Model emits unique composite Q18 as flat sub-questions 18(1) & 18(2) without PaperItemID.
		"18(1)": {QuestionNo: "18(1)", Page: 2, Pages: []int{2}, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok", StudentAnswerLatex: "x=2"},
		"18(2)": {QuestionNo: "18(2)", Page: 2, Pages: []int{2}, Verdict: "partial", Score: f64p(5), MaxScore: 6, Status: "ok", StudentAnswerLatex: "S=12"},
		// Model emits flat standards 19(1) & 19(2) as one composite parent 19.
		"19": {
			QuestionNo: "19", Page: 2, Pages: []int{2}, Verdict: "partial", Score: f64p(8), MaxScore: 10, Status: "ok",
			PartResults: []GradedPartResult{
				{PartNo: "(1)", Verdict: "correct", Score: f64p(5), MaxScore: 5},
				{PartNo: "(2)", Verdict: "partial", Score: f64p(3), MaxScore: 5},
			},
		},
	}

	rows, anomalies := ReconcileGradesWithAudit(merged, standards, true)
	if len(anomalies) != 0 {
		t.Fatalf("1210-P0-3: expected ZERO anomalies on multi-module paper with unique composite 18 & 19, got %+v", anomalies)
	}
	if len(rows) != 7 {
		t.Fatalf("expected 7 reconciled rows, got %d: %+v", len(rows), rows)
	}

	// Verify Q18 folded cleanly into slot-w18 with score 9/10, status=ok, 2 part results.
	q18 := rows[4]
	if q18.PaperItemID != "slot-w18" || q18.QuestionNo != "18" || q18.Status != "ok" || q18.Verdict != "partial" || q18.Score == nil || *q18.Score != 9 || q18.MaxScore != 10 {
		t.Fatalf("Q18 failed to fold on multi-module paper: %+v", q18)
	}
	if len(q18.PartResults) != 2 || q18.PartResults[0].PartID != "p18-1" || q18.PartResults[1].PartID != "p18-2" {
		t.Fatalf("Q18 part results not mapped to canonical PartIDs: %+v", q18.PartResults)
	}

	// Verify 19(1) and 19(2) expanded cleanly to their slots.
	if rows[5].PaperItemID != "slot-19a" || rows[5].Score == nil || *rows[5].Score != 5 || rows[5].Status != "ok" {
		t.Fatalf("Q19(1) failed to expand on multi-module paper: %+v", rows[5])
	}
	if rows[6].PaperItemID != "slot-19b" || rows[6].Score == nil || *rows[6].Score != 3 || rows[6].Status != "ok" {
		t.Fatalf("Q19(2) failed to expand on multi-module paper: %+v", rows[6])
	}
}

// @regression HB-REG-CARBON-WAVE2-20270101
func TestMultiModuleReconcile_SkipsBareFoldOnDuplicateNoAndHandlesUnslotted(t *testing.T) {
	// 1. When "1" has TWO composite parents (slot-b1 & slot-c1 without page/slot_id disambiguation),
	//    bare flat "1(1)" MUST NOT ambiguously fold into either composite "1".
	dupStds := []StandardItem{
		{
			PaperItemID: "slot-b1", No: "1", Kind: "written", MaxScore: 8,
			Parts: []StandardPartItem{{ID: "p1", PartNo: "(1)", MaxScore: 4}, {ID: "p2", PartNo: "(2)", MaxScore: 4}},
		},
		{
			PaperItemID: "slot-c1", No: "1", Kind: "written", MaxScore: 8,
			Parts: []StandardPartItem{{ID: "q1", PartNo: "(1)", MaxScore: 4}, {ID: "q2", PartNo: "(2)", MaxScore: 4}},
		},
		{
			PaperItemID: "slot-w18", No: "18", Kind: "written", MaxScore: 10,
			Parts: []StandardPartItem{{ID: "w1", PartNo: "(1)", MaxScore: 4}, {ID: "w2", PartNo: "(2)", MaxScore: 6}},
		},
	}
	merged := map[string]GradedQuestion{
		"1(1)":  {QuestionNo: "1(1)", Page: 1, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok"},
		"18(1)": {QuestionNo: "18(1)", Page: 2, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok"},
		"18(2)": {QuestionNo: "18(2)", Page: 2, Verdict: "correct", Score: f64p(6), MaxScore: 6, Status: "ok"},
	}
	rows, anomalies := ReconcileGradesWithAudit(merged, dupStds, true)
	if len(rows) != 3 {
		t.Fatalf("expected 3 slots, got %d", len(rows))
	}
	// Neither composite "1" folded from ambiguous bare "1(1)" -> both remain needs_review, and "1(1)" is audited.
	if rows[0].Status != "needs_review" || rows[0].Score != nil || rows[1].Status != "needs_review" || rows[1].Score != nil {
		t.Fatalf("ambiguous duplicate composite Q1 must not bare-fold 1(1): %+v", rows[:2])
	}
	if len(anomalies) != 1 || anomalies[0].Kind != "unknown_question_no" || anomalies[0].QuestionNo != "1(1)" {
		t.Fatalf("expected only 1(1) audited as unknown_question_no, got %+v", anomalies)
	}
	// Unique Q18 STILL folded cleanly with 10/10!
	if rows[2].PaperItemID != "slot-w18" || rows[2].Status != "ok" || rows[2].Score == nil || *rows[2].Score != 10 {
		t.Fatalf("unique Q18 must still fold cleanly alongside duplicate Q1: %+v", rows[2])
	}

	// 2. Unslotted multi-module standards (PaperItemID == "") also align without dropping rows into extra.
	unslottedStds := []StandardItem{
		{No: "1", Kind: "choice", MaxScore: 3},
		{No: "1", Kind: "fill", MaxScore: 4},
		{No: "18", Kind: "written", MaxScore: 10, Parts: []StandardPartItem{{ID: "p1", PartNo: "(1)", MaxScore: 4}, {ID: "p2", PartNo: "(2)", MaxScore: 6}}},
	}
	unslottedMerged := map[string]GradedQuestion{
		"m1_1":  {QuestionNo: "1", Page: 1, Verdict: "correct", Score: f64p(3), MaxScore: 3, Status: "ok"},
		"m2_1":  {QuestionNo: "1", Page: 2, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok"},
		"18(1)": {QuestionNo: "18(1)", Page: 2, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok"},
		"18(2)": {QuestionNo: "18(2)", Page: 2, Verdict: "correct", Score: f64p(6), MaxScore: 6, Status: "ok"},
	}
	uRows, uAnoms := ReconcileGradesWithAudit(unslottedMerged, unslottedStds, true)
	if len(uAnoms) != 0 || len(uRows) != 3 {
		t.Fatalf("unslotted multi-module reconcile failed: rows=%+v anomalies=%+v", uRows, uAnoms)
	}
	if uRows[0].Score == nil || *uRows[0].Score != 3 || uRows[1].Score == nil || *uRows[1].Score != 4 || uRows[2].Score == nil || *uRows[2].Score != 10 {
		t.Fatalf("unslotted multi-module scores mismatch: %+v", uRows)
	}
}
