package papers

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

// @regression HB-REG-REAL-E2E-20261229
func TestMergeFlatQuestionsPreservesPartsAndFigures(t *testing.T) {
	image := "questions/q/figures/a.png"
	svg := `<svg viewBox="0 0 10 10"><circle cx="4" cy="4" r="3"/></svg>`
	rows := []sqlcgen.ListPaperQuestionsByPaperIDRow{
		{ID: "a", No: "7", Kind: "choice", MaxScore: 3, StemLatex: "选出正确的图",
			OptionsJson: []byte(`["A. 甲","B. 乙"]`), AnswerLatex: "B", AnalysisLatex: "排除甲",
			FigureImageKey: &image, FigureKind: "illustration"},
		{ID: "b", No: "8", Kind: "written", MaxScore: 5, StemLatex: "求圆面积",
			FigureKind: "geometry", FigureSvg: &svg, AnswerLatex: "9π", AnalysisLatex: "半径为3"},
	}
	got, err := buildMergedContent(rows, mergePaperQuestionsRequest{}, false)
	if err != nil || len(got.mergedParts) != 2 || got.resolvedMaxScore != 8 {
		t.Fatalf("merge: %+v, %v", got, err)
	}
	a, b := got.mergedParts[0], got.mergedParts[1]
	if a.ID == b.ID || a.PartNo != "(1)" || b.PartNo != "(2)" || len(a.StructuredOptions) != 2 ||
		a.FigureImageKey != &image || b.FigureSvg == nil || b.FigureKind != "geometry" ||
		got.figImg != nil || got.cleanSvg != nil || len(got.normStruct) > 0 {
		t.Fatalf("unexpected part ownership: %+v", got)
	}
	for i, part := range got.mergedParts {
		q := rows[i]
		if part.StemLatex != q.StemLatex || part.MaxScore != q.MaxScore || part.Kind != q.Kind ||
			part.AnswerLatex != q.AnswerLatex || part.AnalysisLatex != q.AnalysisLatex {
			t.Fatalf("part %d: %+v", i, part)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestMergeFlatRubricAndOptionsOnlyOnPart(t *testing.T) {
	rows := []sqlcgen.ListPaperQuestionsByPaperIDRow{
		{ID: "a", No: "1", Kind: "choice", StemLatex: "选择图形（选项见图）", FigureImageKey: strPtr("fig.png"),
			OptionsJson: []byte(`["A. 圆", "B. 方"]`),
			Rubric:      []byte(`[{"id":"r","step":"甲","points":1},{"id":"r","step":"乙","points":1}]`)},
		{ID: "b", No: "2", Kind: "written", StemLatex: "计算", Rubric: []byte(`[{"id":"s","step":"丙","points":2}]`)},
	}
	got, err := buildMergedContent(rows, mergePaperQuestionsRequest{}, false)
	if err != nil || len(got.combinedRubric) != 0 || len(got.mergedParts) != 2 {
		t.Fatalf("parent rubric: %+v, %v", got, err)
	}
	part := got.mergedParts[0]
	if part.StemLatex != "选择图形" || len(part.StructuredOptions) != 2 || len(part.OptionsJson) != 0 ||
		len(part.Rubric) != 2 || part.Rubric[0].ID == part.Rubric[1].ID || len(got.mergedParts[1].Rubric) != 1 {
		t.Fatalf("part rubric or options: %+v", got.mergedParts)
	}
}
