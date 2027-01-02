package classroom

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/qno"
)

type returnTxOutcome struct {
	returnedIDs       []string
	skipped           []ActionSkipEntry
	returnedResultIDs []string
	retiredFig        []string
	retiredCorr       []string
}

// returnAssignmentInTx sets batch.published=true, assignment_submissions.state='returned',
// deduplicates/merges student personal mistakes, and atomically enqueues index_vectors via InsertTx.
// Global lock order: batches(2) -> assignments(6) -> submissions(7, asc) -> assignment_submissions(8, asc) -> users(12, asc) -> mistakes(13, asc).
func (s *Service) returnAssignmentInTx(
	ctx context.Context,
	actor Actor,
	asgn sqlcgen.Assignment,
	body returnAssignmentRequest,
	embedByStu map[string]studentEmbedDecision,
	defEmbed studentEmbedDecision,
) (returnTxOutcome, error) {
	var res returnTxOutcome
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
	asByStu := make(map[string]sqlcgen.AssignmentSubmission, len(allAs))
	for _, as := range allAs {
		asByStu[as.StudentID] = as
	}

	var targetStudentIDs []string
	if body.StudentIDs.Set {
		targetStudentIDs = uniqueStrings(body.StudentIDs.Value)
	} else {
		for _, as := range allAs {
			if as.State != "returned" {
				targetStudentIDs = append(targetStudentIDs, as.StudentID)
			}
		}
		targetStudentIDs = uniqueStrings(targetStudentIDs)
	}

	batchHasFormal := false
	pqByID := make(map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow)
	var allPoolQIDs []string
	if liveBatch.PaperID != nil && *liveBatch.PaperID != "" {
		p, pErr := qtx.GetPaperByID(ctx, *liveBatch.PaperID)
		if pErr != nil && !db.IsNotFound(pErr) {
			return res, pErr
		}
		if pErr == nil {
			batchHasFormal = !isAutoDraftPaper(p.SourceKind, p.SourceFiles)
		}
		pqs, pqErr := qtx.ListPaperQuestionsLiteByPaper(ctx, *liveBatch.PaperID)
		if pqErr != nil {
			return res, pqErr
		}
		for _, pq := range pqs {
			if pq.OwnerID == liveBatch.OwnerID {
				pqByID[pq.ID] = sqlcgen.ListPaperQuestionsLiteByIDsRow(pq)
				if pq.QuestionID != "" {
					allPoolQIDs = append(allPoolQIDs, pq.QuestionID)
				}
			}
		}
	}
	draftByNo := make(map[string]draftStandardQ)
	if ds := parseDraftStandard(liveBatch.DraftStandard); ds != nil && ds.Status == "ready" {
		for _, dq := range ds.Questions {
			draftByNo[normalizeQuestionNo(dq.No)] = dq
		}
	}

	// Lock submissions (7) -> assignment_submissions (8) -> users (12), each sorted COLLATE "C" ASC!
	var subIDsToLock, asIDsToLock, userIDsToLock []string
	for _, sid := range targetStudentIDs {
		if as, ok := asByStu[sid]; ok {
			asIDsToLock = append(asIDsToLock, as.ID)
			userIDsToLock = append(userIDsToLock, sid)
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
	for _, uid := range uniqueStrings(userIDsToLock) {
		if _, ok := lockedAsByStu[uid]; ok {
			if _, lErr := qtx.LockUserByID(ctx, uid); lErr != nil && !db.IsNotFound(lErr) {
				return res, lErr
			}
		}
	}

	// Pre-load question results and pre-lock all candidate student mistakes in id COLLATE "C" ASC order
	// before entering the per-student return loop to prevent 40P01 deadlocks with concurrent edits.
	qrsBySub := make(map[string][]sqlcgen.ListQuestionResultsBySubmissionRow, len(targetStudentIDs))
	var prelockStuIDs []string
	for _, sid := range targetStudentIDs {
		liveAs, ok := lockedAsByStu[sid]
		if !ok || liveAs.SubmissionID == nil || *liveAs.SubmissionID == "" || (liveAs.State != "graded" && liveAs.State != "returned") {
			continue
		}
		liveSub, hasSub := lockedSubByID[*liveAs.SubmissionID]
		if !hasSub || liveSub.Status != "done" {
			continue
		}
		qrs, qErr := qtx.ListQuestionResultsBySubmission(ctx, liveSub.ID)
		if qErr != nil {
			return res, qErr
		}
		qrsBySub[liveSub.ID] = qrs
		prelockStuIDs = append(prelockStuIDs, sid)
	}
	if err := prelockStudentMistakesForSyncTx(ctx, tx, qtx, prelockStuIDs, qrsBySub, pqByID); err != nil {
		return res, err
	}

	res.returnedIDs = []string{}
	res.skipped = []ActionSkipEntry{}

	for _, sid := range targetStudentIDs {
		liveAs, ok := lockedAsByStu[sid]
		if !ok {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该学生尚未提交作业"})
			continue
		}
		if liveAs.SubmissionID == nil || *liveAs.SubmissionID == "" {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷尚未送批，无法发还"})
			continue
		}
		if liveAs.State != "graded" && liveAs.State != "returned" {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷当前版本尚未完成批改，请先送批"})
			continue
		}
		liveSub, hasSub := lockedSubByID[*liveAs.SubmissionID]
		if !hasSub || liveSub.Status != "done" {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷尚未完成批改，暂不可发还"})
			continue
		}

		qrs, ok := qrsBySub[liveSub.ID]
		if !ok {
			var qErr error
			qrs, qErr = qtx.ListQuestionResultsBySubmission(ctx, liveSub.ID)
			if qErr != nil {
				return res, qErr
			}
		}
		hasRegrading := false
		reviewCnt := int(liveSub.NeedsReviewCount)
		actualReview := 0
		var qrIDs []string
		for _, qr := range qrs {
			if qno.IsPlaceholderQuestionNo(qr.QuestionNo) {
				return res, errConflict("该答卷仍存在未识别的占位题号，请先核清后再发还")
			}
			qrIDs = append(qrIDs, qr.ID)
			if qr.QuestionID != nil && *qr.QuestionID != "" {
				allPoolQIDs = append(allPoolQIDs, *qr.QuestionID)
			}
			if qr.Status == "regrading" {
				hasRegrading = true
			}
			if qr.Status != "ok" || qr.Score == nil || qr.Verdict == "review" {
				actualReview++
			}
		}
		var dbPendingCnt, anomalyCnt int
		_ = tx.QueryRow(ctx, `
			SELECT count(*)::int FROM question_results
			WHERE submission_id = $1
			  AND (status <> 'ok' OR score IS NULL OR verdict = 'review' OR review_hold IS NOT NULL OR recheck->>'status' = 'pending')`,
			liveSub.ID,
		).Scan(&dbPendingCnt)
		_ = tx.QueryRow(ctx, `
			SELECT CASE WHEN jsonb_typeof(grading_anomalies) = 'array' THEN jsonb_array_length(grading_anomalies) ELSE 0 END
			FROM submissions WHERE id = $1`,
			liveSub.ID,
		).Scan(&anomalyCnt)
		if dbPendingCnt > actualReview {
			actualReview = dbPendingCnt
		}
		if hasRegrading {
			res.skipped = append(res.skipped, ActionSkipEntry{StudentID: sid, Reason: "该答卷存在题目正在重批中，请等待完成后再发还"})
			continue
		}
		if anomalyCnt > 0 {
			res.skipped = append(res.skipped, ActionSkipEntry{
				StudentID: sid,
				Reason:    fmt.Sprintf("该答卷存在 %d 处越界或重复题号异常待核实，请先核清后再发还", anomalyCnt),
			})
			continue
		}
		if actualReview > reviewCnt {
			reviewCnt = actualReview
		}
		if reviewCnt > 0 {
			res.skipped = append(res.skipped, ActionSkipEntry{
				StudentID: sid,
				Reason:    fmt.Sprintf("仍有 %d 道存疑题未核对，请先核清后再发还", reviewCnt),
			})
			continue
		}

		poolByID := make(map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow)
		if uq := uniqueStrings(allPoolQIDs); len(uq) > 0 {
			pRows, pErr := qtx.ListPoolQuestionsLiteByIDs(ctx, uq)
			if pErr != nil {
				return res, pErr
			}
			for _, pq := range pRows {
				if pq.OwnerID == liveBatch.OwnerID {
					poolByID[pq.ID] = pq
				}
			}
		}
		tmByQR := make(map[string]sqlcgen.GetMistakeLiteByIDRow)
		if len(qrIDs) > 0 {
			tms, tErr := qtx.ListMistakesLiteByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesLiteByOwnerAndResultIDsParams{
				OwnerID: liveBatch.OwnerID, Column2: qrIDs,
			})
			if tErr != nil {
				return res, tErr
			}
			for _, tm := range tms {
				row := sqlcgen.GetMistakeLiteByIDRow(tm)
				if rid := deref(row.QuestionResultID); rid != "" {
					tmByQR[rid] = row
				}
				for _, hrid := range parseStringSlice(row.HistoryResultIds) {
					if _, exists := tmByQR[hrid]; !exists {
						tmByQR[hrid] = row
					}
				}
			}
		}

		ts := s.now()
		tNote := liveAs.TeacherNote
		if body.TeacherNote.Set {
			tNote = body.TeacherNote.Value
		}
		if _, err := qtx.UpsertAssignmentSubmission(ctx, sqlcgen.UpsertAssignmentSubmissionParams{
			ID: liveAs.ID, AssignmentID: liveAs.AssignmentID, StudentID: liveAs.StudentID,
			SubmissionID: liveAs.SubmissionID, Files: liveAs.Files, Note: liveAs.Note,
			Revision: liveAs.Revision, State: "returned", TeacherNote: tNote,
			SubmittedAt: liveAs.SubmittedAt, ReturnedAt: &ts, UpdatedAt: ts,
		}); err != nil {
			return res, err
		}

		stuEmbed, ok := embedByStu[sid]
		if !ok {
			stuEmbed = defEmbed
		}
		var mistakeIDsToIndex []string
		for _, qr := range qrs {
			res.returnedResultIDs = append(res.returnedResultIDs, qr.ID)
			var tmPtr *sqlcgen.GetMistakeLiteByIDRow
			if tm, exists := tmByQR[qr.ID]; exists {
				tmCopy := tm
				tmPtr = &tmCopy
			}
			mID, needsIndex, sErr := syncStudentMistakeOnReturnTx(ctx, qtx, syncMistakeParams{
				StudentID: sid, Batch: liveBatch, BatchHasFormal: batchHasFormal,
				QR: qr, PQByID: pqByID, PoolByID: poolByID, DraftByNo: draftByNo,
				TeacherMistake: tmPtr, AutoLocalEmbed: stuEmbed.autoLocal, EmbeddingOff: stuEmbed.embeddingOff,
				Stamp: ts, RetiredFigureKeys: &res.retiredFig, RetiredCorrImgKeys: &res.retiredCorr,
			})
			if sErr != nil {
				return res, sErr
			}
			if mID != "" && needsIndex {
				mistakeIDsToIndex = append(mistakeIDsToIndex, mID)
			}
		}
		if len(mistakeIDsToIndex) > 0 {
			if err := s.enqueueIndexMistakeVectorsTx(ctx, tx, mistakeIDsToIndex, sid); err != nil {
				return res, err
			}
		}
		res.returnedIDs = append(res.returnedIDs, sid)
	}

	if len(res.returnedIDs) > 0 && !liveBatch.Published {
		if err := qtx.SetBatchPublished(ctx, liveBatch.ID); err != nil {
			return res, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return res, err
	}
	return res, nil
}
