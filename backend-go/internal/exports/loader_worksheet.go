package exports

import (
	"context"
	"fmt"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports/sqlcgen"
)

// WorksheetRequest mirrors POST /api/exports/worksheet body.
type WorksheetRequest struct {
	Title               string   `json:"title"`
	Format              string   `json:"format"`
	IncludeAnswers      *bool    `json:"includeAnswers"`
	IncludeAnalysis     *bool    `json:"includeAnalysis"`
	IncludeStudentWrong *bool    `json:"includeStudentWrong"`
	MistakeIDs          []string `json:"mistakeIds"`
	QuestionResultIDs   []string `json:"questionResultIds"`
	QuestionIDs         []string `json:"questionIds"`
}

// LoadWorksheetDocument loads teacher/admin selected mistakes, questionResults, or pool questions
// into the single canonical ExportDocument AST with strict ownership and historical protection.
func LoadWorksheetDocument(
	ctx context.Context,
	q *sqlcgen.Queries,
	actor Actor,
	req WorksheetRequest,
	includeAnswers, includeAnalysis, includeStudentWrong bool,
) (*ExportDocument, error) {
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = "错题巩固练习卷"
	}

	var items []ExportQuestion
	var err error
	switch {
	case len(req.MistakeIDs) > 0:
		items, err = loadWorksheetFromMistakes(ctx, q, actor, req.MistakeIDs, includeAnswers, includeAnalysis, includeStudentWrong)
	case len(req.QuestionResultIDs) > 0:
		items, err = loadWorksheetFromResults(ctx, q, actor, req.QuestionResultIDs, includeAnswers, includeAnalysis, includeStudentWrong)
	case len(req.QuestionIDs) > 0:
		items, err = loadWorksheetFromQuestions(ctx, q, actor, req.QuestionIDs, includeAnswers, includeAnalysis)
	default:
		return nil, errBadRequest("请提供需要导出的题目")
	}
	if err != nil {
		return nil, err
	}
	doc := &ExportDocument{
		Title:     title,
		Subtitle:  fmt.Sprintf("共 %d 题 · 姓名：____________ · 日期：____________", len(items)),
		Questions: items,
	}
	for _, it := range items {
		doc.TotalScore += it.MaxScore
	}
	return doc, nil
}

