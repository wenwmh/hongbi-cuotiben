package extract

import (
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

func TestSortedSourcePageIdentity(t *testing.T) {
	upload := []agent.PageImage{{Page: 1, Data: "B"}, {Page: 2, Data: "A"}}
	pages := []agent.PageImage{upload[1], upload[0]}
	sources := numberLogicalPages(pages)
	first, second := 1, 2
	row := ExtractedQuestionRow{FigurePage: &first, StemPage: &first, RawReportedFigurePage: &first, AnswerEvidencePages: []int{1, 2}, PartFigures: []ExtractedPartFigureMeta{{FigurePage: &second}}, OptionFigures: []ExtractedOptionFigureMeta{{FigurePage: &first}}}
	sources.restore(&row)
	if pages[0].Page != 1 || upload[*row.FigurePage-1].Data != "A" || *row.StemPage != 2 || *row.PartFigures[0].FigurePage != 1 || *row.OptionFigures[0].FigurePage != 2 || row.AnswerEvidencePages[0] != 2 || *row.RawReportedFigurePage != 1 {
		t.Fatalf("bad mapping %+v", row)
	}
}

func TestMissingNestedReferenceStaysPending(t *testing.T) {
	raw := "<svg><image href='original.jpg'/></svg>"
	q := ExtractedQuestionRow{
		FigureKind:        "none",
		StructuredOptions: []figures.StructuredOption{{Key: "D", FigureSvg: &raw}},
		OptionFigures:     []ExtractedOptionFigureMeta{{OptionKey: "D", FigureKind: "geometry"}},
	}
	prepareVectorPanels(&q)
	q.protectNestedPanels()
	if !q.missingFigure() || q.StructuredOptions[0].FigureSvg != nil || q.FigureKind != "geometry" {
		t.Fatalf("missing option accepted: %+v", q)
	}
	in := ExtractPaperInput{}
	if _, err := in.referenceLoader(nil, nil)(t.Context()); err == nil {
		t.Fatal("redraw without source evidence")
	}
}
