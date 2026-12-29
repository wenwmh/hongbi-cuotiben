package classroom

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

// assignmentFile keeps the upload digest private to assignment_submissions.
// SourceAsset remains the public wire format and the grading source format.
type assignmentFile struct {
	SourceAsset
	OrderConfirmed bool   `json:"orderConfirmed,omitempty"`
	Digest         string `json:"sha256,omitempty"`
}

type gradeAssignmentRequest struct {
	AllowDuplicates bool           `json:"allowDuplicates"`
	StudentIDs      optStringSlice `json:"studentIds"`
}

type gradeTxOutcome struct {
	queuedIDs    []string
	skipped      []ActionSkipEntry
	obsoleteKeys []string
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
	if body.StudentIDs.Set {
		if len(body.StudentIDs.Value) < 1 || len(body.StudentIDs.Value) > 200 {
			return errBadRequest("数据校验失败")
		}
		for _, sid := range body.StudentIDs.Value {
			if !validIDRe.MatchString(sid) {
				return errBadRequest("数据校验失败")
			}
		}
	}
	body.AllowDuplicates = body.AllowDuplicates || r.URL.Query().Get("allowDuplicates") == "true"

	limitTaken := false
	out, err := withTxRetry(r.Context(), func() (gradeTxOutcome, error) {
		return s.gradeAssignmentInTx(r.Context(), actor, asgn, body, &limitTaken)
	})
	if err != nil {
		return err
	}
	if s.store != nil {
		for _, k := range uniqueStrings(out.obsoleteKeys) {
			_ = s.store.Delete(context.Background(), k)
		}
	}
	s.bridge.WriteJSON(w, http.StatusOK, GradeAssignmentResult{QueuedIDs: out.queuedIDs, Skipped: out.skipped})
	return nil
}

