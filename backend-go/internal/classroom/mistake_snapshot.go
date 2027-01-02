package classroom

import "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"

// The mistake API uses contentLatex and partNo. Project only frozen display
// fields and scoped URLs. Feedback comes from the authorized result query.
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

func isUnverifiedSnapshotSolution(poolStatus string, sol *history.Solution) bool {
	if sol == nil {
		return false
	}
	effStatus := poolStatus
	if effStatus == "" {
		effStatus = sol.PoolStatus
	}
	if isUnverifiedAIQuestion(effStatus, sol.AnswerSource) || hasUnresolvedAnalysisTextWarning(sol.AnalysisLatex) {
		return true
	}
	for _, fb := range sol.Parts {
		if hasUnresolvedAnalysisTextWarning(fb.AnalysisLatex) {
			return true
		}
	}
	return false
}

func (item *StudentMistakeView) useSnapshot(assignmentID string, q *history.StoredQuestion) {
	base := snapshotFigureBase(assignmentID, q.Index)
	body := studentView(q.StoredBody, base, "")
	item.StemSource, item.StemLatex = "assignment_snapshot", body.StemLatex
	item.OptionsJson, item.StructuredOptions = mustJSON(body.OptionsJSON), mustJSON(mistakeOptions(body))
	item.OptionLayout, item.FigureKind = body.OptionLayout, body.FigureKind
	item.FigureSvg, item.FigureImageURL = body.FigureSVG, body.FigureImageURL
	item.HasFigureImage, item.FigureMode = false, "auto"
	unverifiedAI := q.Solution != nil && isUnverifiedSnapshotSolution(q.PoolStatus, q.Solution)
	if s := q.Solution; s != nil && !unverifiedAI {
		item.AnswerLatex, item.AnswerSource, item.Rubric = s.AnswerLatex, s.AnswerSource, s.Rubric
		item.AnalysisLatex = firstNonEmpty(s.AnalysisLatex, item.AnalysisLatex)
	} else {
		item.AnswerLatex, item.AnalysisLatex, item.AnswerSource, item.Rubric = "", "", "none", nil
	}
	parts := make([]map[string]any, 0, len(q.Parts))
	for _, part := range q.Parts {
		p := studentView(part.StoredBody, base, part.ID)
		var feedback history.Feedback
		if q.Solution != nil {
			feedback = q.Solution.Parts[part.ID]
			if unverifiedAI {
				feedback.AnswerLatex = ""
				feedback.AnalysisLatex = ""
				feedback.Rubric = nil
			}
		}
		if feedback.Rubric == nil {
			feedback.Rubric = []history.RubricItem{}
		}
		parts = append(parts, map[string]any{
			"id": part.ID, "partNo": p.No, "stemLatex": p.StemLatex, "kind": part.Kind(), "maxScore": feedback.MaxScore,
			"optionsJson": p.OptionsJSON, "structuredOptions": mistakeOptions(p), "optionLayout": p.OptionLayout,
			"figureKind": p.FigureKind, "figureSvg": p.FigureSVG, "figureImageUrl": p.FigureImageURL,
			"answerLatex": feedback.AnswerLatex, "analysisLatex": feedback.AnalysisLatex, "rubric": feedback.Rubric,
		})
	}
	item.Parts = mustJSON(parts)
}
