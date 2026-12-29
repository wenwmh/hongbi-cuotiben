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
	got := buildBatchGradesCSV(subs, map[string][]sqlcgen.QuestionResult{"first": first, "second": second}, nil)
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(got, "\uFEFF"))).ReadAll()
	if err != nil || len(rows) != 3 ||
		!slices.Equal(rows[0][8:], []string{"第8题(4分)", "第1题", "第2题", "第1(2)题", "第3题"}) ||
		!slices.Equal(rows[1][8:], []string{"2.5", "正确", "半对", "错误", "待核"}) ||
		!slices.Equal(rows[2][8:], []string{"", "", "", "正确", ""}) {
		t.Fatalf("csv %v: %s", err, got)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestCSVUsesPaperOrderAcrossResultVersions(t *testing.T) {
	first, last := "a", "b"
	slots := []sqlcgen.PaperItem{
		{ID: first, No: "M2-1", OrderIndex: 2}, {ID: last, No: "2", OrderIndex: 7},
	}
	subs := []sqlcgen.Submission{{ID: "a", Status: "done"}, {ID: "b", Status: "done"}}
	got := buildBatchGradesCSV(subs, map[string][]sqlcgen.QuestionResult{
		"a": {
			{PaperQuestionID: &last, QuestionNo: "2", Verdict: "wrong", OrderIndex: 0},
			{PaperItemID: &first, QuestionNo: "M2-1", Verdict: "correct", OrderIndex: 1},
		},
		"b": {{QuestionNo: "２", Verdict: "partial"}},
	}, slots)
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(got, "\uFEFF"))).ReadAll()
	if err != nil || !slices.Equal(rows[0][8:], []string{"第M2-1题", "第2题"}) ||
		!slices.Equal(rows[1][8:], []string{"正确", "错误"}) || !slices.Equal(rows[2][8:], []string{"", "半对"}) {
		t.Fatalf("paper slots %v: %s", err, got)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestCSVLegacyOrderMissingAnswerAndReservedLabel(t *testing.T) {
	subs := []sqlcgen.Submission{{ID: "partial", Status: "done"}, {ID: "complete", Status: "done"}}
	got := buildBatchGradesCSV(subs, map[string][]sqlcgen.QuestionResult{
		"partial": {
			{QuestionNo: "１", Verdict: "correct"},
			{QuestionNo: "３", Verdict: "partial", OrderIndex: 1},
		},
		"complete": {
			{QuestionNo: "1", Verdict: "wrong"},
			{QuestionNo: "2", Verdict: "wrong", OrderIndex: 1},
			{QuestionNo: "3", Verdict: "correct", OrderIndex: 2},
			{QuestionNo: "1", Verdict: "partial", OrderIndex: 3},
			{QuestionNo: "1(2)", Verdict: "wrong", OrderIndex: 4},
		},
	}, nil)
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(got, "\uFEFF"))).ReadAll()
	if err != nil || !slices.Equal(rows[0][8:], []string{"第１题", "第2题", "第３题", "第1(3)题", "第1(2)题"}) ||
		!slices.Equal(rows[1][8:], []string{"正确", "", "半对", "", ""}) ||
		!slices.Equal(rows[2][8:], []string{"错误", "错误", "正确", "半对", "错误"}) {
		t.Fatalf("legacy slots %v: %s", err, got)
	}
}
