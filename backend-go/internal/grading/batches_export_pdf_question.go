package grading

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

// Resolve the historical question before consulting the current paper slot.
// A reused slot must never supply another question's solution.
func (s *Service) lessonQuestion(ctx context.Context, b sqlcgen.Batch, qr sqlcgen.QuestionResult) (PaperQuestionView, error) {
	rows, err := withHistoricalIDsTx(ctx, s.q, []sqlcgen.QuestionResult{qr})
	if err != nil {
		return PaperQuestionView{}, err
	}
	qr = rows[0]
	slot := qr.PaperQuestionID
	if slot == nil {
		slot = qr.PaperItemID
	}
	if slot != nil && b.PaperID != nil {
		q, err := s.q.GetPaperQuestionByID(ctx, *slot)
		if err != nil && !db.IsNotFound(err) {
			return PaperQuestionView{}, err
		}
		if err == nil && q.PaperID == *b.PaperID && q.OwnerID == b.OwnerID && (qr.QuestionID == nil || *qr.QuestionID == q.QuestionID) {
			return toPaperQuestionView(sqlcgen.ListPaperQuestionsByPaperIDRow(q)), nil
		}
	}
	if qr.QuestionID != nil {
		items, err := s.q.ListQuestionsByIDsAndOwner(ctx, sqlcgen.ListQuestionsByIDsAndOwnerParams{
			Column1: []string{*qr.QuestionID}, OwnerID: b.OwnerID,
		})
		if err != nil {
			return PaperQuestionView{}, err
		}
		if len(items) == 1 {
			return poolQuestionToPaperQuestionView(items[0], derefStr(b.PaperID), int(qr.OrderIndex), qr.QuestionNo, qr.MaxScore), nil
		}
	}
	if draft := parseDraftStandard(b.DraftStandard); draft != nil && slot == nil && qr.QuestionID == nil {
		for _, q := range draft.Questions {
			if normalizeQuestionNo(q.No) == normalizeQuestionNo(qr.QuestionNo) {
				return PaperQuestionView{StemLatex: q.StemLatex, AnswerLatex: q.AnswerLatex, AnalysisLatex: q.AnalysisLatex, Rubric: q.Rubric}, nil
			}
		}
	}
	return PaperQuestionView{}, nil
}

type lessonPart struct {
	PartNo            string
	StemLatex         string
	OptionsJSON       []string
	StructuredOptions json.RawMessage
	AnswerLatex       string
	AnalysisLatex     string
	FigureSVG         *string
	Rubric            []RubricItem
}

func addLessonQuestion(report *pytools.LessonReport, q PaperQuestionView) {
	var parts []lessonPart
	_ = json.Unmarshal(q.Parts, &parts)
	main := lessonPart{StemLatex: q.StemLatex, OptionsJSON: q.OptionsJSON, StructuredOptions: q.StructuredOptions,
		AnswerLatex: q.AnswerLatex, AnalysisLatex: q.AnalysisLatex, FigureSVG: q.FigureSVG, Rubric: q.Rubric}
	var stems, answers []string
	for _, part := range append([]lessonPart{main}, parts...) {
		label := part.PartNo
		if label != "" {
			label += " "
		}
		if part.StemLatex != "" {
			stems = append(stems, label+part.StemLatex)
		}
		if svg := derefStr(part.FigureSVG); svg != "" {
			report.Figures = append(report.Figures, svg)
		}
		var options []struct{ Key, ContentLatex, FigureSVG string }
		if json.Unmarshal(part.StructuredOptions, &options) == nil && len(options) > 0 {
			for _, opt := range options {
				stems = append(stems, opt.Key+". "+opt.ContentLatex)
				if opt.FigureSVG != "" {
					report.Figures = append(report.Figures, opt.FigureSVG)
				}
			}
		} else {
			stems = append(stems, part.OptionsJSON...)
		}
		if part.AnswerLatex != "" {
			answers = append(answers, label+part.AnswerLatex)
		}
		if strings.TrimSpace(part.AnalysisLatex) == "" {
			for _, step := range part.Rubric {
				report.Steps = append(report.Steps, label+strings.TrimSpace(step.Step+" "+step.Rule))
			}
			continue
		}
		for _, line := range strings.Split(part.AnalysisLatex, "\n") {
			if line = strings.TrimSpace(line); line != "" {
				report.Steps = append(report.Steps, label+line)
				label = ""
			}
		}
	}
	report.Stem = strings.Join(stems, "  ")
	report.Answer = strings.Join(answers, "　")
	if report.Stem == "" {
		report.Stem = "请对照原卷题干。"
	}
	if report.Answer == "" {
		report.Answer = "请与老师核对结论。"
	}
	if len(report.Steps) == 0 {
		report.Steps = []string{"请根据题设写出已知条件，再补全推导。"}
	}
}