func loadWorksheetFromMistakes(
	ctx context.Context,
	q *sqlcgen.Queries,
	actor Actor,
	ids []string,
	includeAnswers, includeAnalysis, includeStudentWrong bool,
) ([]ExportQuestion, error) {
	rows, err := q.ListMistakesByIDs(ctx, uniqueStrings(ids))
	if err != nil {
		return nil, err
	}
	byID := make(map[string]sqlcgen.ListMistakesByIDsRow, len(rows))
	for _, r := range rows {
		byID[r.ID] = r
	}
	ordered := make([]sqlcgen.ListMistakesByIDsRow, 0, len(ids))
	var pqIDs, qIDs []string
	for _, id := range ids {
		m, ok := byID[id]
		if !ok {
			return nil, errNotFound("记录不存在")
		}
		if err := checkOwner(actor, m.OwnerID); err != nil {
			return nil, err
		}
		ordered = append(ordered, m)
		if m.PaperQuestionID != nil && *m.PaperQuestionID != "" {
			pqIDs = append(pqIDs, *m.PaperQuestionID)
		}
		if m.QuestionID != nil && *m.QuestionID != "" {
			qIDs = append(qIDs, *m.QuestionID)
		}
	}

	pqByID := make(map[string]*sqlcgen.ListPaperQuestionsByIDsRow)
	if len(pqIDs) > 0 {
		pqs, err := q.ListPaperQuestionsByIDs(ctx, uniqueStrings(pqIDs))
		if err != nil {
			return nil, err
		}
		for i := range pqs {
			pqByID[pqs[i].ID] = &pqs[i]
		}
	}
	poolByID := make(map[string]*sqlcgen.ListQuestionsByIDsRow)
	if len(qIDs) > 0 {
		qs, err := q.ListQuestionsByIDs(ctx, uniqueStrings(qIDs))
		if err != nil {
			return nil, err
		}
		for i := range qs {
			poolByID[qs[i].ID] = &qs[i]
		}
	}

	out := make([]ExportQuestion, 0, len(ordered))
	for idx, m := range ordered {
		var ownedPQ *sqlcgen.ListPaperQuestionsByIDsRow
		if m.PaperQuestionID != nil {
			if cand := pqByID[*m.PaperQuestionID]; cand != nil && cand.OwnerID == m.OwnerID {
				ownedPQ = cand
			}
		}
		safePQ := matchingPaperSlot(ptrStr(m.QuestionID), ownedPQ)
		var safePool *sqlcgen.ListQuestionsByIDsRow
		if m.QuestionID != nil {
			if cand := poolByID[*m.QuestionID]; cand != nil && cand.OwnerID == m.OwnerID {
				safePool = cand
			}
		}
		eq := buildQuestionFromSources(
			fmt.Sprintf("m:%s:%d", m.ID, idx), fmt.Sprintf("%d", idx+1), int32(idx),
			safePQ, safePool, m.StemLatex, m.AnalysisLatex,
			ptrStr(m.FigureSvg), ptrStr(m.FigureImageKey), m.FigureMode,
			nil, 5, includeAnswers, includeAnalysis, true,
		)
		unverifiedAI := (safePQ != nil && isUnverifiedOrWarnedExportSource(safePQ.PoolStatus, safePQ.AnswerSource, safePQ.AnalysisLatex, safePQ.Parts)) ||
			(safePool != nil && isUnverifiedOrWarnedExportSource(safePool.PoolStatus, safePool.AnswerSource, safePool.AnalysisLatex, safePool.Parts)) ||
			hasUnresolvedExportAnalysisTextWarning(m.AnalysisLatex) ||
			hasUnresolvedExportAnalysisTextWarning(eq.AnalysisLatex) ||
			hasUnresolvedExportPartsWarning(eq.Parts)
		if unverifiedAI {
			stripUnverifiedStudentAnswers(&eq)
		}
		if includeStudentWrong && strings.TrimSpace(m.StudentWrongLatex) != "" {
			eq.StudentRecord = &StudentWrongRecord{
				StudentAnswerLatex: strings.TrimSpace(m.StudentWrongLatex),
			}
		}
		out = append(out, eq)
	}
	return out, nil
}

func loadWorksheetFromQuestions(
	ctx context.Context,
	q *sqlcgen.Queries,
	actor Actor,
	ids []string,
	includeAnswers, includeAnalysis bool,
) ([]ExportQuestion, error) {
	rows, err := q.ListQuestionsByIDs(ctx, uniqueStrings(ids))
	if err != nil {
		return nil, err
	}
	byID := make(map[string]*sqlcgen.ListQuestionsByIDsRow, len(rows))
	for i := range rows {
		byID[rows[i].ID] = &rows[i]
	}
	out := make([]ExportQuestion, 0, len(ids))
	for idx, id := range ids {
		row, ok := byID[id]
		if !ok {
			return nil, errNotFound("记录不存在")
		}
		if err := checkOwner(actor, row.OwnerID); err != nil {
			return nil, err
		}
		eq := buildQuestionFromSources(
			fmt.Sprintf("q:%s:%d", row.ID, idx), fmt.Sprintf("%d", idx+1), int32(idx),
			nil, row, "", "", "", "", "auto", nil, row.DefaultMaxScore, includeAnswers, includeAnalysis, false,
		)
		if isUnverifiedOrWarnedExportSource(row.PoolStatus, row.AnswerSource, row.AnalysisLatex, row.Parts) ||
			hasUnresolvedExportAnalysisTextWarning(eq.AnalysisLatex) ||
			hasUnresolvedExportPartsWarning(eq.Parts) {
			stripUnverifiedStudentAnswers(&eq)
		}
		out = append(out, eq)
	}
	return out, nil
}
