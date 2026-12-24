package grader

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func TestIssue98_FormalPaperRejectsHallucinatedAndMixedFlatRows(t *testing.T) {
	// 1-question 5pt formal paper: mock returns Q1 (4/5) + hallucinated Q99 (10/10)
	standards := []StandardItem{
		{No: "1", Kind: "written", MaxScore: 5, StemLatex: "求值"},
	}
	merged := map[string]GradedQuestion{
		"1":  {QuestionNo: "1", Page: 1, Pages: []int{1}, Verdict: "partial", Score: f64p(4), MaxScore: 5, Status: "ok"},
		"99": {QuestionNo: "99", Page: 1, Pages: []int{1}, Verdict: "correct", Score: f64p(10), MaxScore: 10, Status: "ok"},
	}
	rows, anomalies := ReconcileGradesWithAudit(merged, standards, true)
	if len(rows) != 1 || rows[0].QuestionNo != "1" || rows[0].Score == nil || *rows[0].Score != 4 || rows[0].MaxScore != 5 {
		t.Fatalf("expected only Q1 (4/5), got rows=%+v", rows)
	}
	if len(anomalies) != 1 || anomalies[0].Kind != "unknown_question_no" || anomalies[0].QuestionNo != "99" {
		t.Fatalf("expected audited unknown_question_no anomaly for Q99, got %+v", anomalies)
	}

	// Composite parent Q1 + flat Q1(1) + Q1(2) returned simultaneously: flat children rejected, parent needs_review.
	compStds := []StandardItem{{
		No: "1", Kind: "written", MaxScore: 10,
		Parts: []StandardPartItem{{ID: "p1", PartNo: "(1)", MaxScore: 4}, {ID: "p2", PartNo: "(2)", MaxScore: 6}},
	}}
	mixed := map[string]GradedQuestion{
		"1": {
			QuestionNo: "1", Page: 1, Pages: []int{1}, Verdict: "partial", Score: f64p(7), MaxScore: 10, Status: "ok",
			PartResults: []GradedPartResult{
				{PartID: "p1", PartNo: "(1)", Verdict: "correct", Score: f64p(4), MaxScore: 4},
				{PartID: "p2", PartNo: "(2)", Verdict: "partial", Score: f64p(3), MaxScore: 6},
			},
		},
		"1(1)": {QuestionNo: "1(1)", Page: 1, Pages: []int{1}, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok"},
		"1(2)": {QuestionNo: "1(2)", Page: 1, Pages: []int{1}, Verdict: "partial", Score: f64p(3), MaxScore: 6, Status: "ok"},
	}
	compRows, compAnoms := ReconcileGradesWithAudit(mixed, compStds, true)
	if len(compRows) != 1 || compRows[0].QuestionNo != "1" || compRows[0].Status != "needs_review" {
		t.Fatalf("expected single parent Q1 flagged needs_review, got %+v", compRows)
	}
	if len(compAnoms) != 2 || compAnoms[0].Kind != "composite_flat_mixed" {
		t.Fatalf("expected 2 composite_flat_mixed anomalies, got %+v", compAnoms)
	}

	// Free grading (strictFormal=false) preserves all rows.
	freeRows, freeAnoms := ReconcileGradesWithAudit(merged, nil, false)
	if len(freeRows) != 2 || len(freeAnoms) != 0 {
		t.Fatalf("free grading should preserve both rows with 0 anomalies, got %d / %d", len(freeRows), len(freeAnoms))
	}
}

func TestIssue99_RecheckStepIDDisagreementAndErrorSanitization(t *testing.T) {
	rubric := []RubricItem{
		{ID: "s1", Step: "列式", Points: 2},
		{ID: "s2", Step: "求解", Points: 2},
	}
	std := &StandardItem{No: "10", Kind: "written", MaxScore: 4, Rubric: rubric}
	rc, err := RecheckSingleQuestion(context.Background(), RecheckQuestionInput{
		Config:           agent.ModelConfig{ProviderID: "p2", API: "openai-completions", Model: "critic"},
		ModelName:        "critic",
		QuestionNo:       "10",
		ExpectedMaxScore: 4,
		Standard:         std,
		Pages:            []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Primary: RecheckPrimarySummary{
			QuestionNo: "10", Verdict: "partial", Score: f64p(2), MaxScore: 4, Status: "ok",
			StepScores: []StepScoreItem{
				{StepID: "s1", Step: "列式", Score: 2, MaxScore: 2},
				{StepID: "s2", Step: "求解", Score: 0, MaxScore: 2},
			},
		},
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			raw := map[string]any{
				"agreed": true, "verdict": "partial", "score": 2.0, "max_score": 4.0,
				"step_scores": []map[string]any{
					{"stepId": "s1", "step": "列式", "score": 0.0, "maxScore": 2.0},
					{"stepId": "s2", "step": "求解", "score": 2.0, "maxScore": 2.0},
				},
				"issues": []string{}, "comment": "同为2分",
			}
			v, verr := req.Validate(raw)
			if verr != nil {
				return nil, verr
			}
			return &agent.RunResult{Data: v}, nil
		},
	})
	if err != nil {
		t.Fatalf("RecheckSingleQuestion err: %v", err)
	}
	if rc.Agreed || rc.Status != "pending" || rc.AuditReason != "rubric_step_mismatch" {
		t.Fatalf("expected stepId [2,0] vs [0,2] to be disagreed/pending/rubric_step_mismatch, got %+v", rc)
	}
	if len(rc.Issues) == 0 || !strings.Contains(rc.Issues[0], "s1") {
		t.Fatalf("expected stepId diff detail in issues, got %+v", rc.Issues)
	}

	if got := SanitizeRecheckErrorReason(ErrModelNotConfigured); got != "provider_unavailable" {
		t.Fatalf("SanitizeRecheckErrorReason(ErrModelNotConfigured) = %q", got)
	}
	if got := SanitizeRecheckErrorReason(errors.New("HTTP 429 rate limit with sk-secret-123")); got != "rate_limited" {
		t.Fatalf("SanitizeRecheckErrorReason(429) = %q", got)
	}
	if got := SanitizeRecheckErrorReason(errors.New("upstream 502 Bearer secret-token")); got != "upstream_error" {
		t.Fatalf("SanitizeRecheckErrorReason(502) = %q", got)
	}
}

