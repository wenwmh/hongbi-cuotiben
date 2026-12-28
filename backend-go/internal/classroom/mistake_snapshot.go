package classroom

import "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"

// The mistake API uses contentLatex and partNo. Project only frozen display
// fields and scoped assignment URLs, never storage keys or solution fields.
type mistakeSnapshotOption struct {
	Key            string  `json:"key"`
	ContentLatex   string  `json:"contentLatex"`
	FigureSVG      *string `json:"figureSvg"`
	FigureImageURL *string `json:"figureImageUrl,omitempty"`
}

func mistakeOptions(body snapshotBody) []mistakeSnapshotOption {
	out := make([]mistakeSnapshotOption, 0, len(body.StructuredOptions))
	for _, opt := range body.StructuredOptions {
		out = append(out, mistakeSnapshotOption{opt.Key, opt.Text, opt.FigureSVG, opt.FigureImageURL})
	}
	return out
}

func (item *StudentMistakeView) useSnapshot(assignmentID string, q *history.StoredQuestion) {
	base := snapshotFigureBase(assignmentID, q.Index)
	body := studentView(q.StoredBody, base, "")
	item.StemSource, item.StemLatex = "assignment_snapshot", body.StemLatex
	item.OptionsJson, item.StructuredOptions = mustJSON(body.OptionsJSON), mustJSON(mistakeOptions(body))
	item.OptionLayout, item.FigureKind = body.OptionLayout, body.FigureKind
	item.FigureSvg, item.FigureImageURL = body.FigureSVG, body.FigureImageURL
	item.HasFigureImage, item.FigureMode = false, "auto"
	item.AnalysisLatex, item.AnswerSource = "", "none"
	parts := make([]map[string]any, 0, len(q.Parts))
	for _, part := range q.Parts {
		p := studentView(part.StoredBody, base, part.ID)
		parts = append(parts, map[string]any{
			"id": part.ID, "partNo": p.No, "stemLatex": p.StemLatex, "kind": part.Kind(), "maxScore": 0,
			"optionsJson": p.OptionsJSON, "structuredOptions": mistakeOptions(p), "optionLayout": p.OptionLayout,
			"figureKind": p.FigureKind, "figureSvg": p.FigureSVG, "figureImageUrl": p.FigureImageURL,
			"answerLatex": "", "analysisLatex": "", "rubric": []any{},
		})
	}
	item.Parts = mustJSON(parts)
}
