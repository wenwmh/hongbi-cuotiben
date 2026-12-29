package grading

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools/pdfexport"
)

// @regression HB-REG-REAL-E2E-20261229
func TestLessonReportClipsByRuneAndSkipsOversizeFigures(t *testing.T) {
	long := strings.Repeat("作答", 9000)
	const figure = `<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="2"/></svg>`
	report := pytools.LessonReport{
		Brand: long, Batch: long, Student: long, QuestionNo: long, Work: long, Answer: long,
		Stem: "□ABCD ℝ/∉⟹😄\n" + long, Diagnosis: long, Practice: long, PracticeAnswer: long,
		Steps: make([]string, 101), Parts: make([]string, 21),
		Figures: []string{strings.Repeat("图", 200000)},
	}
	report.Steps[0], report.Parts[0] = long, long
	for range 9 {
		report.Figures = append(report.Figures, figure)
	}
	prepareLessonReport(&report)
	if len(report.Figures) != 8 || report.Figures[0] != figure || len(report.Steps) != 100 || len(report.Parts) != 20 {
		t.Fatal("unexpected list limits")
	}
	if !strings.HasPrefix(report.Stem, "□ABCD R/不属于=>\n") {
		t.Fatal("lesson math and line breaks were lost")
	}
	for _, item := range []struct {
		text  string
		limit int
	}{
		{report.Brand, 64}, {report.Batch, 200}, {report.Student, 128}, {report.QuestionNo, 100},
		{report.Stem, 16000}, {report.Work, 16000}, {report.Diagnosis, 16000}, {report.Answer, 16000},
		{report.Practice, 16000}, {report.PracticeAnswer, 16000}, {report.Steps[0], 16000}, {report.Parts[0], 16000},
	} {
		if !utf8.ValidString(item.text) || utf8.RuneCountInString(item.text) != item.limit || !strings.HasSuffix(item.text, "…") {
			t.Fatalf("expected a valid excerpt of %d runes", item.limit)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestDetailedPDFMarkSanitizesEveryPartAndBoundsCombinedText(t *testing.T) {
	parts := make([]grader.GradedPartResult, 150)
	for i := range parts {
		parts[i] = grader.GradedPartResult{PartNo: "ℝ😄", Verdict: "wrong", Comment: "□ABCD ∉ℤ⟺😄 检查必要条件"}
	}
	raw, err := json.Marshal(parts)
	if err != nil {
		t.Fatal(err)
	}
	var sheet pdfexport.Sheet
	sheet.Add(pdfexport.Result{Page: 1, Pages: []byte("[1]"), Verdict: "wrong", Parts: raw, Text: "× 1：0/0"}, "detailed", false)
	mark := sheet.Marks(0, 1)[0].Text
	if !strings.Contains(mark, "R 未掌握 □ABCD 不属于Z<=>") || strings.Contains(mark, "😄") ||
		!utf8.ValidString(mark) || utf8.RuneCountInString(mark) != 2400 || !strings.HasSuffix(mark, "…") {
		t.Fatalf("invalid mark: %.100s", mark)
	}
}