func TestIssue100_ScoringInvariantsEnforcement(t *testing.T) {
	cases := []struct {
		name     string
		verdict  string
		score    *float64
		maxScore float64
		wantCode string
	}{
		{"correct_zero", "correct", f64p(0), 5, "correct_not_full_score"},
		{"correct_under_max", "correct", f64p(4), 5, "correct_not_full_score"},
		{"wrong_full", "wrong", f64p(5), 5, "incorrect_full_score"},
		{"incorrect_full", "incorrect", f64p(5), 5, "incorrect_full_score"},
		{"wrong_positive", "wrong", f64p(2), 5, "wrong_nonzero_score"},
		{"partial_zero", "partial", f64p(0), 5, "partial_boundary_score"},
		{"partial_full", "partial", f64p(5), 5, "partial_boundary_score"},
		{"negative_score", "wrong", f64p(-1), 5, "score_out_of_range"},
		{"over_max", "correct", f64p(6), 5, "score_out_of_range"},
		{"review_with_score", "review", f64p(3), 5, "review_score_mismatch"},
		{"correct_valid", "correct", f64p(5), 5, ""},
		{"partial_valid", "partial", f64p(3), 5, ""},
		{"wrong_valid", "wrong", f64p(0), 5, ""},
		{"review_valid", "review", nil, 5, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			v := ValidateScoreVerdictInvariant(tc.verdict, tc.score, tc.maxScore)
			if tc.wantCode == "" {
				if v != nil {
					t.Fatalf("expected valid, got %+v", v)
				}
				return
			}
			if v == nil || v.Code != tc.wantCode {
				t.Fatalf("got violation %+v, want code %q", v, tc.wantCode)
			}
			enforced := EnforceGradedQuestionInvariants(GradedQuestion{
				QuestionNo: "1", Page: 1, Verdict: tc.verdict, Score: tc.score, MaxScore: tc.maxScore, Status: "ok",
			})
			if enforced.Status != "needs_review" || enforced.Verdict != "review" || enforced.Score != nil {
				t.Fatalf("expected forced needs_review/review/nil, got %+v", enforced)
			}
			if !strings.Contains(enforced.Comment, tc.verdict) {
				t.Fatalf("expected original verdict preserved in comment for audit, got %q", enforced.Comment)
			}
		})
	}
}

