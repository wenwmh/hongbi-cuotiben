package grader

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func TestReview1_P1_1_And_P1_2_BatchSummaryPrivacyHardening(t *testing.T) {
	// P1-1: Single-pass RestoreSummary with no prefix collision (学生1 vs 学生18/学生15),
	// no cascading cross-student swap (label="学生2"), and full field coverage.
	an := &batchStudentAnonymizer{
		realLabelByAlias: map[string]string{
			"学生1": "学生2",
			"学生2": "王小明",
		},
	}
	sum := BatchAISummary{
		Overview: "学生1 与 学生2 差距较大；全班有 3 名学生18分以下，部分学生15题失分。",
		WeakQuestions: []batchSummaryWeakQ{{
			QuestionNo: "18",
			Issue:      "学生1 漏讨论边界，学生2 符号错误",
			Advice:     "请重点复盘学生1 的解法",
		}},
		AttentionStudents: []batchSummaryAttentionStu{
			{Label: "学生1", Reason: "学生1 需巩固基础"},
			{Label: "学生2", Reason: "学生2 粗心失分"},
		},
		TeachingAdvice: []string{"课后辅导学生2 与 学生1"},
	}
	an.RestoreSummary(&sum)
	if !strings.Contains(sum.Overview, "学生18分以下") || !strings.Contains(sum.Overview, "部分学生15题失分") {
		t.Fatalf("P1-1 prefix collision corrupted natural text: %q", sum.Overview)
	}
	if !strings.HasPrefix(sum.Overview, "学生2 与 王小明") {
		t.Fatalf("P1-1 cascading swap occurred: %q", sum.Overview)
	}
	if sum.AttentionStudents[0].Label != "学生2" || sum.AttentionStudents[0].Reason != "学生2 需巩固基础" {
		t.Fatalf("P1-1 attentionStudents[0] corrupted: %+v", sum.AttentionStudents[0])
	}
	if sum.WeakQuestions[0].Issue != "学生2 漏讨论边界，王小明 符号错误" || sum.TeachingAdvice[0] != "课后辅导王小明 与 学生2" {
		t.Fatalf("P1-1 weakQuestions/teachingAdvice not restored: %+v / %+v", sum.WeakQuestions[0], sum.TeachingAdvice)
	}

	// P1-2: Filename separators (_ - .), 18-digit ID starting with 13x/14x before phone,
	// non-done roster inclusion, and boundary protection preserving scores/LaTeX/stopwords.
	doneSubs := []sqlcgen.ListSubmissionsByBatchAndStatusRow{
		{ID: "s1", Label: "01_张秘密_期中.pdf"},
		{ID: "s2", Label: "高一(1)班 李十 10号"},
	}
	extraRoster := []summaryRosterEntry{
		{Label: "wang_xm.01-数学.jpg"},
	}
	red := newBatchStudentAnonymizer(context.Background(), nil, doneSubs, extraRoster...)
	raw := `张秘密(wang_xm.01) 考了10分，$\lim_{x\to\infty}\sin(x)=\pi$，高一数学期中，身份证 130102200905121234 与 stu_14010220090512123X，手机 13812345678`
	got := red.RedactText(raw)
	for _, leaked := range []string{"张秘密", "wang_xm.01", "130102200905121234", "5121234", "14010220090512123X", "13812345678"} {
		if strings.Contains(got, leaked) {
			t.Fatalf("P1-2 leaked PII %q in %q", leaked, got)
		}
	}
	for _, keep := range []string{"10分", `\lim_{x\to\infty}\sin(x)=\pi`, "高一", "数学", "期中"} {
		if !strings.Contains(got, keep) {
			t.Fatalf("P1-2 corrupted math/stopword %q in %q", keep, got)
		}
	}
}

