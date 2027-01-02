package exports

import (
	"context"
	"slices"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

func selectHistory(ctx context.Context, student string, req StudentMistakeExportRequest, rows []sqlcgen.ListMistakesByIDsRow) ([]sqlcgen.ListMistakesByIDsRow, []history.Attempt, error) {
	if req.pool == nil {
		return nil, nil, errConflict("无法读取测评范围")
	}
	ids := make([]string, 0, len(rows))
	for _, r := range rows {
		ids = append(ids, r.ID)
	}
	attempts, fallback, err := req.StudentWithFallback(ctx, req.pool, student, ids)
	if err != nil {
		return nil, nil, err
	}
	if !req.RequiresAttempt() {
		// Keep one row per mistake, including personal and legacy rows. If the
		// current result was withdrawn, follow the same ordering as the API.
		var kept []sqlcgen.ListMistakesByIDsRow
		var selected []history.Attempt
		for _, row := range rows {
			list := attempts[row.ID]
			if len(list) == 0 && !fallback[row.ID] {
				continue
			}
			var attempt history.Attempt
			if len(list) > 0 {
				current := slices.IndexFunc(list, func(a history.Attempt) bool { return a.ResultID == ptrStr(row.QuestionResultID) })
				attempt = list[max(current, 0)]
			}
			kept = append(kept, row)
			selected = append(selected, attempt)
		}
		if len(kept) == 0 {
			return nil, nil, errConflict("暂无可导出的已确认错题")
		}
		return kept, selected, nil
	}
	seen := map[string]bool{}
	var out []sqlcgen.ListMistakesByIDsRow
	var selected []history.Attempt
	for _, r := range rows {
		for _, a := range attempts[r.ID] {
			if seen[a.Key()] {
				continue
			}
			seen[a.Key()] = true
			out = append(out, r)
			selected = append(selected, a)
			if len(out) == maxWorksheetIDs {
				return out, selected, nil
			}
		}
	}
	if len(out) == 0 {
		return nil, nil, errConflict("该范围暂无可导出的错题")
	}
	return out, selected, nil
}

func snapshotOptions(body history.StoredBody) []StructuredOption {
	out := make([]StructuredOption, 0, len(body.StructuredOptions))
	for _, opt := range body.StructuredOptions {
		out = append(out, StructuredOption{
			Key: opt.Key, ContentLatex: opt.Text, FigureSVG: opt.FigureSVG, FigureImageKey: snapshotKey(opt.FigureKey),
		})
	}
	return out
}

func snapshotKey(key string) *string {
	if key == "" {
		return nil
	}
	return &key
}

func stripUnverifiedStudentAnswers(eq *ExportQuestion) {
	if eq == nil {
		return
	}
	eq.IncludePartPts = false
	eq.AnswerLatex = ""
	eq.AnalysisLatex = ""
	eq.AnswerSource = "none"
	eq.Rubric = nil
	eq.Parts = sanitizePartsAnswers(eq.Parts, false, false)
}

func findDraftStandardQuestion(raw []byte, questionNo string) *DraftStandardQuestion {
	if !isNonNullJSON(raw) || questionNo == "" {
		return nil
	}
	ds := DecodeJSON[DraftStandard](raw)
	normNo := NormalizeQuestionNo(questionNo)
	for i := range ds.Questions {
		if NormalizeQuestionNo(ds.Questions[i].No) == normNo {
			return &ds.Questions[i]
		}
	}
	return nil
}

func hasUnresolvedSolutionWarning(sol *history.Solution) bool {
	if sol == nil {
		return false
	}
	if hasUnresolvedExportAnalysisTextWarning(sol.AnalysisLatex) {
		return true
	}
	for _, fb := range sol.Parts {
		if hasUnresolvedExportAnalysisTextWarning(fb.AnalysisLatex) {
			return true
		}
	}
	return false
}

func (eq *ExportQuestion) useSnapshot(q *history.StoredQuestion, maxScore float64, answers, analysis bool) {
	eq.MaxScore = maxScore
	eq.StemLatex, eq.OptionsJSON, eq.OptionLayout = q.StemLatex, q.OptionsJSON, q.OptionLayout
	eq.StructuredOptions = snapshotOptions(q.StoredBody)
	eq.FigureKind, eq.FigureSVG, eq.FigureImageKey = q.FigureKind, ptrStr(q.FigureSVG), q.FigureKey
	eq.Kind = q.Kind()
	effPoolStatus := q.PoolStatus
	if effPoolStatus == "" && q.Solution != nil {
		effPoolStatus = q.Solution.PoolStatus
	}
	unverifiedAI := q.Solution != nil && (isUnverifiedAIExportQuestion(effPoolStatus, q.Solution.AnswerSource) || hasUnresolvedSolutionWarning(q.Solution))
	if s := q.Solution; answers && s != nil && !unverifiedAI {
		eq.IncludePartPts = true
		eq.AnswerLatex, eq.AnswerSource, eq.Rubric = s.AnswerLatex, s.AnswerSource, s.Rubric
		if analysis {
			eq.AnalysisLatex = s.AnalysisLatex
		}
	} else {
		eq.IncludePartPts = false
		eq.AnswerLatex, eq.AnalysisLatex, eq.AnswerSource, eq.Rubric = "", "", "none", nil
	}
	eq.Parts = nil
	for _, part := range q.Parts {
		var feedback history.Feedback
		if answers && q.Solution != nil && !unverifiedAI {
			feedback = q.Solution.Parts[part.ID]
			if !analysis {
				feedback.AnalysisLatex = ""
			}
		}
		eq.Parts = append(eq.Parts, QuestionPart{
			MaxScore: feedback.MaxScore, AnswerLatex: feedback.AnswerLatex, AnalysisLatex: feedback.AnalysisLatex, Rubric: feedback.Rubric,
			ID: part.ID, PartNo: part.No, StemLatex: part.StemLatex, Kind: part.Kind(),
			OptionsJSON: part.OptionsJSON, StructuredOptions: snapshotOptions(part.StoredBody), OptionLayout: part.OptionLayout,
			FigureKind: part.FigureKind, FigureSVG: part.FigureSVG, FigureImageKey: snapshotKey(part.FigureKey),
		})
	}
}