func TestIssue101_SolveAnchorAtomicAnswerMerge(t *testing.T) {
	officialWin := solvedCandidate{
		No: "5", Kind: "choice", MaxScore: f64p(4),
		StemLatex: "题目", AnswerLatex: "B", AnalysisLatex: "官方简析",
		AnswerSource: "official", EvidencePages: []int{1},
	}
	longAIWin := solvedCandidate{
		No: "5", Kind: "choice", MaxScore: f64p(4),
		StemLatex: "题目（完整版）", AnswerLatex: "C（非常长的 AI 拟答推导）",
		AnalysisLatex: "非常长的 AI 拟答解析内容，远超官方简析长度",
		AnswerSource:  "ai_generated", EvidencePages: []int{2},
	}
	m1 := mergeSolvedQuestions(officialWin, longAIWin)
	if m1.AnswerSource != "official" || m1.AnswerLatex != "B" || m1.AnalysisLatex != "官方简析" {
		t.Fatalf("longer AI answer must NEVER overwrite official answer/analysis: %+v", m1)
	}
	m2 := mergeSolvedQuestions(longAIWin, officialWin)
	if m2.AnswerSource != "official" || m2.AnswerLatex != "B" || m2.AnalysisLatex != "官方简析" {
		t.Fatalf("incoming official must atomically replace earlier AI candidate: %+v", m2)
	}

	// Same-rank conflict preserves atomic bundle and records conflict flag+note
	ai2 := solvedCandidate{
		No: "5", Kind: "choice", MaxScore: f64p(4),
		AnswerLatex: "D", AnalysisLatex: "另一窗口 AI 解析", AnswerSource: "ai_generated", EvidencePages: []int{3},
	}
	mc := mergeSolvedQuestions(longAIWin, ai2)
	if !mc.AnswerConflict || mc.ConflictNote == "" || mc.AnswerLatex != longAIWin.AnswerLatex || mc.AnalysisLatex != longAIWin.AnalysisLatex {
		t.Fatalf("same-rank conflict must preserve atomic bundle and record conflict note: %+v", mc)
	}
}

func TestIssue102_CompositeParentPartConservation(t *testing.T) {
	std := StandardItem{
		No: "18", Kind: "written", MaxScore: 10,
		Parts: []StandardPartItem{{ID: "p1", PartNo: "(1)", MaxScore: 4}, {ID: "p2", PartNo: "(2)", MaxScore: 6}},
	}
	// Child (2) is in review -> parent MUST NOT aggregate into definite score
	folded := FoldFlatRowsIntoCompositeParent(std, []GradedQuestion{
		{QuestionNo: "18(1)", Page: 1, Verdict: "correct", Score: f64p(4), MaxScore: 4, Status: "ok"},
		{QuestionNo: "18(2)", Page: 1, Verdict: "review", Score: nil, MaxScore: 6, Status: "needs_review"},
	})
	if folded.Score != nil || folded.Verdict != "review" || folded.Status != "needs_review" {
		t.Fatalf("parent must stay nil/review/needs_review when any child is review, got %+v", folded)
	}

	// Parent says 6/10 while parts sum to 5+3=8/10 -> EnforceGradedQuestionInvariants forces review
	broken := EnforceGradedQuestionInvariants(GradedQuestion{
		QuestionNo: "18", Page: 1, Verdict: "partial", Score: f64p(6), MaxScore: 10, Status: "ok",
		PartResults: []GradedPartResult{
			{PartID: "p1", PartNo: "(1)", Verdict: "correct", Score: f64p(5), MaxScore: 5},
			{PartID: "p2", PartNo: "(2)", Verdict: "partial", Score: f64p(3), MaxScore: 5},
		},
	})
	if broken.Score != nil || broken.Verdict != "review" || broken.Status != "needs_review" {
		t.Fatalf("parent 6/10 vs parts 5+3=8/10 must force review, got %+v", broken)
	}
}

