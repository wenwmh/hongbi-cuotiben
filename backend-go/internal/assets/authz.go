package assets

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// AuthorizeRead enforces strict three-role (admin / owner teacher / authorized student)
// access control on storage asset keys, preventing cross-tenant access and withdrawn-batch leaks.
func (s *Service) AuthorizeRead(ctx context.Context, actor Actor, key string) error {
	if err := storage.ValidateKey(key); err != nil {
		if strings.HasPrefix(key, "assignments/") {
			return ErrForbidden("没有权限")
		}
		return ErrBadRequest("无效的资源路径")
	}
	if actor.Role == "admin" {
		return nil
	}

	parts := strings.Split(key, "/")
	if len(parts) < 2 {
		return ErrForbidden("没有权限")
	}

	switch parts[0] {
	case "uploads":
		if parts[1] == actor.ID {
			return nil
		}
		return ErrForbidden("没有权限")

	case "questions":
		return s.authorizeQuestionAsset(ctx, actor, parts[1], key)

	case "papers":
		return s.authorizePaperAsset(ctx, actor, parts, key)

	case "submissions":
		return s.authorizeSubmissionAsset(ctx, actor, parts[1], key)

	case "assignments":
		return s.authorizeAssignmentAsset(ctx, actor, parts)

	case "mistakes":
		return s.authorizeMistakeAsset(ctx, actor, parts[1], key)

	default:
		dp, err := s.q.FindDocumentPageOwnerByKey(ctx, key)
		if err != nil {
			if db.IsNotFound(err) {
				return ErrForbidden("没有权限")
			}
			return err
		}
		if dp.OwnerType == "paper" {
			return s.authorizePaperAsset(ctx, actor, []string{"papers", dp.OwnerID, "pages"}, key)
		}
		if dp.OwnerType == "submission" {
			return s.authorizeSubmissionAsset(ctx, actor, dp.OwnerID, key)
		}
		return ErrForbidden("没有权限")
	}
}

func (s *Service) authorizeQuestionAsset(ctx context.Context, actor Actor, questionID, key string) error {
	row, err := s.q.GetQuestionOwnerByID(ctx, questionID)
	if err != nil {
		if db.IsNotFound(err) {
			return ErrNotFound("记录不存在")
		}
		return err
	}
	if actor.Role != "student" {
		if row.OwnerID != actor.ID {
			return ErrForbidden("没有权限")
		}
		return nil
	}
	// Student access MUST verify the exact requested key is currently referenced on the pool question
	// (rejecting withdrawn paper_questions recrops stored under questions/{qid}/figures/*).
	if figurepolicy.VectorOnly(row.FigureKind) || !entityReferencesKey(row.FigureImageKey, row.StructuredOptions, row.Parts, key) {
		return ErrForbidden("没有权限")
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
		return ErrForbidden("没有权限")
	}
	return nil
}

