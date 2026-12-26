package figures

import (
	"context"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
)

func requireTeacherOrAdmin(actor assets.Actor) error {
	if actor.Role != "teacher" && actor.Role != "admin" {
		return assets.ErrForbidden("没有权限")
	}
	return nil
}

func requireOwnerOrAdmin(actor assets.Actor, ownerID string) error {
	if actor.Role == "admin" {
		return nil
	}
	if actor.ID != ownerID {
		return assets.ErrForbidden("没有权限")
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

func (s *Service) authorizeQuestionRead(ctx context.Context, actor assets.Actor, q sqlcgen.GetQuestionByIDRow) error {
	if actor.Role == "admin" {
		return nil
	}
	if actor.Role != "student" {
		return requireOwnerOrAdmin(actor, q.OwnerID)
	}
	if figurepolicy.VectorOnly(q.FigureKind) {
		return assets.ErrForbidden("数理原图仅供教师核对")
	}
	ok, err := s.canStudentReadQuestion(ctx, actor.ID, q.ID, "")
	if err != nil {
		return err
	}
	if !ok {
		return assets.ErrForbidden("没有权限")
	}
	return nil
}

// authorizePaperQuestionRead enforces strict slot-scoped (pq.id) visibility for students:
// it NEVER falls back to pq.question_id across other papers, preventing unpublished/withdrawn leaks.
func (s *Service) authorizePaperQuestionRead(
	ctx context.Context,
	actor assets.Actor,
	paperOwnerID string,
	pq sqlcgen.GetPaperQuestionByIDRow,
) error {
	if actor.Role == "admin" {
		return nil
	}
	if actor.Role != "student" {
		return requireOwnerOrAdmin(actor, paperOwnerID)
	}
	if figurepolicy.VectorOnly(pq.FigureKind) {
		return assets.ErrForbidden("数理原图仅供教师核对")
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
		return assets.ErrForbidden("没有权限")
	}
	return nil
}

// resolveStudentMistakeFigureKey mirrors PR #86 M0-B readStudentMistake anti-leak rules and
// apps/worker/src/question-history.ts matchingSlot fork-variant protection.
func (s *Service) resolveStudentMistakeFigureKey(
	ctx context.Context,
	studentID string,
	mistakeID string,
) (string, error) {
	m, err := s.q.GetMistakeByID(ctx, mistakeID)
	if err != nil {
		if db.IsNotFound(err) {
			return "", assets.ErrNotFound("记录不存在")
		}
		return "", err
	}
	if m.OwnerID != studentID {
		return "", assets.ErrForbidden("没有权限")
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

	if len(orderedIDs) == 0 {
		return derefTrim(figurepolicy.ReusableImageKey("", m.FigureImageKey)), nil
	}

	attempts, err := s.q.ListMistakeResultAttempts(ctx, orderedIDs)
	if err != nil {
		return "", err
	}
	if len(attempts) == 0 {
		return "", assets.ErrForbidden("没有权限")
	}

	attemptByID := make(map[string]sqlcgen.ListMistakeResultAttemptsRow, len(attempts))
	for _, a := range attempts {
		if a.StudentID == nil || *a.StudentID != studentID {
			return "", assets.ErrForbidden("没有权限")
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
				if qErr == nil && !figurepolicy.VectorOnly(poolQ.FigureKind) {
					return derefTrim(poolQ.FigureImageKey), nil
				}
			}
		}
		return "", assets.ErrForbidden("没有权限")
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

	resolvedQID := derefTrim(visible.ResultQuestionID)
	if resolvedQID == "" {
		resolvedQID = derefTrim(m.QuestionID)
	}

	// matchingSlot: only trust pq.FigureImageKey while slot still belongs to resolvedQID.
	var slotKey string
	if slotID != "" {
		if pq, pqErr := s.q.GetPaperQuestionByID(ctx, slotID); pqErr == nil &&
			pq.OwnerID == visible.BatchOwnerID &&
			(resolvedQID == "" || strings.TrimSpace(pq.QuestionID) == resolvedQID) {
			if figurepolicy.VectorOnly(pq.FigureKind) {
				return "", assets.ErrForbidden("数理原图仅供教师核对")
			}
			slotKey = derefTrim(pq.FigureImageKey)
		}
	}

	var poolKey string
	if resolvedQID != "" {
		if poolQ, qErr := s.q.GetQuestionByID(ctx, resolvedQID); qErr == nil && poolQ.OwnerID == visible.BatchOwnerID {
			if figurepolicy.VectorOnly(poolQ.FigureKind) {
				return "", assets.ErrForbidden("数理原图仅供教师核对")
			}
			poolKey = derefTrim(poolQ.FigureImageKey)
		}
	}

	if !isCurrentAttempt {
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
	return derefTrim(figurepolicy.ReusableImageKey("", m.FigureImageKey)), nil
}

// resolveTeacherMistakeFigureKey mirrors apps/api/src/mistakes.ts attachSource -> historicalMistake.
func (s *Service) resolveTeacherMistakeFigureKey(ctx context.Context, actor assets.Actor, mistakeID string) (string, error) {
	m, err := s.q.GetMistakeByID(ctx, mistakeID)
	if err != nil {
		if db.IsNotFound(err) {
			return "", assets.ErrNotFound("记录不存在")
		}
		return "", err
	}
	if err := requireOwnerOrAdmin(actor, m.OwnerID); err != nil {
		return "", err
	}

	var qr *sqlcgen.GetQuestionResultSourceByIDRow
	if qrID := derefTrim(m.QuestionResultID); qrID != "" {
		if row, qrErr := s.q.GetQuestionResultSourceByID(ctx, qrID); qrErr == nil && row.BatchOwnerID == m.OwnerID {
			qr = &row
		}
	}

	resolvedQID := ""
	if qr != nil {
		resolvedQID = derefTrim(qr.QuestionID)
	}
	if resolvedQID == "" {
		resolvedQID = derefTrim(m.QuestionID)
	}

	slotID := derefTrim(m.PaperQuestionID)
	if slotID == "" && qr != nil {
		slotID = derefTrim(qr.PaperQuestionID)
		if slotID == "" {
			slotID = derefTrim(qr.PaperItemID)
		}
	}

	var slot *sqlcgen.GetPaperQuestionByIDRow
	if slotID != "" {
		if pq, pqErr := s.q.GetPaperQuestionByID(ctx, slotID); pqErr == nil && pq.OwnerID == m.OwnerID {
			slot = &pq
		}
	}

	var matched *sqlcgen.GetPaperQuestionByIDRow
	if slot != nil && (resolvedQID == "" || strings.TrimSpace(slot.QuestionID) == resolvedQID) {
		matched = slot
	}

	conflict := resolvedQID != "" && derefTrim(m.QuestionID) != "" && resolvedQID != derefTrim(m.QuestionID)
	lostIdentity := derefTrim(m.QuestionID) == "" && slot != nil && matched == nil
	if !conflict && !lostIdentity {
		return derefTrim(m.FigureImageKey), nil
	}

	if matched != nil {
		return derefTrim(matched.FigureImageKey), nil
	}
	if resolvedQID != "" {
		if poolQ, qErr := s.q.GetQuestionByID(ctx, resolvedQID); qErr == nil && poolQ.OwnerID == m.OwnerID {
			return derefTrim(poolQ.FigureImageKey), nil
		}
	}
	return "", nil
}

func derefTrim(s *string) string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(*s)
}
