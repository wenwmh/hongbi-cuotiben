package grading

import (
	"context"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

// @regression HB-REG-REAL-E2E-20261229
func TestMasteryCustomRequiresVerdictOrCompleteParts(t *testing.T) {
	zero := 0.0
	parts := []grader.GradedPartResult{
		{PartNo: "1", Score: &zero, Verdict: "correct"},
		{PartNo: "2", Score: &zero, Verdict: "wrong"},
	}
	live := sqlcgen.QuestionResult{Verdict: "review", PartResults: mustJSON(parts)}
	apply := func(req resolveRecheckReq) (sqlcgen.QuestionResult, error) {
		row, _, err := req.applyReview(context.Background(), nil, sqlcgen.Batch{}, live, nil,
			QuestionRecheck{}, recheckAuditState{}, "custom", time.Now(), false, nil)
		return row, err
	}
	incomplete := parts[:1]
	pending := []grader.GradedPartResult{parts[0], {PartNo: "2", Verdict: "review"}}
	for _, input := range []*[]grader.GradedPartResult{nil, {}, &incomplete, &pending} {
		_, err := apply(resolveRecheckReq{Score: &zero, PartResults: input})
		if se, ok := IsStatusError(err); !ok || se.Status != 400 || se.Message != "请先选择本题的掌握情况" {
			t.Fatalf("invalid parts: %v", err)
		}
	}
	row, err := apply(resolveRecheckReq{Score: &zero, PartResults: &parts})
	if err != nil || row.Verdict != "partial" || row.Status != "ok" {
		t.Fatalf("verdict %q, status %q: %v", row.Verdict, row.Status, err)
	}
	live.PartResults = nil
	row, err = apply(resolveRecheckReq{Score: &zero, Verdict: strPtr("wrong")})
	if err != nil || row.Verdict != "wrong" {
		t.Fatalf("explicit verdict %q: %v", row.Verdict, err)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestAssessmentDefaultsAtSchoolMidnight(t *testing.T) {
	created := time.Date(2026, 12, 31, 16, 0, 0, 0, time.UTC)
	m := assessmentMeta{}.withDefaults(created)
	if *m.AssessmentDate != "2027-01-01" || *m.AssessmentSource != "homework" {
		t.Fatal(m)
	}
	override := assessmentMeta{AssessmentDate: strPtr("2026-11-11"), AssessmentSource: strPtr("exam")}
	if override.withDefaults(created) != override {
		t.Fatal("explicit metadata overwritten")
	}
}
