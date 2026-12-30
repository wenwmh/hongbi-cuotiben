package grader

import (
	"context"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// @regression HB-REG-REAL-E2E-20261229
func TestBlindRecheckProjection(t *testing.T) {
	primary := RecheckPrimarySummary{Verdict: "partial", Score: floatPtr(2), MaxScore: 5, Status: "needs_review",
		StudentAnswerLatex: "x=-37", Comment: "only-primary-comment", StudentSteps: []string{"only-primary-step"}}
	input := RecheckQuestionInput{QuestionNo: "8", ExpectedMaxScore: 5, Primary: primary,
		Ask: func(ctx context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			for _, secret := range []string{"primaryGrade", "x=-37", "only-primary", "agreed"} {
				if strings.Contains(req.SystemPrompt, secret) {
					t.Fatalf("primary leaked %q", secret)
				}
			}
			return masteryResponse(map[string]any{"reading": "x = -37", "verdict": "partial", "score": 2, "max_score": 5,
				"intentSummary": "代入求解", "issues": []string{}, "comment": "仅列式正确"})(ctx, req)
		}}
	rc, err := RecheckSingleQuestion(t.Context(), input)
	if err != nil || !rc.Agreed || rc.Evidence.IntentSummary != "代入求解" {
		t.Fatalf("blind result %+v %v", rc, err)
	}
	row := GradedQuestion{Pages: []int{1}, Status: "needs_review", Verdict: "partial", Score: primary.Score, MaxScore: 5, StudentAnswerLatex: primary.StudentAnswerLatex}
	audit := RecheckAuditRecord{Status: RecheckAuditAgreed}
	applyRecheck(&row, rc, &audit, nil)
	if row.Status != "ok" {
		t.Fatal("confirmed uncertainty blocked")
	}
	row.HasIncompletePages = true
	applyRecheck(&row, rc, &audit, nil)
	if row.Status != "needs_review" {
		t.Fatal("missing page auto-cleared")
	}
	for _, change := range []func(*QuestionRecheck){
		func(r *QuestionRecheck) { r.Evidence.Reading = "" },
		func(r *QuestionRecheck) { r.Evidence.Reading = "x=37" },
		func(r *QuestionRecheck) { r.Evidence.QuestionToTeacher = "是否有负号？" },
		func(r *QuestionRecheck) { r.Issues = []string{"负号不清"} },
		func(r *QuestionRecheck) { r.StepScores = []StepScoreItem{{Step: "列式", Score: 2, MaxScore: 2}} },
		func(r *QuestionRecheck) { r.Score = floatPtr(1) },
	} {
		copy := *rc
		change(&copy)
		ComparePrimaryAndBlindRecheck(primary, &copy, nil)
		if copy.Agreed || copy.Status != "pending" {
			t.Fatalf("unsafe agreement %+v", copy)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestCandidateProjectionLadder(t *testing.T) {
	first := ReadingOption{Reading: "x=1", Outcome: "wrong", EarnedScore: floatPtr(0)}
	second := ReadingOption{Reading: "x=-1", Outcome: "wrong", EarnedScore: floatPtr(0)}
	if got := BuildReviewCandidates(5, first, second, ReviewEvidence{}); len(got) != 2 || got[1].Reading != "x=-1" {
		t.Fatal(got)
	}
	if prompt := DisputeQuestion(first, second, "", ""); !strings.Contains(prompt, "x=-1") || !strings.Contains(prompt, "x=1") {
		t.Fatal(prompt)
	}
	for _, sides := range [][2]ReadingOption{{first, {}}, {{}, second}, {{}, {}}} {
		if got := BuildReviewCandidates(5, sides[0], sides[1], ReviewEvidence{}); len(got) < 2 || len(got) > 4 {
			t.Fatal(got)
		}
	}
	rubric := []RubricItem{{ID: "a", Step: "列式", Points: 2}, {ID: "b", Step: "代入", Points: 3}}
	for _, e := range []ReviewEvidence{
		{Rubric: rubric},
		{Parts: []StandardPartItem{{PartNo: "一", MaxScore: 2, Rubric: rubric[:1]}, {PartNo: "二", MaxScore: 3}}},
	} {
		options := BuildReviewCandidates(5, ReadingOption{}, ReadingOption{}, e)
		if len(options) < 2 || options[0].Outcome != "partial" || *options[0].EarnedScore != 2 {
			t.Fatalf("bad ladder %+v", options)
		}
		for _, option := range options {
			if err := option.Validate(5, e.Rubric, e.Parts); err != nil {
				t.Fatal(err)
			}
		}
		broken := options[0].ReadingOption
		broken.EarnedScore = floatPtr(1)
		if broken.Validate(5, e.Rubric, e.Parts) == nil {
			t.Fatal("non-conserving candidate")
		}
	}
	a := ReadingOption{Reading: "x=1", Outcome: "partial", EarnedScore: floatPtr(2), StepScores: []StepScoreItem{
		{StepID: "a", Step: "列式", Score: 2, MaxScore: 2}, {StepID: "b", Step: "代入", MaxScore: 3}}}
	b := a
	b.StepScores = append([]StepScoreItem(nil), a.StepScores...)
	b.StepScores[0].Score, b.StepScores[1].Score = 0, 2
	if len(BuildReviewCandidates(5, a, b, ReviewEvidence{Rubric: rubric})) != 2 || !strings.Contains(DisputeQuestion(a, b, "", ""), "列式") {
		t.Fatal("lost step difference")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestRecheckTierOnlyExactObjective(t *testing.T) {
	if MaxRecheckPerSubmission != 30 {
		t.Fatal(MaxRecheckPerSubmission)
	}
	blank := GradedQuestion{QuestionNo: "1", Status: "ok", Pages: []int{1}, Score: floatPtr(0), MaxScore: 4, Verdict: "blank"}
	if len(tierRechecks([]GradedQuestion{blank}, map[string]*StandardItem{"1": {Kind: "choice", MaxScore: 4, AnswerLatex: "A"}}, 30, map[string]RecheckAuditRecord{})) != 1 {
		t.Fatal("blank requires original image")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestBlindRecheckBlankReadings(t *testing.T) {
	for _, tc := range []struct {
		first, second, verdict string
		agree                  bool
	}{
		{"", "", "blank", true},
		{"未作答", "", "blank", true},
		{"未答", "空白", "blank", true},
		{"未答", "x=-1", "blank", false},
		{"x=1", "", "blank", false},
		{"", "", "wrong", false},
	} {
		row := GradedQuestion{Verdict: tc.verdict, StudentAnswerLatex: tc.first, Score: floatPtr(0),
			MaxScore: 5, Pages: []int{1}, Status: "needs_review"}
		rc := &QuestionRecheck{Verdict: tc.verdict, Score: floatPtr(0), MaxScore: 5, Evidence: ReviewEvidence{Reading: tc.second}}
		ComparePrimaryAndBlindRecheck(primarySummary(row), rc, nil)
		audit := RecheckAuditRecord{Status: RecheckAuditAgreed}
		applyRecheck(&row, rc, &audit, nil)
		if rc.Agreed != tc.agree || (row.Status == "ok") != tc.agree || !tc.agree && rc.AuditReason != "reading_mismatch" {
			t.Fatalf("%+v: status=%s, rc=%+v", tc, row.Status, rc)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestBlindRecheckRetainsPositionAndWindowWarnings(t *testing.T) {
	retry, err := restorePrimary(sqlcgen.QuestionResult{QuestionNo: "1", Page: 1, Pages: []byte("[]"),
		AiMeta:  []byte(`{"callId":"old","positionWarning":"位置重叠","extraCalls":[{"callId":"previous"}]}`),
		Verdict: "review", Comment: "AI 漏判本题"})
	if err != nil || retry.AIMeta == nil || retry.AIMeta.CallID != "old" || len(retry.AIMeta.ExtraCalls) != 1 ||
		retry.PositionWarning != "位置重叠" || len(retry.Pages) != 1 || retry.Pages[0] != 1 {
		t.Fatalf("retry lost primary metadata %+v: %v", retry, err)
	}
	if len(tierRechecks([]GradedQuestion{*retry}, nil, 1, map[string]RecheckAuditRecord{})) != 1 {
		t.Fatal("retry with original metadata treated as unlocated")
	}
	for _, row := range []GradedQuestion{
		{AIMeta: retry.AIMeta}, {PositionWarning: "定位异常"},
		{AnswerRegions: []AnswerRegion{{Warning: "裁片错位"}}}, {Comment: "原卷提示：" + CrossWindowReviewNote},
	} {
		row.Pages, row.Verdict, row.Score, row.MaxScore = []int{1}, "wrong", floatPtr(0), 5
		row.Status, row.StudentAnswerLatex = "needs_review", "x=3"
		rc := &QuestionRecheck{Status: "agreed", Agreed: true, Verdict: "wrong", Score: floatPtr(0), MaxScore: 5, Evidence: ReviewEvidence{Reading: "x=3"}}
		applyRecheck(&row, rc, &RecheckAuditRecord{Status: RecheckAuditAgreed}, nil)
		if !rc.Agreed || row.Status != "needs_review" {
			t.Fatalf("location or window warning cleared: %+v", row)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestCandidateProjectionDedupAndIssues(t *testing.T) {
	a := ReadingOption{Reading: "x=1", Outcome: "partial", EarnedScore: floatPtr(2),
		StepScores: []StepScoreItem{{StepID: "a", Step: "列式", Score: 2, MaxScore: 2}, {StepID: "b", Step: "计算", MaxScore: 3}}}
	b := a
	b.Reading = ""
	b.StepScores = []StepScoreItem{a.StepScores[1], a.StepScores[0]}
	if got := BuildReviewCandidates(5, a, b, ReviewEvidence{}); len(got) != 1 || got[0].Reading != "x=1" {
		t.Fatal(got)
	}
	b.Reading = "x=-1"
	if a.SameGrade(b) {
		t.Fatal("opposite signs lost")
	}
	part := GradedPartResult{PartNo: "(1)", StudentAnswerLatex: "x=1", Verdict: "partial", Score: floatPtr(2), MaxScore: 5}
	a.PartScores = []GradedPartResult{part}
	part.StudentAnswerLatex = ""
	b.Reading, b.PartScores = "", []GradedPartResult{part}
	if !a.SameGrade(b) || !partReadingsDiffer(a.PartScores, b.PartScores) {
		t.Fatal("candidate dedup must tolerate missing part readings while blind comparison stays strict")
	}
	a.PartScores = nil
	rc := &QuestionRecheck{Verdict: a.Outcome, Score: a.EarnedScore, MaxScore: 5, StepScores: a.StepScores,
		Evidence: ReviewEvidence{Reading: a.Reading}, Issues: []string{"末行负号不确定"}}
	ComparePrimaryAndBlindRecheck(RecheckPrimarySummary{Verdict: a.Outcome, Score: a.EarnedScore,
		MaxScore: 5, StepScores: a.StepScores, StudentAnswerLatex: a.Reading}, rc, nil)
	if rc.AuditReason != "recheck_issues_flagged" || len(BuildReviewCandidates(5, a, a, rc.Evidence)) < 2 {
		t.Fatalf("issue lost alternatives: %+v", rc)
	}
}
