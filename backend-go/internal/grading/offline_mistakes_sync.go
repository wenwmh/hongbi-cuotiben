package grading

import (
	"context"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func loadPaperSlotMapTx(ctx context.Context, q *sqlcgen.Queries, paperID *string) (map[string]*sourceQuestionInfo, map[string]*sourceQuestionInfo) {
	byID := make(map[string]*sourceQuestionInfo)
	byNo := make(map[string]*sourceQuestionInfo)
	normDup := make(map[string]bool)
	if paperID == nil || *paperID == "" {
		return byID, byNo
	}
	pqs, err := q.ListPaperQuestionsByPaperID(ctx, *paperID)
	if err != nil {
		return byID, byNo
	}
	for _, pq := range pqs {
		info := fromListPaperQuestionRow(pq)
		byID[info.ID] = info
		nk := normalizeQuestionNo(pq.No)
		if _, exists := byNo[nk]; exists {
			normDup[nk] = true
			delete(byNo, nk)
		} else if !normDup[nk] {
			byNo[nk] = info
		}
	}
	return byID, byNo
}

func resolveSlotForResult(row sqlcgen.QuestionResult, byID, byNo map[string]*sourceQuestionInfo) *sourceQuestionInfo {
	if row.PaperItemID != nil && *row.PaperItemID != "" {
		if sl := byID[*row.PaperItemID]; sl != nil {
			return sl
		}
	}
	if row.PaperQuestionID != nil && *row.PaperQuestionID != "" {
		if sl := byID[*row.PaperQuestionID]; sl != nil {
			return sl
		}
	}
	return byNo[normalizeQuestionNo(row.QuestionNo)]
}

func (s *Service) enqueueUnembeddedStudentMistakesTx(ctx context.Context, tx pgx.Tx, q *sqlcgen.Queries, studentIDs []string) error {
	if s.riverClient == nil || len(studentIDs) == 0 {
		return nil
	}
	for _, sid := range studentIDs {
		if sid == "" || shouldAutoLocalEmbedTx(ctx, q, sid) {
			continue
		}
		ms, err := q.ListMistakesByOwner(ctx, sid)
		if err != nil {
			return err
		}
		var needIDs []string
		for _, m := range mistakeSliceFromAny(ms) {
			if !m.HasEmbedding {
				needIDs = append(needIDs, m.ID)
			}
		}
		if len(needIDs) > 0 {
			if _, err := s.riverClient.InsertTx(ctx, tx, IndexVectorsArgs{
				MistakeIDs: needIDs,
				OwnerID:    sid,
			}, nil); err != nil {
				return err
			}
		}
	}
	return nil
}

// syncOfflineBatchStudentMistakesTx syncs all settled wrong results of bound students
// when an offline batch is published (or its answer visibility changes while published).
// Caller must already hold LockBatchByID(batch.ID).
func (s *Service) syncOfflineBatchStudentMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	batch sqlcgen.Batch,
	stamp time.Time,
	retiredFigs, retiredCorrs *[]string,
) error {
	if !batch.Published {
		return nil
	}
	asgns, err := q.ListAssignmentsByBatchID(ctx, batch.ID)
	if err != nil || len(asgns) > 0 {
		return err
	}
	slotByID, slotByNo := loadPaperSlotMapTx(ctx, q, batch.PaperID)
	lockedSubs, err := q.LockSubmissionsByBatchID(ctx, batch.ID)
	if err != nil {
		return err
	}
	hasClaimedDone := false
	for _, ls := range lockedSubs {
		if ls.Status == "done" && ls.StudentID != nil && *ls.StudentID != "" && *ls.StudentID != batch.OwnerID {
			hasClaimedDone = true
			break
		}
	}
	if !hasClaimedDone {
		return nil
	}
	rowsBySub := make(map[string][]sqlcgen.QuestionResult, len(lockedSubs))
	for _, ls := range lockedSubs {
		if ls.Status != "done" || ls.StudentID == nil || *ls.StudentID == "" {
			continue
		}
		qrs, lErr := q.LockQuestionResultsBySubmissionID(ctx, ls.ID)
		if lErr != nil {
			return lErr
		}
		rowsBySub[ls.ID] = qrs
	}
	isSynced := func(sub sqlcgen.Submission) bool {
		return sub.Status == "done" && sub.StudentID != nil && *sub.StudentID != "" && *sub.StudentID != batch.OwnerID
	}
	if err := prelockBatchSyncUsersAndMistakesTx(ctx, q, batch.OwnerID, lockedSubs, rowsBySub, isSynced, nil); err != nil {
		return err
	}
	stuSet := make(map[string]bool)
	for _, ls := range lockedSubs {
		if !isSynced(ls) {
			continue
		}
		stuSet[*ls.StudentID] = true
		for _, qr := range rowsBySub[ls.ID] {
			sl := resolveSlotForResult(qr, slotByID, slotByNo)
			if err := syncReturnedStudentMistakeTx(ctx, q, batch, ls, qr, sl, stamp, retiredFigs, retiredCorrs); err != nil {
				return err
			}
		}
	}
	stuIDs := make([]string, 0, len(stuSet))
	for sid := range stuSet {
		stuIDs = append(stuIDs, sid)
	}
	sort.Strings(stuIDs)
	return s.enqueueUnembeddedStudentMistakesTx(ctx, tx, q, stuIDs)
}

