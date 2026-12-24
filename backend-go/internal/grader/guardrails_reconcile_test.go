package grader

import (
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

func TestWindowsSplitting(t *testing.T) {
	pages := make([]agent.PageImage, 7)
	for i := range pages {
		pages[i] = agent.PageImage{Page: i + 1}
	}
	ws, err := Windows(pages, WindowOptions{MaxSingle: 3, WindowSize: 3, Stride: 2})
	if err != nil {
		t.Fatalf("Windows err: %v", err)
	}
	if len(ws) != 3 {
		t.Fatalf("Windows(7,3,stride=2) len = %d, want 3", len(ws))
	}
	if ws[0][0].Page != 1 || ws[0][2].Page != 3 || ws[1][0].Page != 3 || ws[2][0].Page != 5 || ws[2][2].Page != 7 {
		t.Fatalf("unexpected windows layout: %v", ws)
	}
	single, err := Windows(pages[:2], WindowOptions{MaxSingle: 3, WindowSize: 3, Stride: 2})
	if err != nil || len(single) != 1 || len(single[0]) != 2 {
		t.Fatalf("Windows(2,3,1) unexpected: %v err=%v", single, err)
	}
}

func TestRegionGuardrailsAllRules(t *testing.T) {
	// 1. Overlap & same-column inversion ([0..1000] norm space) -> PositionWarning attached
	rows := []GradedQuestion{
		{
			QuestionNo: "1", Page: 1, Status: "ok", Verdict: "correct", Score: f64p(5), MaxScore: 5,
			AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 400, 900, 650}}},
		},
		{
			QuestionNo: "2", Page: 1, Status: "ok", Verdict: "correct", Score: f64p(5), MaxScore: 5,
			AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 200, 900, 550}}},
		},
	}
	guarded := ApplyAnswerRegionGuardrails(rows)
	if guarded[0].PositionWarning == "" || guarded[1].PositionWarning == "" {
		t.Fatalf("overlapping/inverted same-column regions must set PositionWarning: q1=%q q2=%q",
			guarded[0].PositionWarning, guarded[1].PositionWarning)
	}

	// 2. Two-column layout exemption: left column bottom -> right column top MUST NOT trigger inversion!
	twoCol := []GradedQuestion{
		{
			QuestionNo: "1", Page: 1, Status: "ok", Verdict: "correct", Score: f64p(5), MaxScore: 5,
			AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{50, 700, 450, 900}}},
		},
		{
			QuestionNo: "2", Page: 1, Status: "ok", Verdict: "correct", Score: f64p(5), MaxScore: 5,
			AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{550, 100, 950, 300}}},
		},
	}
	guardedTwoCol := ApplyAnswerRegionGuardrails(twoCol)
	if guardedTwoCol[0].PositionWarning != "" || guardedTwoCol[1].PositionWarning != "" {
		t.Fatalf("two-column exemption failed: q1=%q q2=%q", guardedTwoCol[0].PositionWarning, guardedTwoCol[1].PositionWarning)
	}

	// 3. Tiny fragment -> warning attached
	tinyWritten := []GradedQuestion{{
		QuestionNo: "18", Page: 1, Status: "ok", Verdict: "partial", Score: f64p(2), MaxScore: 10,
		StudentSteps:  []string{"step 1", "step 2"},
		AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 100, 120, 110}}},
	}}
	guardedTiny := ApplyAnswerRegionGuardrails(tinyWritten)
	if guardedTiny[0].PositionWarning == "" {
		t.Fatalf("tiny fragment on written question should set PositionWarning")
	}

	// 4. Crowded fallback: regions covering >=35% page height on crowded page -> warning attached
	crowded := []GradedQuestion{
		{QuestionNo: "1", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{50, 50, 950, 480}}}},
		{QuestionNo: "2", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{50, 500, 950, 950}}}},
		{QuestionNo: "3", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{50, 40, 950, 450}}}},
		{QuestionNo: "4", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{50, 510, 950, 960}}}},
	}
	guardedCrowded := ApplyAnswerRegionGuardrails(crowded)
	if guardedCrowded[0].PositionWarning == "" || guardedCrowded[1].PositionWarning == "" {
		t.Fatalf("crowded page regions must set PositionWarning, got %q / %q",
			guardedCrowded[0].PositionWarning, guardedCrowded[1].PositionWarning)
	}

	// 5. Cross-page jump anomaly: Q1 on page 1, Q2 on page 3, Q3 on page 1 -> Q2 flagged
	jump := []GradedQuestion{
		{QuestionNo: "1", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 100, 900, 250}}}},
		{QuestionNo: "2", Page: 3, AnswerRegions: []AnswerRegion{{Page: 3, BBox: [4]float64{100, 300, 900, 450}}}},
		{QuestionNo: "3", Page: 1, AnswerRegions: []AnswerRegion{{Page: 1, BBox: [4]float64{100, 500, 900, 650}}}},
	}
	audit := AuditSubmissionAnswerRegions(jump)
	if len(audit["2"]) == 0 {
		t.Fatalf("cross-page jump on Q2 should be audited, got %+v", audit)
	}
}

