package exports

import (
	"context"
	"errors"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

func (req *StudentMistakeExportRequest) normalizeMultiSource() error {
	if len(req.subSources) > 0 {
		return nil
	}
	raw := req.Filter.Source
	if strings.TrimSpace(raw) == "" && !strings.Contains(raw, ",") {
		req.Filter.Source = ""
		return nil
	}
	var hasAll, hasHW, hasET, hasExam bool
	for _, seg := range strings.Split(raw, ",") {
		tok := strings.TrimSpace(seg)
		switch tok {
		case "all":
			hasAll = true
		case "daily":
			hasHW, hasET = true, true
		case "homework":
			hasHW = true
		case "exit_ticket":
			hasET = true
		case "exam":
			hasExam = true
		default:
			return errors.New("无效的测评来源")
		}
	}
	if hasAll {
		req.Filter.Source = "all"
		return nil
	}
	switch {
	case hasHW && hasET && hasExam:
		req.Filter.Source = "daily"
		req.subSources = []string{"daily", "exam"}
	case hasHW && hasET:
		req.Filter.Source = "daily"
	case hasHW && hasExam:
		req.Filter.Source = "homework"
		req.subSources = []string{"homework", "exam"}
	case hasET && hasExam:
		req.Filter.Source = "exit_ticket"
		req.subSources = []string{"exit_ticket", "exam"}
	case hasHW:
		req.Filter.Source = "homework"
	case hasET:
		req.Filter.Source = "exit_ticket"
	case hasExam:
		req.Filter.Source = "exam"
	default:
		return errors.New("无效的测评来源")
	}
	return nil
}

func loadExportAttempts(
	ctx context.Context,
	student string,
	req StudentMistakeExportRequest,
	ids []string,
) (map[string][]history.Attempt, map[string]bool, error) {
	if len(req.subSources) <= 1 {
		return req.StudentWithFallback(ctx, req.pool, student, ids)
	}
	merged := make(map[string][]history.Attempt)
	seen := make(map[string]map[string]bool)
	batchSet := make(map[string]bool)
	for _, src := range req.subSources {
		sf := req.Filter
		sf.Source = src
		part, err := sf.Student(ctx, req.pool, student, ids)
		if err != nil {
			return nil, nil, err
		}
		for ref, list := range part {
			if seen[ref] == nil {
				seen[ref] = make(map[string]bool, len(list))
			}
			for _, a := range list {
				if seen[ref][a.ResultID] {
					continue
				}
				seen[ref][a.ResultID] = true
				merged[ref] = append(merged[ref], a)
				if a.BatchID != "" {
					batchSet[a.BatchID] = true
				}
			}
		}
	}
	if len(batchSet) > 0 {
		bids := make([]string, 0, len(batchSet))
		for id := range batchSet {
			bids = append(bids, id)
		}
		batchCreated := make(map[string]time.Time, len(bids))
		rows, err := req.pool.Query(ctx, `SELECT id, created_at FROM batches WHERE id = ANY($1::text[])`, bids)
		if err != nil {
			return nil, nil, err
		}
		for rows.Next() {
			var id string
			var ts time.Time
			if err := rows.Scan(&id, &ts); err != nil {
				rows.Close()
				return nil, nil, err
			}
			batchCreated[id] = ts
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, nil, err
		}
		for ref, list := range merged {
			if len(list) <= 1 {
				continue
			}
			sort.Slice(list, func(i, j int) bool {
				da, db := ptrStr(list[i].AssessmentDate), ptrStr(list[j].AssessmentDate)
				if (da != "") != (db != "") {
					return da != ""
				}
				if da != db {
					return da > db
				}
				ca, cb := batchCreated[list[i].BatchID], batchCreated[list[j].BatchID]
				if !ca.Equal(cb) {
					return ca.After(cb)
				}
				return list[i].ResultID < list[j].ResultID
			})
			merged[ref] = list
		}
	}
	return merged, nil, nil
}

func selectHistory(ctx context.Context, student string, req StudentMistakeExportRequest, rows []sqlcgen.ListMistakesByIDsRow) ([]sqlcgen.ListMistakesByIDsRow, []history.Attempt, error) {
	if req.pool == nil {
		return nil, nil, errConflict("无法读取测评范围")
	}
	ids := make([]string, 0, len(rows))
	for _, r := range rows {
		ids = append(ids, r.ID)
	}
	attempts, fallback, err := loadExportAttempts(ctx, student, req, ids)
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
	if eq.StudentRecord != nil {
		eq.StudentRecord.Comment = ""
		eq.StudentRecord.StepScores = nil
	}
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