func (s *Service) gradeAssignmentInTx(ctx context.Context, actor Actor, asgn sqlcgen.Assignment, body gradeAssignmentRequest, limitTaken *bool) (gradeTxOutcome, error) {
	var res gradeTxOutcome
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return res, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	liveBatch, err := qtx.LockBatchByID(ctx, asgn.BatchID)
	if err != nil {
		if db.IsNotFound(err) {
			return res, errNotFound("记录不存在")
		}
		return res, err
	}
	liveAsgn, err := qtx.LockAssignmentByID(ctx, asgn.ID)
	if err != nil {
		if db.IsNotFound(err) {
			return res, errNotFound("记录不存在")
		}
		return res, err
	}
	if err := checkOwner(actor, liveAsgn.OwnerID); err != nil {
		return res, err
	}

	allAs, err := qtx.ListAssignmentSubmissionsByAssignment(ctx, liveAsgn.ID)
	if err != nil {
		return res, err
	}
	allSubs, err := qtx.ListSubmissionsByBatch(ctx, liveBatch.ID)
	if err != nil {
		return res, err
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
	if body.StudentIDs.Set {
		targetStudentIDs = uniqueStrings(body.StudentIDs.Value)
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
		ls, lErr := qtx.LockSubmissionByID(ctx, subID)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				continue
			}
			return res, lErr
		}
		lockedSubByID[ls.ID] = ls
	}
	lockedAsByStu := make(map[string]sqlcgen.AssignmentSubmission)
	for _, asID := range uniqueStrings(asIDsToLock) {
		las, lErr := qtx.LockAssignmentSubmissionByID(ctx, asID)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				continue
			}
			return res, lErr
		}
		lockedAsByStu[las.StudentID] = las
	}

	var queued []sqlcgen.ListSubmissionsByBatchRow
	var ids []string
	res.queuedIDs = []string{}
	res.skipped = []ActionSkipEntry{}

	for _, sid := range targetStudentIDs {
		liveAs, ok := lockedAsByStu[sid]
		if !ok {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该学生尚未提交作业"})
			continue
		}
		var asFiles []assignmentFile
		if err := json.Unmarshal(liveAs.Files, &asFiles); err != nil {
			return res, err
		}
		// Never expose private upload hashes in submissions.source_files.
		for i := range asFiles {
			asFiles[i].SHA256 = asFiles[i].Digest
			asFiles[i].Digest = ""
		}
		if len(asFiles) == 0 {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该学生提交文件为空"})
			continue
		}
		if liveAs.State == "returned" {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷已发还，不可重复送批"})
			continue
		}
		var liveSub *sqlcgen.LockSubmissionByIDRow
		if liveAs.SubmissionID != nil {
			if ls, exists := lockedSubByID[*liveAs.SubmissionID]; exists {
				liveSub = &ls
			}
		}
		if liveSub != nil && (liveSub.Status == "queued" || liveSub.Status == "grading") {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷正在批改中，请勿重复送批"})
			continue
		}
		if liveSub != nil {
			hasRegrade, rErr := qtx.HasRegradingQuestionResult(ctx, liveSub.ID)
			if rErr != nil {
				return res, rErr
			}
			if hasRegrade {
				res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷存在题目正在重批中，请稍候"})
				continue
			}
		}

		label := sid
		stuUser, uErr := qtx.GetUserByID(ctx, sid)
		if uErr != nil && !db.IsNotFound(uErr) {
			return res, uErr
		}
		if uErr == nil && stuUser.Username != "" {
			label = firstNonEmpty(stuUser.DisplayName, stuUser.Username)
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
					res.obsoleteKeys = append(res.obsoleteKeys, oldF.Key)
				}
			}
			if liveSub.ExportKey != nil {
				res.obsoleteKeys = append(res.obsoleteKeys, *liveSub.ExportKey)
			}
			if liveSub.ExportDetailedKey != nil {
				res.obsoleteKeys = append(res.obsoleteKeys, *liveSub.ExportDetailedKey)
			}
			upd, uErr := qtx.UpdateSubmissionForGrade(ctx, sqlcgen.UpdateSubmissionForGradeParams{
				ID: liveSub.ID, Label: label, SourceFiles: mustJSON(asFiles), GradingRunID: &runID, UpdatedAt: ts,
			})
			if uErr != nil {
				return res, uErr
			}
			nextSub = sqlcgen.ListSubmissionsByBatchRow(upd)
		} else {
			sidCopy := sid
			ins, iErr := qtx.InsertSubmission(ctx, sqlcgen.InsertSubmissionParams{
				ID: uuid.NewString(), BatchID: liveBatch.ID, StudentID: &sidCopy,
				Label: label, SourceFiles: mustJSON(asFiles), GradingRunID: &runID, CreatedAt: ts,
			})
			if iErr != nil {
				return res, iErr
			}
			nextSub = sqlcgen.ListSubmissionsByBatchRow(ins)
		}

		isLate, lErr := readAssignmentSubmissionIsLate(ctx, tx, liveAs.ID)
		if lErr != nil {
			return res, lErr
		}
		if err := setSubmissionIsLate(ctx, tx, nextSub.ID, isLate); err != nil {
			return res, err
		}

		subIDCopy := nextSub.ID
		if _, err := qtx.UpsertAssignmentSubmission(ctx, sqlcgen.UpsertAssignmentSubmissionParams{
			ID: liveAs.ID, AssignmentID: liveAs.AssignmentID, StudentID: liveAs.StudentID,
			SubmissionID: &subIDCopy, Files: liveAs.Files, Note: liveAs.Note, Revision: liveAs.Revision,
			State: "grading", TeacherNote: liveAs.TeacherNote, SubmittedAt: liveAs.SubmittedAt,
			ReturnedAt: liveAs.ReturnedAt, UpdatedAt: ts,
		}); err != nil {
			return res, err
		}
		if err := s.saveAssignmentHashes(ctx, tx, liveBatch.ID, nextSub.ID, asFiles); err != nil {
			return res, err
		}
		queued = append(queued, nextSub)
		ids = append(ids, nextSub.ID)
		res.queuedIDs = append(res.queuedIDs, sid)
	}

	if !body.AllowDuplicates {
		message, err := grading.DuplicateWarning(ctx, tx, liveBatch.ID, ids)
		if err != nil {
			return res, err
		}
		if message != "" {
			return res, errConflict(message)
		}
	}
	if len(queued) > 0 && !*limitTaken {
		if err := s.bridge.TakeAILimit(actor.ID); err != nil {
			return res, err
		}
		*limitTaken = true
	}
	for _, nextSub := range queued {
		if err := s.enqueueGradeSubmissionTx(ctx, tx, nextSub.ID, liveBatch.ID, *nextSub.GradingRunID); err != nil {
			return res, err
		}
		if err := publishSubmissionEventTx(ctx, tx, nextSub); err != nil {
			return res, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return res, err
	}
	return res, nil
}

func (s *Service) saveAssignmentHashes(ctx context.Context, tx pgx.Tx, batchID, subID string, files []assignmentFile) error {
	if _, err := tx.Exec(ctx, `DELETE FROM submission_asset_hashes WHERE submission_id=$1`, subID); err != nil {
		return err
	}
	for i, file := range files {
		if file.SHA256 == "" {
			// Existing assignments predate digest storage.
			if s.store == nil {
				return errConflict("存储服务未配置，无法核对原卷")
			}
			data, err := s.store.Get(ctx, file.Key, assets.MaxTotalUploadBytes)
			if err != nil {
				return err
			}
			file.SHA256 = fmt.Sprintf("%x", sha256.Sum256(data))
		}
		if _, err := tx.Exec(ctx, `INSERT INTO submission_asset_hashes
			(batch_id, submission_id, page_index, sha256, asset_key, created_at)
			VALUES ($1,$2,$3,$4,$5,$6)`, batchID, subID, i+1, file.SHA256, file.Key, s.now()); err != nil {
			return err
		}
	}
	return nil
}