func TestReview2_P0_4_P1_5_P1_6_P1_8_P2_9_P2_11_GraderRemediation(t *testing.T) {
	// P0-4: QuestionRecheck JSONB MUST strictly omit partResults (strictObject compatibility)
	rcJSON, err := json.Marshal(QuestionRecheck{
		Status: "pending", Model: "critic", Verdict: "partial", Score: f64p(6), MaxScore: 10,
		StepScores: []StepScoreItem{}, Issues: []string{"test"}, CheckedAt: "2026-12-25T00:00:00.000Z",
		PartResults: []GradedPartResult{{PartID: "p1", PartNo: "(1)", Verdict: "partial", Score: f64p(4), MaxScore: 5}},
	})
	if err != nil || strings.Contains(string(rcJSON), "partResults") {
		t.Fatalf("P0-4: QuestionRecheck JSONB must NOT contain partResults key: %s", string(rcJSON))
	}

	// P0-4: Composite standard recheck MUST require part_results when score != nil
	compStd := &StandardItem{
		No: "18", Kind: "written", MaxScore: 10,
		Parts: []StandardPartItem{{ID: "p1", PartNo: "(1)", MaxScore: 5}, {ID: "p2", PartNo: "(2)", MaxScore: 5}},
	}
	_, err = RecheckSingleQuestion(context.Background(), RecheckQuestionInput{
		Config:    agent.ModelConfig{ProviderID: "p2", API: "openai-completions", Model: "critic"},
		ModelName: "critic", QuestionNo: "18", ExpectedMaxScore: 10, Standard: compStd,
		Pages:   []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Primary: RecheckPrimarySummary{QuestionNo: "18", Verdict: "partial", Score: f64p(8), MaxScore: 10},
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			raw := map[string]any{"agreed": false, "verdict": "partial", "score": 6.0, "max_score": 10.0, "issues": []string{"扣2分"}}
			v, verr := req.Validate(raw)
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err == nil || SanitizeRecheckErrorReason(err) != "validation_error" {
		t.Fatalf("P0-4/P1-6: expected validation_error when composite recheck omits part_results, got err=%v reason=%q", err, SanitizeRecheckErrorReason(err))
	}

	// P1-6: Empty step_scores=[] claiming agreed=true on rubric question MUST be disagreed/rubric_step_mismatch
	rubricStd := &StandardItem{
		No: "10", Kind: "written", MaxScore: 4,
		Rubric: []RubricItem{{ID: "s1", Step: "列式", Points: 2}, {ID: "s2", Step: "求解", Points: 2}},
	}
	rcEmpty, err := RecheckSingleQuestion(context.Background(), RecheckQuestionInput{
		Config:    agent.ModelConfig{ProviderID: "p2", API: "openai-completions", Model: "critic"},
		ModelName: "critic", QuestionNo: "10", ExpectedMaxScore: 4, Standard: rubricStd,
		Pages: []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Primary: RecheckPrimarySummary{
			QuestionNo: "10", Verdict: "partial", Score: f64p(2), MaxScore: 4,
			StepScores: []StepScoreItem{{StepID: "s1", Step: "列式", Score: 2, MaxScore: 2}, {StepID: "s2", Step: "求解", Score: 0, MaxScore: 2}},
		},
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			raw := map[string]any{"agreed": true, "verdict": "partial", "score": 2.0, "max_score": 4.0, "step_scores": []any{}, "issues": []string{}}
			v, verr := req.Validate(raw)
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil || rcEmpty.Agreed || rcEmpty.AuditReason != "rubric_step_mismatch" {
		t.Fatalf("P1-6: empty step_scores claiming agreed=true must trigger rubric_step_mismatch, got %+v err=%v", rcEmpty, err)
	}

	// P1-5: Same-window duplicate Q1 is audited as duplicate_question_no, and ghost sub-part zeros parent score!
	dupMerged, err := GradeWindows(context.Background(), GradingInput{
		Config:    agent.ModelConfig{Model: "m"},
		Pages:     []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Questions: []StandardItem{{No: "1", Kind: "written", MaxScore: 5}},
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			raw := map[string]any{"results": []map[string]any{
				{"question_no": "1", "page": 1, "verdict": "correct", "score": 5.0, "max_score": 5.0},
				{"question_no": "1", "page": 1, "verdict": "correct", "score": 5.0, "max_score": 5.0},
			}}
			v, verr := req.Validate(raw)
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	dupRows, dupAnoms := ReconcileGradesWithAudit(dupMerged, []StandardItem{{No: "1", Kind: "written", MaxScore: 5}}, true)
	if len(dupRows) != 1 || dupRows[0].Status != "needs_review" || len(dupAnoms) != 1 || dupAnoms[0].Kind != "duplicate_question_no" {
		t.Fatalf("P1-5: same-window duplicate Q1 must be audited & needs_review, rows=%+v anoms=%+v", dupRows, dupAnoms)
	}
	ghostChecked := CheckStandard(GradedQuestion{
		QuestionNo: "18", Page: 1, Verdict: "correct", Score: f64p(10), MaxScore: 10, Status: "ok",
		PartResults: []GradedPartResult{
			{PartID: "p1", PartNo: "(1)", Verdict: "correct", Score: f64p(4), MaxScore: 5},
			{PartID: "p2", PartNo: "(2)", Verdict: "partial", Score: f64p(3), MaxScore: 5},
			{PartNo: "(3)", Verdict: "correct", Score: f64p(3), MaxScore: 3},
		},
	}, compStd)
	if ghostChecked.Score != nil || ghostChecked.Verdict != "review" || ghostChecked.Status != "needs_review" {
		t.Fatalf("P1-5: ghost sub-part must zero parent score to nil/review, got %+v", ghostChecked)
	}

	// P2-9: 3-decimal boundary scores 5.004/5 and 0.004/5 wrong MUST be rejected!
	if v := ValidateScoreVerdictInvariant("correct", f64p(5.004), 5); v == nil {
		t.Fatal("P2-9: 5.004/5 correct must be rejected")
	}
	if v := ValidateScoreVerdictInvariant("wrong", f64p(0.004), 5); v == nil {
		t.Fatal("P2-9: 0.004/5 wrong must be rejected")
	}

	// P1-8 & P2-11: Custom < 1.0 threshold passes when metrics meet threshold, and 0.001 delta prints +0.001 (not +0)
	samples := make([]EvalSample, 10)
	for i := 0; i < 10; i++ {
		predMax := 5.0
		if i == 0 {
			predMax = 5.001
		}
		samples[i] = EvalSample{
			Truth: EvalGroundTruth{
				SubmissionID: "s-" + string(rune('a'+i)), Split: "dev",
				Questions: []EvalTruthQuestion{{No: "1", VerdictTruth: "correct", EarnedTruth: 5, MaxScore: 5, StudentAnswerTruth: "5"}},
			},
			Predictions: []EvalPrediction{{GradedQuestion: GradedQuestion{
				QuestionNo: "1", Page: 1, Verdict: "correct", Score: f64p(5), MaxScore: predMax, Status: "ok", StudentAnswerLatex: "5",
			}}},
		}
	}
	evalRes := Evaluate(samples)
	relaxed := EvaluateStrictGate(evalRes, EvalStrictGateThresholds{
		MinQuestionRecall: 0.9, MinSelectiveAccuracy: 0.9, MinExactScoreAccuracy: 0.9,
		MinMaxScoreExact: 0.9, MinTotalMaxScoreAccuracy: 0.9, MaxExtra: 0, MaxDuplicate: 0,
	})
	if !relaxed.Passed || len(relaxed.Diagnostics) == 0 {
		t.Fatalf("P1-8: custom 0.9 threshold should pass with diagnostics, got %+v", relaxed)
	}
	strict := EvaluateStrictGate(evalRes)
	if strict.Passed {
		t.Fatalf("P1-8: default strict 1.0 gate must fail, got %+v", strict)
	}
	md := FormatMaxScoreDeviationSection(evalRes)
	if !strings.Contains(md, "+0.001") {
		t.Fatalf("P2-11: 0.001 delta must print +0.001 (not +0): %s", md)
	}
}
