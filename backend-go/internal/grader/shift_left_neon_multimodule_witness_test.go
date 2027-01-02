package grader

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeft_MultiModuleWindowPageSetAndBareMultiCandidateValidation(t *testing.T) {
	// 1. Overlapping sliding windows (HighRes: pages 1-4 and 4-7): M1 Q1 spans pages [3, 4].
	//    Window 2 emits continuation on page 4 as bare "1" AND M2 Q1 on page 6 as bare "1".
	stds := []StandardItem{
		{
			PaperItemID: "pi-m1-1", No: "1", Kind: "written", MaxScore: 5,
			Rubric: []RubricItem{
				{ID: "m1-r1", Step: "设未知数", Points: 2},
				{ID: "m1-r2", Step: "求解", Points: 3},
			},
		},
		{
			PaperItemID: "pi-m2-1", No: "1", Kind: "written", MaxScore: 10,
			Rubric: []RubricItem{
				{ID: "m2-r1", Step: "作辅助线", Points: 4},
				{ID: "m2-r2", Step: "证明全等", Points: 6},
			},
		},
		{
			PaperItemID: "pi-m1-2", No: "2", Kind: "written", MaxScore: 5,
			Parts: []StandardPartItem{{ID: "m1-p1", PartNo: "(1)", MaxScore: 2}, {ID: "m1-p2", PartNo: "(2)", MaxScore: 3}},
		},
		{
			PaperItemID: "pi-m2-2", No: "2", Kind: "written", MaxScore: 10,
			Parts: []StandardPartItem{{ID: "m2-p1", PartNo: "(1)", MaxScore: 4}, {ID: "m2-p2", PartNo: "(2)", MaxScore: 6}},
		},
	}
	pages := make([]agent.PageImage, 7)
	for i := range pages {
		pages[i] = agent.PageImage{Page: i + 1, Data: "AA==", MimeType: "image/jpeg"}
	}
	winCalls := 0
	merged, err := GradeWindows(context.Background(), GradingInput{
		Pages: pages, HighRes: true, Questions: stds,
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			winCalls++
			if winCalls == 1 {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{{
						"question_no": "1", "page": 3, "pages": []int{3, 4},
						"verdict": "correct", "score": 5.0, "max_score": 5.0,
						"student_answer_latex": "x=2",
						"step_scores": []map[string]any{
							{"stepId": "m1-r1", "step": "设未知数", "score": 2, "maxScore": 2},
							{"stepId": "m1-r2", "step": "求解", "score": 3, "maxScore": 3},
						},
					}},
				})
				return &agent.RunResult{Data: v}, verr
			}
			// Window 2 (pages 4-7): continuation of M1-1 on page 4 + bare "1" for M2-1 on page 6 + bare "2" for M2-2 on page 7!
			v, verr := req.Validate(map[string]any{
				"results": []map[string]any{
					{
						"question_no": "1", "page": 4, "pages": []int{4},
						"verdict": "correct", "score": 5.0, "max_score": 5.0,
						"student_answer_latex": "x=2",
						"step_scores": []map[string]any{
							{"stepId": "m1-r1", "step": "设未知数", "score": 2, "maxScore": 2},
							{"stepId": "m1-r2", "step": "求解", "score": 3, "maxScore": 3},
						},
					},
					{
						"question_no": "1", "page": 6, "pages": []int{6},
						"verdict": "correct", "score": 10.0, "max_score": 10.0,
						"student_answer_latex": "证明完成",
						"step_scores": []map[string]any{
							{"stepId": "m2-r1", "step": "作辅助线", "score": 4, "maxScore": 4},
							{"stepId": "m2-r2", "step": "证明全等", "score": 6, "maxScore": 6},
						},
					},
					{
						"question_no": "2", "page": 7, "pages": []int{7},
						"verdict": "correct", "score": 10.0, "max_score": 10.0,
						"part_results": []map[string]any{
							{"partId": "m2-p1", "partNo": "(1)", "verdict": "correct", "score": 4, "maxScore": 4},
							{"partId": "m2-p2", "partNo": "(2)", "verdict": "correct", "score": 6, "maxScore": 6},
						},
					},
				},
			})
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil {
		t.Fatalf("GradeWindows multi-module overlap failed: %v", err)
	}
	m1, ok1 := merged["slot:pi-m1-1"]
	m2, ok2 := merged["slot:pi-m2-1"]
	if !ok1 || !ok2 || m1.Score == nil || *m1.Score != 5 || m2.Score == nil || *m2.Score != 10 {
		t.Fatalf("page-set overlap tracking failed: m1=%+v m2=%+v", m1, m2)
	}
	if len(m2.Pages) != 1 || m2.Pages[0] != 6 {
		t.Fatalf("M1 page-4 continuation hijacked M2 slot: m2.Pages=%v", m2.Pages)
	}

	// Standalone Window 2 with ONLY bare "1" matching M2-1's rubric must pass validation (occurrence == 1).
	disambig, _, _, _ := disambiguateStandardsForWindow(stds)
	if _, err := validateGradesPayload(map[string]any{
		"results": []map[string]any{{
			"question_no": "1", "page": 6, "pages": []int{6},
			"verdict": "correct", "score": 10.0, "max_score": 10.0,
			"step_scores": []map[string]any{
				{"stepId": "m2-r1", "step": "作辅助线", "score": 4, "maxScore": 4},
				{"stepId": "m2-r2", "step": "证明全等", "score": 6, "maxScore": 6},
			},
		}},
	}, 1, disambig); err != nil {
		t.Fatalf("bare Q1 in window 2 matching M2-1 rubric was wrongly rejected: %v", err)
	}
	// Invalid ghost rubric step must still be rejected.
	if _, err := validateGradesPayload(map[string]any{
		"results": []map[string]any{{
			"question_no": "1", "page": 6, "pages": []int{6},
			"verdict": "correct", "score": 10.0, "max_score": 10.0,
			"step_scores": []map[string]any{{"stepId": "ghost", "step": "不存在", "score": 10, "maxScore": 10}},
		}},
	}, 1, disambig); err == nil {
		t.Fatal("ghost rubric step must still be rejected")
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeft_PartWitnessParenNormAndMultiModuleWitnessAlignment(t *testing.T) {
	falseBool := false
	validReceipt := "math-v1.bbbbbbbbbbbbbbbb." + strings.Repeat("c", 64)

	// 1. Bare numeric partNo ("2" / "2.") normalizes to "(2)" -> "23(2)", NOT "232".
	if got := formatPartWitnessNo("23.", "2."); got != "23(2)" {
		t.Fatalf("formatPartWitnessNo(23., 2.) = %q, want 23(2)", got)
	}
	wPart := agent.NewMathWitnessSession()
	wPart.RecordWithDetails("23(2)",
		pytools.MathWitnessVerifyRequest{
			Queries:      []pytools.MathWitnessQuery{{Name: "q", CandidateExpr: "3"}},
			Propositions: []string{"check_equal(AB,CD)"},
		},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Queries:      []pytools.MathWitnessQueryResult{{Name: "q", Verified: false}},
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_equal(AB,CD)", Holds: false}},
		}, false, &falseBool,
	)
	gradeRow := rawGradeRow{
		QuestionNo: "23", Verdict: "correct", Score: floatPtr(10), MaxScore: 10,
		PartResults: []rawAIPartResult{
			{PartNo: "1.", Verdict: "correct", Score: floatPtr(4), MaxScore: floatPtr(4), StudentAnswerLatex: "1"},
			{PartNo: "2.", Verdict: "correct", Score: floatPtr(6), MaxScore: floatPtr(6), StudentAnswerLatex: "3"},
		},
	}
	if err := validateGradeRow(&gradeRow, 0, nil, wPart); err == nil {
		t.Fatal("validateGradeRow must normalize bare partNo '2.' to '23(2)' and block falsified sub-part")
	}
	if _, err := validateRecheckOutput(map[string]any{
		"reading": "(1)1;(2)3", "verdict": "correct", "score": 10.0, "max_score": 10.0,
		"issues": []string{}, "comment": "ok", "step_scores": []any{}, "intentSummary": "", "questionToTeacher": "",
		"part_results": []map[string]any{
			{"partNo": "1", "verdict": "correct", "score": 4.0, "maxScore": 4.0, "studentAnswerLatex": "1"},
			{"partNo": "2", "verdict": "correct", "score": 6.0, "maxScore": 6.0, "studentAnswerLatex": "3"},
		},
	}, "23", 10, nil, nil, wPart); err == nil {
		t.Fatal("validateRecheckOutput must normalize bare partNo '2' to '23(2)' and block falsified sub-part")
	}

	// 2. Single-module window in SolveBeforeGrade: witness called on "M2-1" while emitting bare "1".
	tools := []agent.ToolDef{{Name: "verify_geometry_numeric"}}
	solved, _, err := SolveBeforeGrade(context.Background(), SolveBeforeGradeInput{
		Pages: []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Tools: tools,
		Ask: func(runCtx context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			sess := agent.MathWitnessSessionFromContext(runCtx)
			// First record falsified M2-1 -> bare "1" (single occurrence) MUST be rejected!
			sess.RecordWithDetails("M2-1",
				pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q", CandidateExpr: "90"}}},
				&pytools.MathWitnessVerifyResponse{
					OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
					Queries: []pytools.MathWitnessQueryResult{{Name: "q", Verified: false}},
				}, false, nil,
			)
			if _, verr := req.Validate(map[string]any{
				"questions": []map[string]any{
					{"no": "1", "kind": "fill", "maxScore": 4, "stemLatex": "如图，在△ABC中求角", "answerLatex": "90"},
				},
			}); verr == nil {
				t.Fatal("SolveBeforeGrade single-module window must catch M2-1 falsification for bare '1'")
			}
			// Now verify M2-1 = "60" with a valid receipt -> bare "1" MUST recognize unique M2-1 receipt!
			sess.RecordWithDetails("M2-1",
				pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q", CandidateExpr: "60"}}},
				&pytools.MathWitnessVerifyResponse{
					OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
					Queries: []pytools.MathWitnessQueryResult{{Name: "q", Verified: true}}, MathGateReceipt: validReceipt,
				}, true, nil,
			)
			v, verr := req.Validate(map[string]any{
				"questions": []map[string]any{
					{"no": "1", "kind": "fill", "maxScore": 4, "stemLatex": "如图，在△ABC中求角", "answerLatex": "60", "analysisLatex": "解析"},
				},
			})
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil || len(solved) != 1 {
		t.Fatalf("SolveBeforeGrade M2-1 alignment failed: len=%d err=%v", len(solved), err)
	}
	if strings.Contains(solved[0].AnalysisLatex, UnverifiedGeometryAnchorTag) {
		t.Fatalf("unique M2-1 receipt must verify bare '1' in single-module window, got %q", solved[0].AnalysisLatex)
	}

	// 3. Single-module window in GradeWindows: witness falsified M2-1, bare "1" submitted -> rejected!
	multiStds := []StandardItem{{No: "1", MaxScore: 4}, {No: "M2-1", MaxScore: 4}}
	wGrade := agent.NewMathWitnessSession()
	wGrade.RecordWithDetails("M2-1",
		pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q", CandidateExpr: "60"}}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Queries: []pytools.MathWitnessQueryResult{{Name: "q", Verified: false}},
		}, false, nil,
	)
	if _, err := validateGradesPayload(map[string]any{
		"results": []map[string]any{{
			"question_no": "1", "page": 5, "pages": []int{5}, "verdict": "correct",
			"score": 4.0, "max_score": 4.0, "student_answer_latex": "60",
		}},
	}, 1, multiStds, wGrade); err == nil {
		t.Fatal("GradeWindows single-module window must block bare '1' when M2-1 is falsified")
	}
	// Same-window double "1": M2-1 falsification must NOT reject the 1st "1" (Module 1), only the 2nd "1"!
	rawDouble, _ := json.Marshal(map[string]any{
		"results": []map[string]any{
			{"question_no": "1", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4.0, "max_score": 4.0, "student_answer_latex": "60"},
			{"question_no": "1", "page": 1, "pages": []int{1}, "verdict": "wrong", "score": 0.0, "max_score": 4.0, "student_answer_latex": "60"},
		},
	})
	var parsedDouble any
	_ = json.Unmarshal(rawDouble, &parsedDouble)
	if _, err := validateGradesPayload(parsedDouble, 1, multiStds, wGrade); err != nil {
		t.Fatalf("same-window double '1' must isolate M2-1 falsification from Module 1: %v", err)
	}
}