// unpublishOfflineBatchStudentMistakesTx rolls back or detaches student mistakes without
// personal corrections when an offline batch transitions from Published=true to Published=false.
// Caller must already hold LockBatchByID(batch.ID).
func (s *Service) unpublishOfflineBatchStudentMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	batch sqlcgen.Batch,
	stamp time.Time,
	retiredFigs, retiredCorrs *[]string,
) error {
	asgns, err := q.ListAssignmentsByBatchID(ctx, batch.ID)
	if err != nil || len(asgns) > 0 {
		return err
	}
	lockedSubs, err := q.LockSubmissionsByBatchID(ctx, batch.ID)
	if err != nil {
		return err
	}
	var claimedSubs []sqlcgen.Submission
	var allQRs []sqlcgen.QuestionResult
	revokedByStu := make(map[string]map[string]bool)
	for _, ls := range lockedSubs {
		if ls.StudentID == nil || *ls.StudentID == "" || *ls.StudentID == batch.OwnerID {
			continue
		}
		qrs, lErr := q.LockQuestionResultsBySubmissionID(ctx, ls.ID)
		if lErr != nil {
			return lErr
		}
		claimedSubs = append(claimedSubs, ls)
		allQRs = append(allQRs, qrs...)
		sid := *ls.StudentID
		if revokedByStu[sid] == nil {
			revokedByStu[sid] = make(map[string]bool)
		}
		for _, qr := range qrs {
			revokedByStu[sid][qr.ID] = true
		}
	}
	if len(allQRs) == 0 {
		return nil
	}
	if err := prelockMultiSubMistakesTx(ctx, tx, q, batch.OwnerID, claimedSubs, allQRs); err != nil {
		return err
	}
	stuIDs := make([]string, 0, len(revokedByStu))
	for sid := range revokedByStu {
		stuIDs = append(stuIDs, sid)
	}
	sort.Strings(stuIDs)
	for _, sid := range stuIDs {
		if err := revokeStudentMistakesForResultsTx(ctx, q, sid, revokedByStu[sid], false, stamp, retiredFigs, retiredCorrs); err != nil {
			return err
		}
	}
	return nil
}

// prelockClaimStudentMistakesTx acquires locks on #12 users(COLLATE "C" ASC) -> #13 mistakes(COLLATE "C" ASC)
// covering teacherOwnerID, oldStudentID, and newStudentID before claiming/reassigning/unassigning a submission.
func prelockClaimStudentMistakesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	teacherOwnerID, oldStudentID, newStudentID string,
	qrs []sqlcgen.QuestionResult,
) error {
	userSet := map[string]bool{teacherOwnerID: true}
	var stuIDs []string
	for _, sid := range []string{oldStudentID, newStudentID} {
		if sid != "" && sid != teacherOwnerID && !userSet[sid] {
			userSet[sid] = true
			stuIDs = append(stuIDs, sid)
		}
	}
	sort.Strings(stuIDs)
	userIDs := make([]string, 0, len(userSet))
	for uid := range userSet {
		userIDs = append(userIDs, uid)
	}
	sort.Strings(userIDs)
	if len(userIDs) > 0 {
		if _, err := q.LockUsersByIDs(ctx, userIDs); err != nil {
			return err
		}
	}
	resSet := make(map[string]bool, len(qrs))
	resList := make([]string, 0, len(qrs))
	qidSet := make(map[string]bool)
	for _, qr := range qrs {
		if qr.ID != "" && !resSet[qr.ID] {
			resSet[qr.ID] = true
			resList = append(resList, qr.ID)
		}
		if qr.QuestionID != nil && *qr.QuestionID != "" {
			qidSet[*qr.QuestionID] = true
		}
	}
	mIDSet := make(map[string]bool)
	if len(resList) > 0 {
		ms, err := q.ListMistakesByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesByOwnerAndResultIDsParams{
			OwnerID: teacherOwnerID, Column2: resList,
		})
		if err != nil {
			return err
		}
		for _, m := range ms {
			mIDSet[m.ID] = true
			if m.QuestionID != nil && *m.QuestionID != "" {
				qidSet[*m.QuestionID] = true
			}
		}
	}
	for _, sid := range stuIDs {
		stuMistakes, err := q.ListMistakesByOwner(ctx, sid)
		if err != nil {
			return err
		}
		for _, m := range stuMistakes {
			linked := m.QuestionResultID != nil && resSet[*m.QuestionResultID]
			if !linked {
				for _, h := range parseStringSlice(m.HistoryResultIds) {
					if resSet[h] {
						linked = true
						break
					}
				}
			}
			if linked {
				mIDSet[m.ID] = true
				if m.QuestionID != nil && *m.QuestionID != "" {
					qidSet[*m.QuestionID] = true
				}
			}
		}
		for _, m := range stuMistakes {
			if m.QuestionID != nil && qidSet[*m.QuestionID] {
				mIDSet[m.ID] = true
			}
		}
	}
	if len(mIDSet) > 0 {
		mIDs := make([]string, 0, len(mIDSet))
		for id := range mIDSet {
			mIDs = append(mIDs, id)
		}
		sort.Strings(mIDs)
		if _, err := q.LockMistakesByIDs(ctx, mIDs); err != nil {
			return err
		}
	}
	return nil
}

