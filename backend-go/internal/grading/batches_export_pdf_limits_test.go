package grading

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools/pdfexport"
)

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
