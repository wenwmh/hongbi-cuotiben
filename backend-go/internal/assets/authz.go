package assets

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// AuthorizeRead enforces strict three-role (admin / owner teacher / authorized student)
// access control on storage asset keys, preventing cross-tenant access and withdrawn-batch leaks.
func (s *Service) AuthorizeRead(ctx context.Context, actor httpx.Actor, key string) error {
	if err := storage.ValidateKey(key); err != nil {
		return httpx.ErrBadRequest("无效的资源路径")
	}
	if actor.Role == "admin" {
		return nil
	}

	parts := strings.Split(key, "/")
	if len(parts) < 2 {
		return httpx.ErrForbidden("没有权限")
	}

	switch parts[0] {
	case "uploads":
		if parts[1] == actor.ID {
			return nil
		}
		return httpx.ErrForbidden("没有权限")

	case "questions":
		return s.authorizeQuestionAsset(ctx, actor, parts[1])

	case "papers":
		return s.authorizePaperAsset(ctx, actor, parts)

	case "submissions":
		return s.authorizeSubmissionAsset(ctx, actor, parts[1], key)

	case "assignments":
		return s.authorizeAssignmentAsset(ctx, actor, parts[1])

	case "mistakes":
		return s.authorizeMistakeAsset(ctx, actor, parts[1])

	default:
		// Fallback: check immutable document_pages ownership if key uses custom prefix
		dp, err := s.q.FindDocumentPageOwnerByKey(ctx, key)
		if err != nil {
			if db.IsNotFound(err) {
				return httpx.ErrForbidden("没有权限")
			}
			return err
		}
		if dp.OwnerType == "paper" {
			return s.authorizePaperAsset(ctx, actor, []string{"papers", dp.OwnerID, "pages"})
		}
		if dp.OwnerType == "submission" {
			return s.authorizeSubmissionAsset(ctx, actor, dp.OwnerID, key)
		}
		return httpx.ErrForbidden("没有权限")
	}
}

func (s *Service) authorizeQuestionAsset(ctx context.Context, actor httpx.Actor, questionID string) error {
	row, err := s.q.GetQuestionOwnerByID(ctx, questionID)
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("记录不存在")
		}
		return err
	}
	if actor.Role != "student" {
		if row.OwnerID != actor.ID {
			return httpx.ErrForbidden("没有权限")
		}
		return nil
	}

	okSub, err := s.q.CanStudentReadQuestionViaVisibleSub(ctx, sqlcgen.CanStudentReadQuestionViaVisibleSubParams{
		StudentID:  &actor.ID,
		QuestionID: &questionID,
	})
	if err != nil {
		return err
	}
	if okSub {
		return nil
	}
	okMistake, err := s.q.CanStudentReadQuestionViaMistake(ctx, sqlcgen.CanStudentReadQuestionViaMistakeParams{
		OwnerID:    actor.ID,
		QuestionID: &questionID,
	})
	if err != nil {
		return err
	}
	if !okMistake {
		return httpx.ErrForbidden("没有权限")
	}
	return nil
}

func (s *Service) authorizePaperAsset(ctx context.Context, actor httpx.Actor, parts []string) error {
	paperID := parts[1]
	row, err := s.q.GetPaperOwnerByID(ctx, paperID)
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("记录不存在")
		}
		return err
	}
	if actor.Role != "student" {
		if row.OwnerID != actor.ID {
			return httpx.ErrForbidden("没有权限")
		}
		return nil
	}

	// Students can ONLY read paper-question figures for slots they have visible access to.
	// Raw paper PDFs and full page scans are strictly forbidden for students.
	if len(parts) >= 5 && parts[2] == "questions" && parts[4] == "figures" {
		pqID := parts[3]
		okSub, err := s.q.CanStudentReadPaperQuestionFigure(ctx, sqlcgen.CanStudentReadPaperQuestionFigureParams{
			StudentID:       &actor.ID,
			PaperQuestionID: &pqID,
		})
		if err != nil {
			return err
		}
		if okSub {
			return nil
		}
		okM, err := s.q.CanStudentReadPaperQuestionViaMistake(ctx, sqlcgen.CanStudentReadPaperQuestionViaMistakeParams{
			OwnerID:         actor.ID,
			PaperQuestionID: &pqID,
		})
		if err != nil {
			return err
		}
		if okM {
			return nil
		}
	}
	return httpx.ErrForbidden("没有权限")
}

func (s *Service) authorizeSubmissionAsset(ctx context.Context, actor httpx.Actor, subID, key string) error {
	row, err := s.q.GetSubmissionAuthByID(ctx, subID)
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("记录不存在")
		}
		return err
	}
	if actor.Role != "student" {
		if row.BatchOwnerID != actor.ID {
			return httpx.ErrForbidden("没有权限")
		}
		return nil
	}
	if row.StudentID == nil || *row.StudentID != actor.ID {
		return httpx.ErrForbidden("没有权限")
	}
	// Graded export PDFs require batch published (and returned for online assignments).
	lower := strings.ToLower(key)
	if strings.Contains(lower, "export") || strings.Contains(lower, "annotated") {
		if !row.BatchPublished || (row.IsOnlineBatch && !row.IsReturned) {
			return httpx.ErrForbidden("没有权限")
		}
	}
	return nil
}

func (s *Service) authorizeAssignmentAsset(ctx context.Context, actor httpx.Actor, assignmentID string) error {
	row, err := s.q.GetAssignmentAuthByID(ctx, assignmentID)
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("记录不存在")
		}
		return err
	}
	if actor.Role != "student" {
		if row.OwnerID != actor.ID {
			return httpx.ErrForbidden("没有权限")
		}
		return nil
	}
	enrolled, err := s.q.IsStudentEnrolledInClass(ctx, sqlcgen.IsStudentEnrolledInClassParams{
		ClassID:   row.ClassID,
		StudentID: actor.ID,
	})
	if err != nil {
		return err
	}
	if !enrolled {
		return httpx.ErrForbidden("没有权限")
	}
	return nil
}

func (s *Service) authorizeMistakeAsset(ctx context.Context, actor httpx.Actor, mistakeID string) error {
	row, err := s.q.GetMistakeAuthByID(ctx, mistakeID)
	if err != nil {
		if db.IsNotFound(err) {
			return httpx.ErrNotFound("记录不存在")
		}
		return err
	}
	if row.OwnerID != actor.ID {
		return httpx.ErrForbidden("没有权限")
	}
	if actor.Role != "student" {
		return nil
	}
	// Standalone student mistake (no linked question_result_id and no history_result_ids) is always readable.
	var hist []string
	if len(row.HistoryResultIds) > 0 {
		_ = json.Unmarshal(row.HistoryResultIds, &hist)
	}
	if row.QuestionResultID == nil && len(hist) == 0 {
		return nil
	}
	if row.QuestionID != nil && *row.QuestionID != "" {
		ok, err := s.q.CanStudentReadQuestionViaMistake(ctx, sqlcgen.CanStudentReadQuestionViaMistakeParams{
			OwnerID:    actor.ID,
			QuestionID: row.QuestionID,
		})
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
	}
	if row.PaperQuestionID != nil && *row.PaperQuestionID != "" {
		ok, err := s.q.CanStudentReadPaperQuestionViaMistake(ctx, sqlcgen.CanStudentReadPaperQuestionViaMistakeParams{
			OwnerID:         actor.ID,
			PaperQuestionID: row.PaperQuestionID,
		})
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
	}
	return httpx.ErrForbidden("没有权限")
}