func TestCheckStandardAndHelpers(t *testing.T) {
	// CheckStandard catches max-score mismatch & out-of-range score against paper standard
	std1 := StandardItem{No: "1", Kind: "choice", MaxScore: 4, AnswerLatex: "B"}
	g1 := GradedQuestion{
		QuestionNo: "1", Page: 1, Verdict: "correct", Score: f64p(5), MaxScore: 5,
		Status: "ok", SelectedOption: sPtr("B"), StudentAnswerLatex: "B",
	}
	checked := CheckStandard(g1, &std1)
	if checked.Status != "needs_review" || checked.Verdict != "review" || checked.Score != nil || checked.MaxScore != 4 {
		t.Fatalf("CheckStandard should flag maxScore mismatch (5 vs 4), got %+v", checked)
	}

	// CheckStandard catches missing composite parts
	stdComp := StandardItem{
		No: "15", Kind: "written", MaxScore: 10,
		Parts: []StandardPartItem{{PartNo: "(1)", MaxScore: 4}, {PartNo: "(2)", MaxScore: 6}},
	}
	checkedComp := CheckStandard(GradedQuestion{QuestionNo: "15", Page: 1, Verdict: "correct", Score: f64p(10), MaxScore: 10, Status: "ok"}, &stdComp)
	if checkedComp.Status != "needs_review" {
		t.Fatalf("CheckStandard should flag missing composite partResults, got %+v", checkedComp)
	}

	// NormalizeSelectedOption handles choice letters, prefix stripping, and multi-choice
	if got := NormalizeSelectedOption(sPtr("a, c")); got == nil || *got != "AC" {
		t.Fatalf("NormalizeSelectedOption('a, c') = %v, want AC", got)
	}
	if got := NormalizeSelectedOption(sPtr("选B")); got == nil || *got != "B" {
		t.Fatalf("NormalizeSelectedOption('选B') = %v, want B", got)
	}

	// AlignCompositeAndFlatGrades folds flat sub-rows into composite parent when parent standard has Parts
	flatChildren := map[string]GradedQuestion{
		"15(1)": {QuestionNo: "15(1)", Page: 1, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok"},
		"15(2)": {QuestionNo: "15(2)", Page: 1, Verdict: "partial", Score: f64p(3), MaxScore: 6, Status: "ok"},
	}
	aligned := AlignCompositeAndFlatGrades(flatChildren, []StandardItem{stdComp})
	if len(aligned) != 1 || aligned["15"].QuestionNo != "15" || aligned["15"].Score == nil || *aligned["15"].Score != 7 {
		t.Fatalf("AlignCompositeAndFlatGrades fold failed: %+v", aligned)
	}
	// Reverse direction: splits composite parent into flat standard rows when paper uses flat sub-questions
	flatStds := []StandardItem{
		{No: "15(1)", Kind: "written", MaxScore: 4},
		{No: "15(2)", Kind: "written", MaxScore: 6},
	}
	split := AlignCompositeAndFlatGrades(aligned, flatStds)
	if len(split) != 2 || split["15(1)"].Score == nil || *split["15(1)"].Score != 4 {
		t.Fatalf("AlignCompositeAndFlatGrades split failed: %+v", split)
	}

	// MarshalJSONNoEscape must NOT escape <, >, &
	raw, err := MarshalJSONNoEscape(map[string]string{"expr": "x < 3 && y > 1"})
	if err != nil {
		t.Fatalf("MarshalJSONNoEscape err: %v", err)
	}
	if strings.Contains(string(raw), `\u003c`) || strings.Contains(string(raw), `\u003e`) || strings.Contains(string(raw), `\u0026`) {
		t.Fatalf("MarshalJSONNoEscape escaped HTML chars: %s", string(raw))
	}

	prompt := ComposeGradingPrompt(GradingPromptInput{Instructions: "严格按步骤给分"})
	if !strings.Contains(prompt, "严格按步骤给分") {
		t.Fatalf("ComposeGradingPrompt missing instructions")
	}
}
