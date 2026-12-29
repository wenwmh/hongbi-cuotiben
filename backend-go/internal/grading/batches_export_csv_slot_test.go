package grading

import (
	"encoding/csv"
	"slices"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

// @regression HB-REG-REAL-E2E-20261229
func TestCSVSlotOrderAndUnscoredVerdicts(t *testing.T) {
	a, b := "slot-a", "slot-b"
	points := 2.5
	subs := []sqlcgen.Submission{{ID: "first", Status: "done"}, {ID: "second", Status: "done"}}
	first := []sqlcgen.QuestionResult{
		{QuestionNo: "1", OrderIndex: 3, PaperItemID: &b, Verdict: "wrong", Status: "ok"},
		{QuestionNo: "8", OrderIndex: 0, Verdict: "partial", Score: &points, MaxScore: 4},
		{QuestionNo: "1", OrderIndex: 1, PaperItemID: &a, Verdict: "correct", Status: "ok"},
		{QuestionNo: "2", OrderIndex: 2, Verdict: "partial", Score: &points, Status: "ok"},
		{QuestionNo: "3", OrderIndex: 4, Verdict: "correct", Status: "ok", Recheck: []byte(`{"status":"pending"}`)},
	}
	second := []sqlcgen.QuestionResult{
		{QuestionNo: "1", OrderIndex: 3, PaperQuestionID: &b, Verdict: "correct", Status: "ok"},
	}
	got := buildBatchGradesCSV(subs, map[string][]sqlcgen.QuestionResult{"first": first, "second": second})
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(got, "\uFEFF"))).ReadAll()
	if err != nil || len(rows) != 3 ||
		!slices.Equal(rows[0][8:], []string{"第8题(4分)", "第1题", "第2题", "第1(2)题", "第3题"}) ||
		!slices.Equal(rows[1][8:], []string{"2.5", "正确", "半对", "错误", "待核"}) ||
		!slices.Equal(rows[2][8:], []string{"", "", "", "正确", ""}) {
		t.Fatalf("csv %v: %s", err, got)
	}
}
