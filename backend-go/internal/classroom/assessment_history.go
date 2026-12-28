package classroom

import (
	"context"
	"net/url"
	"slices"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

func (s *Service) historyFilter(q url.Values) (history.Filter, error) {
	f := history.FromQuery(q)
	if err := f.Validate(s.now()); err != nil {
		return f, errBadRequest(err.Error())
	}
	return f, nil
}

func (s *Service) studentHistory(ctx context.Context, filter studentMistakeQueryFilter, f history.Filter, items []StudentMistakeView) ([]StudentMistakeView, error) {
	ids := make([]string, 0, len(items))
	for _, v := range items {
		if f.MatchMastery(v.Mastered) {
			ids = append(ids, v.ID)
		}
	}
	attempts, err := f.Student(ctx, s.pool, filter.StudentID, ids)
	if err != nil {
		return nil, err
	}
	out := make([]StudentMistakeView, 0, len(items))
	// The editable record is the mistake, not a particular assessment revision.
	// Keep all visible versions under this ID so selection and mastery stay stable.
	seen := make(map[string]bool, len(items))
	for _, item := range items {
		if seen[item.ID] || !f.MatchMastery(item.Mastered) {
			continue
		}
		seen[item.ID] = true
		item.Attempts = attempts[item.ID]
		if len(item.Attempts) == 0 {
			if !f.RequiresAttempt() && filter.QuestionResultID == "" {
				item.Attempts = []history.Attempt{}
				out = append(out, item)
			}
			continue
		}
		item.AttemptCount = int32(len(item.Attempts))
		// A result link selects the displayed answer, never the editable ID
		// or the number of visible attempts. Reject hidden and out-of-scope links.
		var current string
		if item.Source != nil {
			current = deref(item.Source.QuestionResultID)
		}
		target := firstNonEmpty(filter.QuestionResultID, current)
		index := slices.IndexFunc(item.Attempts, func(a history.Attempt) bool { return a.ResultID == target })
		if index < 0 && filter.QuestionResultID != "" {
			continue
		}
		selected := item.Attempts[max(index, 0)]
		if selected.ResultID != current {
			useHistoricalSource(&item, selected)
		} else if item.StudentWrongLatex == "" {
			item.StudentWrongLatex = selected.StudentAnswer
		}
		selected.ShowAnswers = selected.ShowAnswers && item.Source != nil && item.Source.ShowAnswers
		q := selected.Snapshot(exports.SanitizeSVG)
		item.BodyFallback = selected.NeedsFallback(q)
		if q != nil {
			item.useSnapshot(*selected.AssignmentID, q)
		}
		out = append(out, item)
	}
	return out, nil
}

func useHistoricalSource(item *StudentMistakeView, a history.Attempt) {
	// An older attempt has its own release policy. Do not inherit answers
	// or linked media from the current attempt.
	item.Source = &StudentMistakeSource{
		ClassID: a.ClassID, AssignmentID: a.AssignmentID, AssignmentTitle: a.BatchTitle,
		QuestionResultID: &a.ResultID, QuestionNo: a.QuestionNo, ShowAnswers: a.ShowAnswers,
	}
	if !a.HasCurrentQuestion || deref(item.QuestionID) != deref(a.QuestionID) {
		item.Parts, item.OptionsJson, item.StructuredOptions = []byte("[]"), []byte("[]"), []byte("[]")
		item.OptionLayout, item.FigureKind = "auto", "none"
	}
	item.QuestionID = a.QuestionID
	item.StudentWrongLatex = a.StudentAnswer
	item.AnalysisLatex = ""
	item.FigureSvg = nil
	item.HasFigureImage = false
	item.AnswerSliceURL = nil
	item.FigureMode, item.AnswerSource = "auto", "none"
	item.Parts = withoutHistoricalMedia(sanitizePartsForStudent(item.Parts, false))
	item.StructuredOptions = withoutHistoricalMedia(item.StructuredOptions)
	item.Corrections = append([]StudentCorrectionView{}, item.Corrections...)
	for i := range item.Corrections {
		item.Corrections[i].AiReview = nil
	}
}

func (s *Service) classHistory(ctx context.Context, student, owner, class string, f history.Filter, items []ClassStudentMistakeItem) ([]ClassStudentMistakeItem, error) {
	ids := make([]string, 0, len(items))
	for _, item := range items {
		if f.MatchMastery(item.StudentMastered) {
			ids = append(ids, item.QuestionResultID)
		}
	}
	attempts, err := f.Class(ctx, s.pool, student, ids, owner, class)
	if err != nil {
		return nil, err
	}
	out := make([]ClassStudentMistakeItem, 0, len(items))
	index := map[string]int{}
	for _, item := range items {
		list := attempts[item.QuestionResultID]
		if len(list) == 0 && !f.RequiresAttempt() && f.MatchMastery(item.StudentMastered) {
			// Preserve legacy rows without a finalized attempt.
			out = append(out, item)
		}
		for _, a := range list {
			i, ok := index[a.Key()]
			if !ok {
				i = len(out)
				index[a.Key()] = i
				item.AttemptCount = 0
				out = append(out, item)
			}
			out[i].Attempts = append(out[i].Attempts, a)
			out[i].AttemptCount++
		}
	}
	return out, nil
}
