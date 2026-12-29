package exports

import (
	"context"
	"strings"
	"testing"
)

// @regression HB-REG-REAL-E2E-20261229
func TestMasteryPrintableHTML(t *testing.T) {
	var html strings.Builder
	zero := 0.0
	doc := &ExportDocument{Questions: []ExportQuestion{
		{No: "1", StudentRecord: &StudentWrongRecord{Verdict: "partial", Score: &zero}},
		{No: "2", StudentRecord: &StudentWrongRecord{Verdict: "wrong", Score: &zero, MaxScore: 4}},
	}}
	if err := EmitHTML(context.Background(), &html, doc, HTMLRenderOptions{}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(html.String(), "0 / 0") || !strings.Contains(html.String(), "△") || !strings.Contains(html.String(), "0 / 4 分") {
		t.Fatal("expected mastery verdict and only the scored question's points")
	}
}
