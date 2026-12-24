package classroom

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

type gradeAssignmentRequest struct {
	StudentIDs []string `json:"studentIds"`
}

// handleGradeAssignment creates/reuses submissions, sets assignment_submissions.state='grading',
// and atomically enqueues "grade_submission" via River InsertTx.
// Global lock order: batches(2) -> assignments(6) -> submissions(7, asc) -> assignment_submissions(8, asc).
func (s *Service) handleGradeAssignment(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	asgn, err := s.readOwnedAssignment(r.Context(), actor, aid)
	if err != nil {
		return err
	}
	var body gradeAssignmentRequest
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, defaultJSONBodyLimit, &body); err != nil {
		return err
	}
	if body.StudentIDs != nil {
		if len(body.StudentIDs) < 1 || len(body.StudentIDs) > 200 {
			return errBadRequest("数据校验失败")
		}
		for _, sid := range body.StudentIDs {
			if !validIDRe.MatchString(sid) {
				return errBadRequest("数据校验失败")
			}
		}
	}
	if err := s.bridge.TakeAILimit(actor.ID); err != nil {
		return err
	}

	tx, err := s.pool.BeginTx(r.Context(), pgx.TxOptions{})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	qtx := s.q.WithTx(tx)

	liveBatch, err := qtx.LockBatchByID(r.Context(), asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	liveAsgn, err := qtx.LockAssignmentByID(r.Context(), asgn.ID)
	if err != nil {
		if db.IsNotFound(err) {
			return errNotFound("记录不存在")
		}
		return err
	}
	if err := checkOwner(actor, liveAsgn.OwnerID); err != nil {
		return err
	}

	allAs, err := qtx.ListAssignmentSubmissionsByAssignment(r.Context(), liveAsgn.ID)
	if err != nil {
		return err
	}
	allSubs, err := qtx.ListSubmissionsByBatch(r.Context(), liveBatch.ID)
	if err != nil {
		return err
	}
	asByStu := make(map[string]sqlcgen.AssignmentSubmission, len(allAs))
	for _, as := range allAs {
		asByStu[as.StudentID] = as
	}
	subByID := make(map[string]sqlcgen.ListSubmissionsByBatchRow, len(allSubs))
	for _, sub := range allSubs {
		subByID[sub.ID] = sub
	}

	var targetStudentIDs []string
	if body.StudentIDs != nil {
		targetStudentIDs = uniqueStrings(body.StudentIDs)
	} else {
		for _, as := range allAs {
			failedSub := false
			if as.SubmissionID != nil {
				if sub, ok := subByID[*as.SubmissionID]; ok && sub.Status == "failed" {
					failedSub = true
				}
			}
			if as.State == "submitted" || failedSub {
				targetStudentIDs = append(targetStudentIDs, as.StudentID)
			}
		}
		targetStudentIDs = uniqueStrings(targetStudentIDs)
	}

	// Pre-lock existing submissions (7) in COLLATE "C" ASC BEFORE assignment_submissions (8) in COLLATE "C" ASC!
	var subIDsToLock, asIDsToLock []string
	for _, sid := range targetStudentIDs {
		if as, ok := asByStu[sid]; ok {
			asIDsToLock = append(asIDsToLock, as.ID)
			if as.SubmissionID != nil && *as.SubmissionID != "" {
				subIDsToLock = append(subIDsToLock, *as.SubmissionID)
			}
		}
	}
	lockedSubByID := make(map[string]sqlcgen.LockSubmissionByIDRow)
	for _, subID := range uniqueStrings(subIDsToLock) {
		if ls, lErr := qtx.LockSubmissionByID(r.Context(), subID); lErr == nil {
			lockedSubByID[ls.ID] = ls
		}
	}
	lockedAsByStu := make(map[string]sqlcgen.AssignmentSubmission)
	for _, asID := range uniqueStrings(asIDsToLock) {
		if las, lErr := qtx.LockAssignmentSubmissionByID(r.Context(), asID); lErr == nil {
			lockedAsByStu[las.StudentID] = las
		}
	}

	queuedIDs := []string{}
	skipped := []ActionSkipEntry{}
	var obsoleteKeys []string

	for _, sid := range targetStudentIDs {
		liveAs, ok := lockedAsByStu[sid]
		if !ok {
			skipped = append(skipped, ActionSkipEntry{StudentID: sid, Reason: "该学生尚未提交作业"})
			continue
		}
		asFiles := parseSourceAssets(liveAs.Files)
		if len(asFiles) == 0 {
			skipped = append(skipped, ActionSkipEntry{StudentID: sid, Reason: "该学生提交文件为空"})
			continue
		}
		if liveAs.State == "returned" {
			skipped = append(skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷已发还，不可重复送批"})
			continue
		}
		var liveSub *sqlcgen.LockSubmissionByIDRow
		if liveAs.SubmissionID != nil {
			if ls, exists := lockedSubByID[*liveAs.SubmissionID]; exists {
				liveSub = &ls
			}
		}
		if liveSub != nil && (liveSub.Status == "queued" || liveSub.Status == "grading") {
			skipped = append(skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷正在批改中，请勿重复送批"})
			continue
		}
		if liveSub != nil {
			hasRegrade, rErr := qtx.HasRegradingQuestionResult(r.Context(), liveSub.ID)
			if rErr != nil {
				return rErr
			}
			if hasRegrade {
				skipped = append(skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷存在题目正在重批中，请稍候"})
				continue
			}
		}

		label := sid
		if stuUser, uErr := qtx.GetUserByID(r.Context(), sid); uErr == nil && stuUser.Username != "" {
			label = stuUser.Username
		}
		ts := s.now()
		runID := uuid.NewString()
		var nextSub sqlcgen.ListSubmissionsByBatchRow
		if liveSub != nil {
			newKeySet := make(map[string]bool, len(asFiles))
			for _, f := range asFiles {
				newKeySet[f.Key] = true
			}
			for _, oldF := range parseSourceAssets(liveSub.SourceFiles) {
				if !newKeySet[oldF.Key] {
					obsoleteKeys = append(obsoleteKeys, oldF.Key)
				}
			}
			if liveSub.ExportKey != nil {
				obsoleteKeys = append(obsoleteKeys, *liveSub.ExportKey)
			}
			if liveSub.ExportDetailedKey != nil {
				obsoleteKeys = append(obsoleteKeys, *liveSub.ExportDetailedKey)
			}
			upd, uErr := qtx.UpdateSubmissionForGrade(r.Context(), sqlcgen.UpdateSubmissionForGradeParams{
				ID: liveSub.ID, Label: label, SourceFiles: liveAs.Files, GradingRunID: &runID, UpdatedAt: ts,
			})
			if uErr != nil {
				return uErr
			}
			nextSub = sqlcgen.ListSubmissionsByBatchRow(upd)
		} else {
			sidCopy := sid
			ins, iErr := qtx.InsertSubmission(r.Context(), sqlcgen.InsertSubmissionParams{
				ID: uuid.NewString(), BatchID: liveBatch.ID, StudentID: &sidCopy,
				Label: label, SourceFiles: liveAs.Files, GradingRunID: &runID, CreatedAt: ts,
			})
			if iErr != nil {
				return iErr
			}
			nextSub = sqlcgen.ListSubmissionsByBatchRow(ins)
		}

		subIDCopy := nextSub.ID
		if _, err := qtx.UpsertAssignmentSubmission(r.Context(), sqlcgen.UpsertAssignmentSubmissionParams{
			ID: liveAs.ID, AssignmentID: liveAs.AssignmentID, StudentID: liveAs.StudentID,
			SubmissionID: &subIDCopy, Files: liveAs.Files, Note: liveAs.Note, Revision: liveAs.Revision,
			State: "grading", TeacherNote: liveAs.TeacherNote, SubmittedAt: liveAs.SubmittedAt,
			ReturnedAt: liveAs.ReturnedAt, UpdatedAt: ts,
		}); err != nil {
			return err
		}
		if err := s.enqueueGradeSubmissionTx(r.Context(), tx, nextSub.ID, liveBatch.ID, runID); err != nil {
			return err
		}
		if err := publishSubmissionEventTx(r.Context(), tx, nextSub); err != nil {
			return err
		}
		queuedIDs = append(queuedIDs, sid)
	}

	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	if s.store != nil {
		for _, k := range uniqueStrings(obsoleteKeys) {
			_ = s.store.Delete(context.Background(), k)
		}
	}
	s.bridge.WriteJSON(w, http.StatusOK, GradeAssignmentResult{QueuedIDs: queuedIDs, Skipped: skipped})
	return nil
}

type returnAssignmentRequest struct {
	StudentIDs  []string `json:"studentIds"`
	TeacherNote *string  `json:"teacherNote"`
}

func (s *Service) precomputeStudentAutoLocalEmbed(ctx context.Context, studentIDs []string) (map[string]bool, bool) {
	provs, _ := s.q.ListActiveProvidersWithOwner(ctx)
	var users []sqlcgen.ListUsersByIDsRow
	if len(studentIDs) > 0 {
		users, _ = s.q.ListUsersByIDs(ctx, studentIDs)
	}
	eval := func(uid, role string, prefsRaw []byte) bool {
		var p struct {
			EmbeddingMode       string `json:"embeddingMode"`
			EmbeddingProviderID string `json:"embeddingProviderId"`
			ProviderID          string `json:"providerId"`
		}
		_ = json.Unmarshal(prefsRaw, &p)
		mode := firstNonEmpty(p.EmbeddingMode, "auto")
		if mode == "off" || mode == "provider" {
			return false
		}
		if mode == "local" {
			return true
		}
		var visible []sqlcgen.ListActiveProvidersWithOwnerRow
		for _, pr := range provs {
			if (uid != "" && pr.OwnerID == uid) || pr.Shared || role == "admin" {
				visible = append(visible, pr)
			}
		}
		sort.Slice(visible, func(i, j int) bool { return visible[i].CreatedAt.Before(visible[j].CreatedAt) })
		prefID := firstNonEmpty(p.EmbeddingProviderID, p.ProviderID)
		if prefID != "" {
			for _, pr := range visible {
				if pr.ID == prefID {
					return deref(pr.EmbeddingModel) == ""
				}
			}
		}
		for _, pr := range visible {
			if deref(pr.EmbeddingModel) != "" {
				return false
			}
		}
		return true
	}
	out := make(map[string]bool, len(users))
	for _, u := range users {
		out[u.ID] = eval(u.ID, u.Role, u.Prefs)
	}
	return out, eval("", "student", nil)
}

func (s *Service) handleReturnAssignment(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		return err
	}
	aid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		return err
	}
	asgn, err := s.readOwnedAssignment(r.Context(), actor, aid)
	if err != nil {
		return err
	}
	var body returnAssignmentRequest
	if err := s.bridge.DecodeOptionalStrictJSON(w, r, defaultJSONBodyLimit, &body); err != nil {
		return err
	}
	if body.StudentIDs != nil {
		if len(body.StudentIDs) < 1 || len(body.StudentIDs) > 200 {
			return errBadRequest("数据校验失败")
		}
		for _, sid := range body.StudentIDs {
			if !validIDRe.MatchString(sid) {
				return errBadRequest("数据校验失败")
			}
		}
	}
	if body.TeacherNote != nil && !validateSafeText(*body.TeacherNote, 0, 2000) {
		return errBadRequest("数据校验失败")
	}

	preAs, _ := s.q.ListAssignmentSubmissionsByAssignment(r.Context(), asgn.ID)
	var preStuIDs []string
	if body.StudentIDs != nil {
		preStuIDs = uniqueStrings(body.StudentIDs)
	} else {
		for _, as := range preAs {
			if as.State != "returned" {
				preStuIDs = append(preStuIDs, as.StudentID)
			}
		}
		preStuIDs = uniqueStrings(preStuIDs)
	}
	autoLocalByStu, defAutoLocal := s.precomputeStudentAutoLocalEmbed(r.Context(), preStuIDs)

	returnedIDs, skipped, retiredFig, retiredCorr, err := s.returnAssignmentInTx(
		r.Context(), actor, asgn, body, autoLocalByStu, defAutoLocal,
	)
	if err != nil {
		return err
	}
	s.cleanupRetiredFigureKeys(context.Background(), retiredFig)
	if s.store != nil {
		for _, k := range uniqueStrings(retiredCorr) {
			_ = s.store.Delete(context.Background(), k)
		}
	}
	s.bridge.WriteJSON(w, http.StatusOK, ReturnAssignmentResult{ReturnedIDs: returnedIDs, Skipped: skipped})
	return nil
}
