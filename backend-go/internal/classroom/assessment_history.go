package classroom

import (
	"context"
	"net/url"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/history"
)

func (s *Service) historyFilter(q url.Values) (history.Filter, error) {
	f := history.FromQuery(q)
	if err := f.Validate(s.now()); err != nil {
		return f, errBadRequest(err.Error())
	}
	return f, nil
}

func (s *Service) studentHistory(ctx context.Context, student string, f history.Filter, items []StudentMistakeView) ([]StudentMistakeView, error) {
	ids := make([]string, 0, len(items))
	for _, v := range items {
		if f.MatchMastery(v.Mastered) {
			ids = append(ids, v.ID)
		}
	}
	attempts, err := f.Student(ctx, s.pool, student, ids)
	if err != nil {
		return nil, err
	}
	out := make([]StudentMistakeView, 0, len(items))
	index := map[string]int{}
	seen := map[string]bool{}
	for _, v := range items {
		if !f.MatchMastery(v.Mastered) {
			continue
		}
		if len(attempts[v.ID]) == 0 && f == (history.Filter{}) {
			// Preserve personal, detached and masked legacy entries.
			out = append(out, v)
		}
		for _, a := range attempts[v.ID] {
			if seen[a.ResultID] {
				continue
			}
			seen[a.ResultID] = true
			idx, ok := index[a.Key()]
			if !ok {
				idx = len(out)
				index[a.Key()] = idx
				item := v
				item.AttemptCount = 0
				if item.Source == nil || deref(item.Source.QuestionResultID) != a.ResultID {
					// A previous attempt has its own release policy. Do not inherit answers
					// or linked media from the latest attempt.
					item.Source = &StudentMistakeSource{ClassID: a.ClassID, AssignmentID: a.AssignmentID, AssignmentTitle: a.BatchTitle, QuestionResultID: &a.ResultID, QuestionNo: a.QuestionNo, ShowAnswers: a.ShowAnswers}
					item.StudentWrongLatex = a.StudentAnswer
					item.AnalysisLatex = ""
					item.FigureSvg = nil
					item.HasFigureImage = false
					item.AnswerSliceURL = nil
					item.Parts = withoutFigureKeys(sanitizePartsForStudent(item.Parts, false))
					item.StructuredOptions = []byte("[]")
					item.Corrections = append([]StudentCorrectionView(nil), item.Corrections...)
					for i := range item.Corrections {
						item.Corrections[i].AiReview = nil
					}
				}
				out = append(out, item)
			}
			out[idx].Attempts = append(out[idx].Attempts, a)
			out[idx].AttemptCount++
		}
	}
	return out, nil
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
		if f == (history.Filter{}) {
			item.Attempts = list
			out = append(out, item)
			continue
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