// syncOfflineSubmissionStudentMistakesTx syncs all settled wrong results of a bound student
// for an offline published submission (e.g. after dismissAnomalies clears blocking anomalies).
// Caller holds LockBatchByID and LockSubmissionByID.
func (s *Service) syncOfflineSubmissionStudentMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	batch sqlcgen.Batch,
	updatedSub sqlcgen.Submission,
	qrs []sqlcgen.QuestionResult,
	slotByID, slotByNo map[string]*sourceQuestionInfo,
	studentID string,
	stamp time.Time,
	retiredFigs, retiredCorrs *[]string,
) error {
	if studentID == "" || studentID == batch.OwnerID || !batch.Published || updatedSub.Status != "done" {
		return nil
	}
	for _, qr := range qrs {
		sl := resolveSlotForResult(qr, slotByID, slotByNo)
		if err := syncReturnedStudentMistakeTx(ctx, q, batch, updatedSub, qr, sl, stamp, retiredFigs, retiredCorrs); err != nil {
			return err
		}
	}
	return s.enqueueUnembeddedStudentMistakesTx(ctx, tx, q, []string{studentID})
}

// syncOfflineClaimStudentChangeTx rolls back oldStudentID's mistakes for this submission
// and syncs newStudentID's mistakes when claiming, reassigning, or unassigning an offline
// published submission. Caller holds LockBatchByID and LockSubmissionByID.
func (s *Service) syncOfflineClaimStudentChangeTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	batch sqlcgen.Batch,
	updatedSub sqlcgen.Submission,
	qrs []sqlcgen.QuestionResult,
	slotByID, slotByNo map[string]*sourceQuestionInfo,
	oldStudentID, newStudentID string,
	stamp time.Time,
	retiredFigs, retiredCorrs *[]string,
) error {
	if oldStudentID == newStudentID {
		return nil
	}
	if oldStudentID != "" && oldStudentID != batch.OwnerID {
		for _, qr := range qrs {
			cleared := qr
			cleared.Verdict = "correct"
			if _, err := syncMistakeTx(ctx, q, syncMistakeOpts{
				OwnerID:          oldStudentID,
				Result:           cleared,
				HideAnalysis:     !batch.Published || !batch.ShowAnswers,
				BatchShowAnswers: batch.Published && batch.ShowAnswers,
				Now:              stamp,
				RetiredFigures:   retiredFigs,
				RetiredCorrs:     retiredCorrs,
			}); err != nil {
				return err
			}
		}
	}
	if newStudentID != "" && newStudentID != batch.OwnerID && batch.Published && updatedSub.Status == "done" {
		for _, qr := range qrs {
			sl := resolveSlotForResult(qr, slotByID, slotByNo)
			if err := syncReturnedStudentMistakeTx(ctx, q, batch, updatedSub, qr, sl, stamp, retiredFigs, retiredCorrs); err != nil {
				return err
			}
		}
		if err := s.enqueueUnembeddedStudentMistakesTx(ctx, tx, q, []string{newStudentID}); err != nil {
			return err
		}
	}
	return nil
}
