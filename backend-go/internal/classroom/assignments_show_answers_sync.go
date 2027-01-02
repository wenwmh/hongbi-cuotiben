package classroom

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

// syncReturnedAssignmentShowAnswersTx re-syncs student mistakes for all state == 'returned'
// submissions of an online assignment when the teacher toggles showAnswers via PATCH /api/assignments/{id}.
// Caller must already hold LockBatchByID(liveBatch.ID) (#2) and LockAssignmentByID(asgnID) (#6).
// Locks downstream tables in strict global order: submissions(#7) -> assignment_submissions(#8) -> users(#12) -> mistakes(#13).
func (s *Service) syncReturnedAssignmentShowAnswersTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	liveBatch sqlcgen.LockBatchByIDRow,
	asgnID string,
	embedByStu map[string]studentEmbedDecision,
	defEmbed studentEmbedDecision,
	stamp time.Time,
	retiredFig, retiredCorr *[]string,
) error {
	allAs, err := qtx.ListAssignmentSubmissionsByAssignment(ctx, asgnID)
	if err != nil {
		return err
	}
	var subIDsToLock, asIDsToLock, userIDsToLock []string
	for _, as := range allAs {
		if as.State != "returned" || as.SubmissionID == nil || *as.SubmissionID == "" {
			continue
		}
		asIDsToLock = append(asIDsToLock, as.ID)
		userIDsToLock = append(userIDsToLock, as.StudentID)
		subIDsToLock = append(subIDsToLock, *as.SubmissionID)
	}
	if len(asIDsToLock) == 0 {
		return nil
	}

	lockedSubByID := make(map[string]sqlcgen.LockSubmissionByIDRow, len(subIDsToLock))
	for _, subID := range uniqueStrings(subIDsToLock) {
		ls, lErr := qtx.LockSubmissionByID(ctx, subID)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				continue
			}
			return lErr
		}
		lockedSubByID[ls.ID] = ls
	}
	var returnedList []sqlcgen.AssignmentSubmission
	lockedStuSet := make(map[string]bool, len(userIDsToLock))
	for _, asID := range uniqueStrings(asIDsToLock) {
		las, lErr := qtx.LockAssignmentSubmissionByID(ctx, asID)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				continue
			}
			return lErr
		}
		if las.State == "returned" && las.SubmissionID != nil && *las.SubmissionID != "" {
			returnedList = append(returnedList, las)
			lockedStuSet[las.StudentID] = true
		}
	}
	if len(returnedList) == 0 {
		return nil
	}
	for _, uid := range uniqueStrings(userIDsToLock) {
		if lockedStuSet[uid] {
			if _, lErr := qtx.LockUserByID(ctx, uid); lErr != nil && !db.IsNotFound(lErr) {
				return lErr
			}
		}
	}

	batchHasFormal := false
	pqByID := make(map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow)
	var basePoolQIDs []string
	if liveBatch.PaperID != nil && *liveBatch.PaperID != "" {
		p, pErr := qtx.GetPaperByID(ctx, *liveBatch.PaperID)
		if pErr != nil && !db.IsNotFound(pErr) {
			return pErr
		}
		if pErr == nil {
			batchHasFormal = !isAutoDraftPaper(p.SourceKind, p.SourceFiles)
		}
		pqs, pqErr := qtx.ListPaperQuestionsLiteByPaper(ctx, *liveBatch.PaperID)
		if pqErr != nil {
			return pqErr
		}
		for _, pq := range pqs {
			if pq.OwnerID == liveBatch.OwnerID {
				pqByID[pq.ID] = sqlcgen.ListPaperQuestionsLiteByIDsRow(pq)
				if pq.QuestionID != "" {
					basePoolQIDs = append(basePoolQIDs, pq.QuestionID)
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

	for _, liveAs := range returnedList {
		liveSub, hasSub := lockedSubByID[*liveAs.SubmissionID]
		if !hasSub || liveSub.Status != "done" {
			continue
		}
		qrs, qErr := qtx.ListQuestionResultsBySubmission(ctx, liveSub.ID)
		if qErr != nil {
			return qErr
		}
		poolQIDs := append([]string(nil), basePoolQIDs...)
		var qrIDs []string
		for _, qr := range qrs {
			qrIDs = append(qrIDs, qr.ID)
			if qr.QuestionID != nil && *qr.QuestionID != "" {
				poolQIDs = append(poolQIDs, *qr.QuestionID)
			}
		}
		poolByID := make(map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow)
		if uq := uniqueStrings(poolQIDs); len(uq) > 0 {
			pRows, pErr := qtx.ListPoolQuestionsLiteByIDs(ctx, uq)
			if pErr != nil {
				return pErr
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
				return tErr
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
		stuEmbed, ok := embedByStu[liveAs.StudentID]
		if !ok {
			stuEmbed = defEmbed
		}
		var mistakeIDsToIndex []string
		for _, qr := range qrs {
			var tmPtr *sqlcgen.GetMistakeLiteByIDRow
			if tm, exists := tmByQR[qr.ID]; exists {
				tmCopy := tm
				tmPtr = &tmCopy
			}
			mID, needsIndex, sErr := syncStudentMistakeOnReturnTx(ctx, qtx, syncMistakeParams{
				StudentID: liveAs.StudentID, Batch: liveBatch, BatchHasFormal: batchHasFormal,
				QR: qr, PQByID: pqByID, PoolByID: poolByID, DraftByNo: draftByNo,
				TeacherMistake: tmPtr, AutoLocalEmbed: stuEmbed.autoLocal, EmbeddingOff: stuEmbed.embeddingOff,
				Stamp: stamp, RetiredFigureKeys: retiredFig, RetiredCorrImgKeys: retiredCorr,
			})
			if sErr != nil {
				return sErr
			}
			if mID != "" && needsIndex {
				mistakeIDsToIndex = append(mistakeIDsToIndex, mID)
			}
		}
		if len(mistakeIDsToIndex) > 0 {
			if err := s.enqueueIndexMistakeVectorsTx(ctx, tx, mistakeIDsToIndex, liveAs.StudentID); err != nil {
				return err
			}
		}
	}
	return nil
}
