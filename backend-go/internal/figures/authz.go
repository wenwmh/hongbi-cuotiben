package figures

import (
	"context"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func requireTeacherOrAdmin(actor httpx.Actor) error {
	if actor.Role != "teacher" && actor.Role != "admin" {
		return httpx.ErrForbidden("没有权限")
	}
	return nil
}

func requireOwnerOrAdmin(actor httpx.Actor, ownerID string) error {
	if actor.Role == "admin" {
		return nil
	}
	if actor.ID != ownerID {
		return httpx.ErrForbidden("没有权限")
	}
	return nil
}

func (s *Service) canStudentReadQuestion(ctx context.Context, studentID, questionID, excludeMistakeID string) (bool, error) {
	okSub, err := s.q.CanStudentReadQuestionViaVisibleSub(ctx, sqlcgen.CanStudentReadQuestionViaVisibleSubParams{
		StudentID:  &studentID,
		QuestionID: &questionID,
	})
	if err != nil {
		return false, err
	}
	if okSub {
		return true, nil
	}
	return s.q.CanStudentReadQuestionViaMistake(ctx, sqlcgen.CanStudentReadQuestionViaMistakeParams{
		OwnerID:    studentID,
		QuestionID: &questionID,
		ID:         excludeMistakeID,
	})
}

func (s *Service) authorizeQuestionRead(ctx context.Context, actor httpx.Actor, q sqlcgen.GetQuestionByIDRow) error {
	if actor.Role == "admin" {
		return nil
	}
	if actor.Role != "student" {
		return requireOwnerOrAdmin(actor, q.OwnerID)
	}
	ok, err := s.canStudentReadQuestion(ctx, actor.ID, q.ID, "")
	if err != nil {
		return err
	}
	if !ok {
		return httpx.ErrForbidden("没有权限")
	}
	return nil
}

// authorizePaperQuestionRead enforces strict slot-scoped (pq.id) visibility for students:
// it NEVER falls back to pq.question_id across other papers, preventing unpublished/withdrawn leaks.
func (s *Service) authorizePaperQuestionRead(
	ctx context.Context,
	actor httpx.Actor,
	paperOwnerID string,
	pq sqlcgen.GetPaperQuestionByIDRow,
) error {
	if actor.Role == "admin" {
		return nil
	}
	if actor.Role != "student" {
		return requireOwnerOrAdmin(actor, paperOwnerID)
	}
	okSub, err := s.q.CanStudentReadPaperQuestionViaSub(ctx, sqlcgen.CanStudentReadPaperQuestionViaSubParams{
		StudentID:       &actor.ID,
		PaperQuestionID: &pq.ID,
	})
	if err != nil {
		return err
	}
	if okSub {
		return nil
	}
	okMistake, err := s.q.CanStudentReadPaperQuestionViaMistake(ctx, sqlcgen.CanStudentReadPaperQuestionViaMistakeParams{
		OwnerID:         actor.ID,
		PaperQuestionID: &pq.ID,
	})
	if err != nil {
		return err
	}
	if !okMistake {
		return httpx.ErrForbidden("没有权限")
	}
	return nil
}

// resolveStudentMistakeFigureKey mirrors PR #86 M0-B readStudentMistake anti-leak rules:
//   - Standalone personal mistakes are directly readable by their student owner.
//   - Batch-linked mistakes require at least one published (and returned if online) attempt.
//   - Falling back to an older visible attempt strictly uses that visible attempt's slot/pool key
//     and NEVER leaks a withdrawn newer batch's figure_image_key.
//   - When all linked attempts are withdrawn but m.question_id is still visible via another batch,
//     ONLY the authoritative pool question figure is returned (never m.figure_image_key).
func (s *Service) resolveStudentMistakeFigureKey(
	ctx context.Context,
	studentID string,
	mistakeID string,
) (string, error) {
	m, err := s.q.GetMistakeByID(ctx, mistakeID)
	if err != nil {
		if db.IsNotFound(err) {
			return "", httpx.ErrNotFound("记录不存在")
		}
		return "", err
	}
	if m.OwnerID != studentID {
		return "", httpx.ErrForbidden("没有权限")
	}

	hist := parseStringSlice(m.HistoryResultIds)
	orderedIDs := make([]string, 0, len(hist)+1)
	seen := make(map[string]struct{}, len(hist)+1)
	if m.QuestionResultID != nil && *m.QuestionResultID != "" {
		orderedIDs = append(orderedIDs, *m.QuestionResultID)
		seen[*m.QuestionResultID] = struct{}{}
	}
	for i := len(hist) - 1; i >= 0; i-- {
		rid := strings.TrimSpace(hist[i])
		if rid == "" {
			continue
		}
		if _, dup := seen[rid]; !dup {
			orderedIDs = append(orderedIDs, rid)
			seen[rid] = struct{}{}
		}
	}

	// Standalone student personal mistake
	if len(orderedIDs) == 0 {
		return derefTrim(m.FigureImageKey), nil
	}

	attempts, err := s.q.ListMistakeResultAttempts(ctx, orderedIDs)
	if err != nil {
		return "", err
	}
	if len(attempts) == 0 {
		return derefTrim(m.FigureImageKey), nil
	}

	attemptByID := make(map[string]sqlcgen.ListMistakeResultAttemptsRow, len(attempts))
	for _, a := range attempts {
		if a.StudentID == nil || *a.StudentID != studentID {
			return "", httpx.ErrForbidden("没有权限")
		}
		attemptByID[a.ResultID] = a
	}

	var visible *sqlcgen.ListMistakeResultAttemptsRow
	for _, rid := range orderedIDs {
		a, ok := attemptByID[rid]
		if !ok {
			continue
		}
		if !a.BatchPublished {
			continue
		}
		if a.IsOnlineBatch && !a.IsReturned {
			continue
		}
		aCopy := a
		visible = &aCopy
		break
	}

	if visible == nil {
		if m.QuestionID != nil && *m.QuestionID != "" {
			ok, err := s.canStudentReadQuestion(ctx, studentID, *m.QuestionID, m.ID)
			if err != nil {
				return "", err
			}
			if ok {
				poolQ, qErr := s.q.GetQuestionByID(ctx, *m.QuestionID)
				if qErr == nil {
					return derefTrim(poolQ.FigureImageKey), nil
				}
			}
		}
		return "", httpx.ErrForbidden("没有权限")
	}

	isCurrentAttempt := m.QuestionResultID != nil && visible.ResultID == *m.QuestionResultID
	var slotID string
	if isCurrentAttempt && m.PaperQuestionID != nil && *m.PaperQuestionID != "" {
		slotID = *m.PaperQuestionID
	} else if visible.ResultPaperQuestionID != nil && *visible.ResultPaperQuestionID != "" {
		slotID = *visible.ResultPaperQuestionID
	} else if visible.ResultPaperItemID != nil && *visible.ResultPaperItemID != "" {
		slotID = *visible.ResultPaperItemID
	}

	var slotKey string
	if slotID != "" {
		if pq, pqErr := s.q.GetPaperQuestionByID(ctx, slotID); pqErr == nil && pq.OwnerID == visible.BatchOwnerID {
			slotKey = derefTrim(pq.FigureImageKey)
		}
	}

	resolvedQID := derefTrim(visible.ResultQuestionID)
	if resolvedQID == "" {
		resolvedQID = derefTrim(m.QuestionID)
	}
	var poolKey string
	if resolvedQID != "" {
		if poolQ, qErr := s.q.GetQuestionByID(ctx, resolvedQID); qErr == nil && poolQ.OwnerID == visible.BatchOwnerID {
			poolKey = derefTrim(poolQ.FigureImageKey)
		}
	}

	if !isCurrentAttempt {
		// Historical visible fallback: strictly exclude m.FigureImageKey to prevent withdrawn batch leak
		if slotKey != "" {
			return slotKey, nil
		}
		return poolKey, nil
	}
	if slotKey != "" {
		return slotKey, nil
	}
	if poolKey != "" {
		return poolKey, nil
	}
	return derefTrim(m.FigureImageKey), nil
}

func derefTrim(s *string) string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(*s)
}