func TestIssue104_EvalMaxScoreExactAndTotalMaxStrictGate(t *testing.T) {
	// Case 1: 3/6 partial truth vs 3/8 partial prediction -> exact earned score, WRONG maxScore -> strict gate MUST FAIL!
	res1 := Evaluate([]EvalSample{{
		Truth: EvalGroundTruth{
			SubmissionID: "sub-max-err", Split: "dev",
			Questions: []EvalTruthQuestion{
				{No: "1", VerdictTruth: "partial", EarnedTruth: 3, MaxScore: 6, StudentAnswerTruth: "x=1"},
			},
		},
		Predictions: []EvalPrediction{{
			GradedQuestion: GradedQuestion{
				QuestionNo: "1", Page: 1, Verdict: "partial", Score: f64p(3), MaxScore: 8, Status: "ok", StudentAnswerLatex: "x=1",
			},
		}},
	}})
	if res1.Metrics.MaxScoreExact == nil || *res1.Metrics.MaxScoreExact != 0 {
		t.Fatalf("expected maxScoreExact=0 for 3/8 vs 3/6, got %v", res1.Metrics.MaxScoreExact)
	}
	if res1.Metrics.TotalMaxScoreAccuracy == nil || *res1.Metrics.TotalMaxScoreAccuracy != 0 {
		t.Fatalf("expected totalMaxScoreAccuracy=0, got %v", res1.Metrics.TotalMaxScoreAccuracy)
	}
	if res1.Outcome["sub-max-err/1"] != "bad" {
		t.Fatalf("expected outcome bad when maxScore wrong, got %+v", res1.Outcome)
	}
	gate1 := EvaluateStrictGate(res1)
	if gate1.Passed || len(gate1.Failures) == 0 {
		t.Fatalf("strict gate MUST FAIL on 3/8 vs 3/6, got %+v", gate1)
	}
	devMD := FormatMaxScoreDeviationSection(res1)
	if !strings.Contains(devMD, "sub-max-err/1") || !strings.Contains(devMD, "+2") {
		t.Fatalf("deviation report missing per-question delta: %s", devMD)
	}

	// Case 2: Truth totalMaxScore=100 vs Predicted totalMaxScore=110 (hallucinated extra 10pt question)
	res2 := Evaluate([]EvalSample{{
		Truth: EvalGroundTruth{
			SubmissionID: "sub-total-100", Split: "dev",
			Questions: []EvalTruthQuestion{
				{No: "1", VerdictTruth: "correct", EarnedTruth: 100, MaxScore: 100, StudentAnswerTruth: "ok"},
			},
		},
		Predictions: []EvalPrediction{
			{GradedQuestion: GradedQuestion{QuestionNo: "1", Page: 1, Verdict: "correct", Score: f64p(100), MaxScore: 100, Status: "ok", StudentAnswerLatex: "ok"}},
			{GradedQuestion: GradedQuestion{QuestionNo: "99", Page: 1, Verdict: "correct", Score: f64p(10), MaxScore: 10, Status: "ok"}},
		},
	}})
	if res2.Metrics.TotalMaxScoreAccuracy == nil || *res2.Metrics.TotalMaxScoreAccuracy != 0 {
		t.Fatalf("expected totalMaxScoreAccuracy=0 for 110 vs 100, got %v", res2.Metrics.TotalMaxScoreAccuracy)
	}
	if res2.Metrics.TotalMaxScoreMae == nil || *res2.Metrics.TotalMaxScoreMae != 10 {
		t.Fatalf("expected totalMaxScoreMae=10, got %v", res2.Metrics.TotalMaxScoreMae)
	}
	gate2 := EvaluateStrictGate(res2)
	if gate2.Passed {
		t.Fatalf("strict gate MUST FAIL for totalMaxScore 110 vs 100, got %+v", gate2)
	}

	// Case 3: Exact match passes strict gate
	res3 := Evaluate([]EvalSample{{
		Truth: EvalGroundTruth{
			SubmissionID: "sub-ok", Split: "dev",
			Questions: []EvalTruthQuestion{
				{No: "1", VerdictTruth: "partial", EarnedTruth: 3, MaxScore: 6, StudentAnswerTruth: "x=1"},
			},
		},
		Predictions: []EvalPrediction{{
			GradedQuestion: GradedQuestion{
				QuestionNo: "1", Page: 1, Verdict: "partial", Score: f64p(3), MaxScore: 6, Status: "ok", StudentAnswerLatex: "x=1",
			},
		}},
	}})
	if gate3 := EvaluateStrictGate(res3); !gate3.Passed {
		t.Fatalf("exact match should pass strict gate, got failures=%v", gate3.Failures)
	}
}

func TestIssue108_BatchSummaryAnonymizerRedactsAndRestores(t *testing.T) {
	subs := []sqlcgen.ListSubmissionsByBatchAndStatusRow{
		{ID: "sub-1", Label: "张秘密 (zhangmimi@school.edu.cn)"},
		{ID: "sub-2", Label: "李隐私 13812345678"},
	}
	an := newBatchStudentAnonymizer(context.Background(), nil, subs)
	a1 := an.AliasFor("sub-1")
	a2 := an.AliasFor("sub-2")
	if !strings.HasPrefix(a1, "学生") || !strings.HasPrefix(a2, "学生") || a1 == a2 {
		t.Fatalf("expected distinct 学生N aliases, got %q / %q", a1, a2)
	}
	redacted := an.RedactText("张秘密 (zhangmimi@school.edu.cn) 漏写了负号，联系 teacher@edu.cn 或 13812345678")
	for _, secret := range []string{"张秘密", "zhangmimi@school.edu.cn", "teacher@edu.cn", "13812345678"} {
		if strings.Contains(redacted, secret) {
			t.Fatalf("redacted text leaked %q: %q", secret, redacted)
		}
	}
	sum := BatchAISummary{
		Overview:          a1 + " 基础较弱",
		AttentionStudents: []batchSummaryAttentionStu{{Label: a1, Reason: a1 + " 需巩固配方法"}},
	}
	an.RestoreSummary(&sum)
	if sum.AttentionStudents[0].Label != subs[0].Label || !strings.Contains(sum.Overview, subs[0].Label) {
		t.Fatalf("RestoreSummary failed to map alias back to real label: %+v", sum)
	}
}