func (s *Service) authorizePaperAsset(ctx context.Context, actor Actor, parts []string, key string) error {
	paperID := parts[1]
	row, err := s.q.GetPaperOwnerByID(ctx, paperID)
	if err != nil {
		if db.IsNotFound(err) {
			// A surviving question can retain a crop from a deleted paper.
			// Match the exact current evidence key, never the whole prefix.
			if actor.Role == "teacher" {
				var owned bool
				if err := s.pool.QueryRow(ctx, `SELECT EXISTS (
                    SELECT FROM questions q WHERE q.owner_id=$1 AND
                    (q.evidence_image_key=$2 OR EXISTS (
                        SELECT FROM jsonb_each_text(q.panel_evidence) e WHERE e.value=$2
                    )))`, actor.ID, key).Scan(&owned); err != nil {
					return err
				}
				if owned {
					return nil
				}
			}
			return ErrNotFound("记录不存在")
		}
		return err
	}
	if actor.Role != "student" {
		if row.OwnerID != actor.ID {
			return ErrForbidden("没有权限")
		}
		return nil
	}

	// Students can ONLY read paper-question figures for slots belonging to this paper whose
	// current authoritative fields reference the exact requested key.
	if len(parts) >= 5 && parts[2] == "questions" && parts[4] == "figures" {
		pqID := parts[3]
		pq, pqErr := s.q.GetPaperQuestionAuthByID(ctx, pqID)
		if pqErr != nil {
			if db.IsNotFound(pqErr) {
				return ErrForbidden("没有权限")
			}
			return pqErr
		}
		if figurepolicy.VectorOnly(pq.FigureKind) || pq.PaperID != paperID || !entityReferencesKey(pq.FigureImageKey, pq.StructuredOptions, pq.Parts, key) {
			return ErrForbidden("没有权限")
		}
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
	return ErrForbidden("没有权限")
}

func (s *Service) authorizeSubmissionAsset(ctx context.Context, actor Actor, subID, key string) error {
	row, err := s.q.GetSubmissionAuthByID(ctx, subID)
	if err != nil {
		if db.IsNotFound(err) {
			return ErrNotFound("记录不存在")
		}
		return err
	}
	if actor.Role != "student" {
		if row.BatchOwnerID != actor.ID {
			return ErrForbidden("没有权限")
		}
		return nil
	}
	if row.StudentID == nil || *row.StudentID != actor.ID {
		return ErrForbidden("没有权限")
	}
	if !row.CurrentMember || (row.IsOnlineBatch && !row.IsEnrolled) {
		return ErrForbidden("没有权限")
	}

	// Student's own original uploaded online-assignment files remain readable while enrolled.
	if row.IsOnlineBatch && isStudentOriginalSubmissionSource(row.SourceFiles, key) {
		return nil
	}

	// All derived/teacher-scanned submission files (slices/, pages/, scans, exports, annotated)
	// strictly require the batch to be published (and returned for online assignments).
	if !row.BatchPublished || !row.BatchShowAnswers || (row.IsOnlineBatch && !row.IsReturned) {
		return ErrForbidden("没有权限")
	}
	return nil
}

func (s *Service) authorizeAssignmentAsset(ctx context.Context, actor Actor, parts []string) error {
	if len(parts) < 2 {
		return ErrForbidden("没有权限")
	}
	row, err := s.q.GetAssignmentAuthByID(ctx, parts[1])
	if err != nil {
		if db.IsNotFound(err) {
			return ErrNotFound("记录不存在")
		}
		return err
	}
	if actor.Role != "student" {
		if row.OwnerID != actor.ID {
			return ErrForbidden("没有权限")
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
		return ErrForbidden("没有权限")
	}
	if len(parts) >= 3 && parts[2] == "attachments" {
		return nil
	}
	if len(parts) >= 4 && parts[2] == "students" && parts[3] == actor.ID {
		return nil
	}
	return ErrForbidden("没有权限")
}

func (s *Service) authorizeMistakeAsset(ctx context.Context, actor Actor, mistakeID, key string) error {
	row, err := s.q.GetMistakeAuthByID(ctx, mistakeID)
	if err != nil {
		if db.IsNotFound(err) {
			return ErrNotFound("记录不存在")
		}
		return err
	}
	if row.OwnerID != actor.ID {
		return ErrForbidden("没有权限")
	}
	if actor.Role != "student" {
		return nil
	}

	// Strictly evaluate THIS mistake's own attempts — never fall back across other mistakes via question_id.
	var hist []string
	if len(row.HistoryResultIds) > 0 {
		_ = json.Unmarshal(row.HistoryResultIds, &hist)
	}
	orderedIDs := make([]string, 0, len(hist)+1)
	seen := make(map[string]struct{}, len(hist)+1)
	if row.QuestionResultID != nil && strings.TrimSpace(*row.QuestionResultID) != "" {
		id := strings.TrimSpace(*row.QuestionResultID)
		orderedIDs = append(orderedIDs, id)
		seen[id] = struct{}{}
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
		return nil
	}

	attempts, err := s.q.ListMistakeOwnAttempts(ctx, orderedIDs)
	if err != nil {
		return err
	}
	if len(attempts) == 0 {
		return nil
	}

	attemptByID := make(map[string]sqlcgen.ListMistakeOwnAttemptsRow, len(attempts))
	for _, a := range attempts {
		if a.StudentID == nil || *a.StudentID != actor.ID {
			return ErrForbidden("没有权限")
		}
		attemptByID[a.ResultID] = a
	}

	var visible *sqlcgen.ListMistakeOwnAttemptsRow
	for _, rid := range orderedIDs {
		a, ok := attemptByID[rid]
		if !ok {
			continue
		}
		if !a.CurrentMember || !a.BatchShowAnswers || !a.BatchPublished {
			continue
		}
		if a.IsOnlineBatch && (!a.IsReturned || !a.IsEnrolled) {
			continue
		}
		aCopy := a
		visible = &aCopy
		break
	}
	if visible == nil {
		return ErrForbidden("没有权限")
	}

	// If the requested key is the mistake's cached figure_image_key, it may belong to a withdrawn
	// latest attempt — only allow when the latest/current attempt itself is visible.
	if row.FigureImageKey != nil && strings.TrimSpace(*row.FigureImageKey) == key {
		currentID := orderedIDs[0]
		if visible.ResultID != currentID {
			return ErrForbidden("没有权限")
		}
	}
	return nil
}

type optionKeyRef struct {
	FigureImageKey *string `json:"figureImageKey"`
}

type partKeyRef struct {
	FigureKind        string         `json:"figureKind"`
	FigureImageKey    *string        `json:"figureImageKey"`
	StructuredOptions []optionKeyRef `json:"structuredOptions"`
}

func entityReferencesKey(figureImageKey *string, structuredOptsRaw, partsRaw []byte, targetKey string) bool {
	if figureImageKey != nil && strings.TrimSpace(*figureImageKey) == targetKey {
		return true
	}
	if len(structuredOptsRaw) > 0 {
		var opts []optionKeyRef
		if json.Unmarshal(structuredOptsRaw, &opts) == nil {
			for _, o := range opts {
				if o.FigureImageKey != nil && strings.TrimSpace(*o.FigureImageKey) == targetKey {
					return true
				}
			}
		}
	}
	if len(partsRaw) > 0 {
		var parts []partKeyRef
		if json.Unmarshal(partsRaw, &parts) == nil {
			for _, p := range parts {
				if figurepolicy.VectorOnly(p.FigureKind) {
					continue
				}
				if p.FigureImageKey != nil && strings.TrimSpace(*p.FigureImageKey) == targetKey {
					return true
				}
				for _, o := range p.StructuredOptions {
					if o.FigureImageKey != nil && strings.TrimSpace(*o.FigureImageKey) == targetKey {
						return true
					}
				}
			}
		}
	}
	return false
}

func isStudentOriginalSubmissionSource(sourceFilesRaw []byte, key string) bool {
	lower := strings.ToLower(key)
	if strings.Contains(lower, "/slices/") || strings.Contains(lower, "/pages/") ||
		strings.Contains(lower, "export") || strings.Contains(lower, "annotated") {
		return false
	}
	if len(sourceFilesRaw) == 0 {
		return false
	}
	var files []struct {
		Key string `json:"key"`
	}
	if err := json.Unmarshal(sourceFilesRaw, &files); err != nil {
		return false
	}
	for _, f := range files {
		if strings.TrimSpace(f.Key) == key {
			return true
		}
	}
	return false
}
