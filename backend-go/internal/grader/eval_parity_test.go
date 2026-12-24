package grader

import (
	"context"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

func f64p(v float64) *float64 { return &v }
func sPtr(s string) *string   { return &s }

func TestEvalMetricsParityAndEdgeCases(t *testing.T) {
	// 1. Direct grading parity: full-width question number, missed question, NFKC transcript match.
	truth := EvalGroundTruth{
		SubmissionID: "fixture",
		Split:        "dev",
		Questions: []EvalTruthQuestion{
			{No: "１", VerdictTruth: "partial", EarnedTruth: 2, MaxScore: 4, StudentAnswerTruth: "1", MustReview: false},
			{No: "2", VerdictTruth: "wrong", EarnedTruth: 0, MaxScore: 4, StudentAnswerTruth: "?", MustReview: true},
		},
	}
	res := Evaluate([]EvalSample{{
		Truth:      truth,
		DurationMs: 10,
		Predictions: []EvalPrediction{{
			GradedQuestion: GradedQuestion{
				QuestionNo: "1", Page: 1, Verdict: "partial", Score: f64p(2), MaxScore: 4,
				Status: "ok", StudentAnswerLatex: "１", Comment: "test",
			},
		}},
	}})
	if res.Metrics.QuestionRecall == nil || *res.Metrics.QuestionRecall != 0.5 {
		t.Fatalf("questionRecall = %v, want 0.5", res.Metrics.QuestionRecall)
	}
	if res.Metrics.ScoreMae == nil || *res.Metrics.ScoreMae != 0 {
		t.Fatalf("scoreMae = %v, want 0", res.Metrics.ScoreMae)
	}
	if res.Metrics.SelectiveAccuracy == nil || *res.Metrics.SelectiveAccuracy != 1 {
		t.Fatalf("selectiveAccuracy = %v, want 1", res.Metrics.SelectiveAccuracy)
	}
	if res.Metrics.MustReviewRecall == nil || *res.Metrics.MustReviewRecall != 0 {
		t.Fatalf("mustReviewRecall = %v, want 0", res.Metrics.MustReviewRecall)
	}
	if res.Outcome["fixture/１"] != "ok" || res.Outcome["fixture/2"] != "bad" {
		t.Fatalf("unexpected outcome: %+v", res.Outcome)
	}

	// 2. Recheck edge cases: false catch vs caught error vs already-needs-review + callId dedup.
	edgeTruth := EvalGroundTruth{
		SubmissionID: "s-edge",
		Split:        "dev",
		Questions: []EvalTruthQuestion{
			{No: "1", VerdictTruth: "correct", EarnedTruth: 6, MaxScore: 6, StudentAnswerTruth: "ok", MustReview: true},
			{No: "2", VerdictTruth: "partial", EarnedTruth: 4, MaxScore: 6, StudentAnswerTruth: "x=2", MustReview: false},
			{No: "3", VerdictTruth: "wrong", EarnedTruth: 0, MaxScore: 6, StudentAnswerTruth: "bad", MustReview: true},
		},
	}
	sharedMeta := &AIMeta{
		Model: "gpt-main", CallID: "call-shared", DurationMs: 80, InputTokens: 200, OutputTokens: 80, CostUsd: f64p(0.002),
		ExtraCalls: []AICallUsage{
			{CallID: "call-solve", InputTokens: 100, OutputTokens: 50, CostUsd: f64p(0.001)},
			{CallID: "call-rc", InputTokens: 150, OutputTokens: 60, CostUsd: f64p(0.003)},
		},
	}
	edgeRes := Evaluate([]EvalSample{{
		Truth:      edgeTruth,
		DurationMs: 190,
		Predictions: []EvalPrediction{
			{
				// Q1: primary ok 6/6, recheck falsely disagreed -> mustReview flagged, NOT caught error
				GradedQuestion: GradedQuestion{
					QuestionNo: "1", Page: 1, Verdict: "correct", Score: f64p(6), MaxScore: 6,
					Status: "needs_review", StudentAnswerLatex: "ok", StudentSteps: []string{"step1"},
					AIMeta:  sharedMeta,
					Recheck: &QuestionRecheck{Status: "pending", Agreed: false, Verdict: "wrong", Score: f64p(0), Model: "claude-alt"},
				},
				PrimaryStatus: "ok",
			},
			{
				// Q2: primary ok 6/6 (missed truth 4/6 partial), recheck caught exact truth 4/6 partial!
				GradedQuestion: GradedQuestion{
					QuestionNo: "2", Page: 1, Verdict: "correct", Score: f64p(6), MaxScore: 6,
					Status: "needs_review", StudentAnswerLatex: "x=2", StudentSteps: []string{"2x=4"},
					AIMeta:  sharedMeta,
					Recheck: &QuestionRecheck{Status: "pending", Agreed: false, Verdict: "partial", Score: f64p(4), Model: "claude-alt"},
				},
				PrimaryStatus: "ok",
			},
			{
				// Q3: primary already needs_review -> must NOT double-count recheckFlaggedMustReview
				GradedQuestion: GradedQuestion{
					QuestionNo: "3", Page: 1, Verdict: "wrong", Score: f64p(0), MaxScore: 6,
					Status: "needs_review", StudentAnswerLatex: "bad",
					AIMeta:  sharedMeta,
					Recheck: &QuestionRecheck{Status: "pending", Agreed: false, Verdict: "review", Score: nil, Model: "claude-alt"},
				},
				PrimaryStatus: "needs_review",
			},
		},
	}})
	if edgeRes.Metrics.RecheckTriggered != 3 || edgeRes.Metrics.RecheckDisagreed != 3 {
		t.Fatalf("recheck counts = %d/%d, want 3/3", edgeRes.Metrics.RecheckTriggered, edgeRes.Metrics.RecheckDisagreed)
	}
	if edgeRes.Metrics.RecheckCaughtErrors != 1 {
		t.Fatalf("recheckCaughtErrors = %d, want 1", edgeRes.Metrics.RecheckCaughtErrors)
	}
	if edgeRes.Metrics.RecheckFlaggedMustReview != 1 {
		t.Fatalf("recheckFlaggedMustReview = %d, want 1", edgeRes.Metrics.RecheckFlaggedMustReview)
	}
	if edgeRes.Metrics.TotalInputTokens != 450 || edgeRes.Metrics.TotalOutputTokens != 190 || edgeRes.Metrics.TotalCostUsd != 0.006 {
		t.Fatalf("deduped tokens/cost = %d/%d/$%v, want 450/190/$0.006",
			edgeRes.Metrics.TotalInputTokens, edgeRes.Metrics.TotalOutputTokens, edgeRes.Metrics.TotalCostUsd)
	}

	// 3. CompareScorecards & FormatComparisonMarkdown
	base := EvalResult{
		Metrics: res.Metrics,
		Outcome: map[string]string{"fixture/１": "bad", "fixture/2": "ok"},
	}
	cmp, err := CompareScorecards(res, base)
	if err != nil {
		t.Fatalf("CompareScorecards err: %v", err)
	}
	if len(cmp.Improved) != 1 || cmp.Improved[0] != "fixture/１" {
		t.Fatalf("improved = %v, want [fixture/１]", cmp.Improved)
	}
	if len(cmp.Regressed) != 1 || cmp.Regressed[0] != "fixture/2" {
		t.Fatalf("regressed = %v, want [fixture/2]", cmp.Regressed)
	}
	md := FormatComparisonMarkdown("dev", "0123456789abcdef9999", map[string]any{"recheckMode": "smart"}, res.Metrics, &cmp)
	for _, want := range []string{"# Hongbi Eval 量化计分卡", "questionRecall", "改善（bad → ok）：**1** 题", "回退（ok → bad）：**1** 题"} {
		if !strings.Contains(md, want) {
			t.Fatalf("markdown missing %q:\n%s", want, md)
		}
	}
}

func TestEvalDeterministicParitySuite(t *testing.T) {
	ctx := context.Background()
	cfg := agent.ModelConfig{ProviderID: "p1", API: "openai-completions", Model: "gpt-main"}
	altCfg := agent.ModelConfig{ProviderID: "p2", API: "anthropic-messages", Model: "claude-alt"}

	// Scenario A: Solve-Before-Grade -> single-page grade -> heterogeneous adversarial recheck catches error
	solvedQs, solveMeta, err := SolveBeforeGrade(ctx, SolveBeforeGradeInput{
		Config: cfg,
		Pages:  []agent.PageImage{{Page: 1, Data: "RlVMTA==", MimeType: "image/jpeg"}},
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			raw := map[string]any{
				"questions": []map[string]any{{
					"no": "19", "kind": "written", "maxScore": 6,
					"stemLatex": "解方程 $2x+1=5$", "answerLatex": "$x=2$",
					"analysisLatex": "移项求解并检验",
					"rubric":        []map[string]any{{"id": "r1", "step": "移项", "points": 2}, {"id": "r2", "step": "求解", "points": 4}},
				}},
			}
			v, verr := req.Validate(raw)
			if verr != nil {
				return nil, verr
			}
			meta := agent.AIMeta{Model: "gpt-main", CallID: "s-1", InputTokens: 100, OutputTokens: 50, CostUsd: 0.001}
			if req.OnMeta != nil {
				req.OnMeta(meta)
			}
			return &agent.RunResult{Data: v, Meta: meta}, nil
		},
	})
	if err != nil || len(solvedQs) != 1 || solveMeta == nil {
		t.Fatalf("SolveBeforeGrade failed: len=%d meta=%v err=%v", len(solvedQs), solveMeta, err)
	}

	stds := []StandardItem{{
		No: solvedQs[0].No, Kind: solvedQs[0].Kind, MaxScore: solvedQs[0].MaxScore,
		StemLatex: solvedQs[0].StemLatex, AnswerLatex: solvedQs[0].AnswerLatex,
		AnalysisLatex: solvedQs[0].AnalysisLatex, Rubric: solvedQs[0].Rubric,
	}}
	gradeRes, err := GradeSubmission(ctx, GradingInput{
		Config:    cfg,
		Pages:     []agent.PageImage{{Page: 1, Data: "RlVMTA==", MimeType: "image/jpeg"}},
		Questions: stds,
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			raw := map[string]any{
				"results": []map[string]any{{
					"question_no": "19", "page": 1, "pages": []int{1},
					"verdict": "correct", "score": 6.0, "max_score": 6.0,
					"student_answer_latex": "x=2", "student_steps": []string{"2x=4", "x=2"},
					"step_scores": []map[string]any{
						{"stepId": "r1", "step": "移项", "score": 2, "maxScore": 2},
						{"stepId": "r2", "step": "求解", "score": 4, "maxScore": 4},
					},
					"comment": "主审误给满分",
				}},
			}
			v, verr := req.Validate(raw)
			if verr != nil {
				return nil, verr
			}
			meta := agent.AIMeta{Model: "gpt-main", CallID: "g-1", InputTokens: 200, OutputTokens: 80, CostUsd: 0.002}
			if req.OnMeta != nil {
				req.OnMeta(meta)
			}
			return &agent.RunResult{Data: v, Meta: meta}, nil
		},
	})
	if err != nil || len(gradeRes) != 1 {
		t.Fatalf("GradeSubmission failed: len=%d err=%v", len(gradeRes), err)
	}

	stdByNorm := map[string]*StandardItem{NormalizeQuestionNo("19"): &stds[0]}
	cands := SelectRecheckCandidates(gradeRes, stdByNorm, 12)
	if len(cands) != 1 {
		t.Fatalf("SelectRecheckCandidates len = %d, want 1", len(cands))
	}
	primaryStatus := gradeRes[0].Status
	var rcMeta *AIMeta
	rcOut, err := RecheckSingleQuestion(ctx, RecheckQuestionInput{
		Config:           altCfg,
		ModelName:        "claude-alt",
		QuestionNo:       "19",
		ExpectedMaxScore: 6,
		Standard:         &stds[0],
		Primary: RecheckPrimarySummary{
			Verdict: gradeRes[0].Verdict, Score: gradeRes[0].Score, MaxScore: gradeRes[0].MaxScore,
			StudentAnswerLatex: gradeRes[0].StudentAnswerLatex, StudentSteps: gradeRes[0].StudentSteps,
			StepScores: gradeRes[0].StepScores, Comment: gradeRes[0].Comment,
		},
		Pages:  []agent.PageImage{{Page: 1, Data: "RlVMTA==", MimeType: "image/jpeg"}},
		OnMeta: func(m *AIMeta) { rcMeta = m },
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			raw := map[string]any{
				"agreed": false, "verdict": "partial", "score": 4.0, "max_score": 6.0,
				"error_tag": "case_miss", "issues": []string{"漏检验"}, "comment": "应扣2分",
			}
			v, verr := req.Validate(raw)
			if verr != nil {
				return nil, verr
			}
			meta := agent.AIMeta{Model: "claude-alt", CallID: "rc-1", InputTokens: 150, OutputTokens: 60, CostUsd: 0.003}
			if req.OnMeta != nil {
				req.OnMeta(meta)
			}
			return &agent.RunResult{Data: v, Meta: meta}, nil
		},
	})
	if err != nil || rcOut == nil || rcOut.Agreed {
		t.Fatalf("RecheckSingleQuestion failed: %+v err=%v", rcOut, err)
	}
	gradeRes[0].Recheck = rcOut
	gradeRes[0].Status = "needs_review"
	gradeRes[0].AIMeta = MergeAIMetaCalls(gradeRes[0].AIMeta, solveMeta)
	if rcMeta != nil {
		gradeRes[0].AIMeta = MergeAIMetaCalls(gradeRes[0].AIMeta, rcMeta)
	}

	// Scenario B: Cross-window duplicate conflict + composite parent folding
	w1 := GradedQuestion{QuestionNo: "20", Page: 1, Pages: []int{1}, Verdict: "partial", Score: f64p(4), MaxScore: 10, Status: "ok", StudentAnswerLatex: "step A"}
	w2 := GradedQuestion{QuestionNo: "20", Page: 2, Pages: []int{2}, Verdict: "correct", Score: f64p(10), MaxScore: 10, Status: "ok", StudentAnswerLatex: "step A + B"}
	merged := MergeDuplicateQuestion(w1, w2)
	if merged.Status != "needs_review" || len(merged.Pages) != 2 {
		t.Fatalf("cross-window conflict merge expected needs_review & 2 pages, got status=%s pages=%v", merged.Status, merged.Pages)
	}

	parentStd := StandardItem{
		No: "21", Kind: "written", MaxScore: 10,
		Parts: []StandardPartItem{{PartNo: "(1)", MaxScore: 4}, {PartNo: "(2)", MaxScore: 6}},
	}
	folded := FoldFlatRowsIntoCompositeParent(parentStd, []GradedQuestion{
		{QuestionNo: "21(1)", Page: 1, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok", StudentAnswerLatex: "a=1"},
		{QuestionNo: "21(2)", Page: 1, Verdict: "partial", Score: f64p(4), MaxScore: 6, Status: "ok", StudentAnswerLatex: "b=2"},
	})
	if folded.QuestionNo != "21" || folded.Score == nil || *folded.Score != 8 || len(folded.PartResults) != 2 {
		t.Fatalf("composite folding failed: %+v", folded)
	}

	evalOut := Evaluate([]EvalSample{{
		Truth: EvalGroundTruth{
			SubmissionID: "parity-1", Split: "dev",
			Questions: []EvalTruthQuestion{
				{No: "19", VerdictTruth: "partial", EarnedTruth: 4, MaxScore: 6, StudentAnswerTruth: "x=2", MustReview: false},
				{No: "20", VerdictTruth: "partial", EarnedTruth: 4, MaxScore: 10, StudentAnswerTruth: merged.StudentAnswerLatex, MustReview: true},
				{No: "21", VerdictTruth: "partial", EarnedTruth: 8, MaxScore: 10, StudentAnswerTruth: folded.StudentAnswerLatex, MustReview: false},
			},
		},
		Predictions: []EvalPrediction{
			{GradedQuestion: gradeRes[0], PrimaryStatus: primaryStatus},
			{GradedQuestion: merged, PrimaryStatus: merged.Status},
			{GradedQuestion: folded, PrimaryStatus: "ok"},
		},
		DurationMs: 200,
	}})
	if evalOut.Metrics.RecheckCaughtErrors != 1 || evalOut.Metrics.TotalInputTokens != 450 || evalOut.Metrics.TotalCostUsd != 0.006 {
		t.Fatalf("parity eval metrics mismatch: %+v", evalOut.Metrics)
	}
	if evalOut.Metrics.QuestionRecall == nil || *evalOut.Metrics.QuestionRecall != 1.0 {
		t.Fatalf("questionRecall = %v, want 1.0", evalOut.Metrics.QuestionRecall)
	}
	if evalOut.Metrics.MustReviewRecall == nil || *evalOut.Metrics.MustReviewRecall != 1.0 {
		t.Fatalf("mustReviewRecall for cross-window conflict Q20 = %v, want 1.0", evalOut.Metrics.MustReviewRecall)
	}
	if evalOut.Outcome["parity-1/20"] != "ok" || evalOut.Outcome["parity-1/21"] != "ok" {
		t.Fatalf("expected Q20 (cross-window) and Q21 (folded) ok, got %+v", evalOut.Outcome)
	}
}
