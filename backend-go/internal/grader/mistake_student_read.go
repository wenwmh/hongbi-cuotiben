package grader

import (
	"context"
	"slices"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// readStudentMistake verifies student ownership and visibility/anti-leak rules
// matching apps/api/src/student.ts readStudentMistake.
func (s *Service) readStudentMistake(ctx context.Context, studentID, mistakeID string) (mistakeDBRow, error) {
	mRow, err := s.q.GetMistakeByID(ctx, mistakeID)
	if err != nil {
		if db.IsNotFound(err) {
			return mistakeDBRow{}, errNotFound("记录不存在")
		}
		return mistakeDBRow{}, err
	}
	m := rowFromGetMistake(mRow)
	if m.OwnerID != studentID {
		return mistakeDBRow{}, errForbidden("没有权限")
	}

	histIDs := parseStringSliceJSON(m.HistoryResultIDs)
	var candidateIDs []string
	if m.QuestionResultID != nil && *m.QuestionResultID != "" {
		candidateIDs = append(candidateIDs, *m.QuestionResultID)
	}
	candidateIDs = uniqueStrings(append(candidateIDs, histIDs...))
	if len(candidateIDs) == 0 {
		return m, nil
	}

	results, err := s.q.ListQuestionResultsByIDs(ctx, candidateIDs)
	if err != nil {
		return mistakeDBRow{}, err
	}
	if len(results) == 0 {
		return m, nil
	}
	resByID := make(map[string]sqlcgen.ListQuestionResultsByIDsRow, len(results))
	var subIDs []string
	for _, r := range results {
		resByID[r.ID] = r
		subIDs = append(subIDs, r.SubmissionID)
	}
	subs, err := s.q.ListSubmissionsByIDs(ctx, uniqueStrings(subIDs))
	if err != nil {
		return mistakeDBRow{}, err
	}
	subByID := make(map[string]sqlcgen.ListSubmissionsByIDsRow, len(subs))
	var batchIDs []string
	for _, sub := range subs {
		if derefStr(sub.StudentID) != studentID {
			return mistakeDBRow{}, errForbidden("没有权限")
		}
		subByID[sub.ID] = sub
		batchIDs = append(batchIDs, sub.BatchID)
	}
	if len(subs) == 0 {
		return m, nil
	}

	uBatchIDs := uniqueStrings(batchIDs)
	batches, err := s.q.ListBatchesByIDs(ctx, uBatchIDs)
	if err != nil {
		return mistakeDBRow{}, err
	}
	batchByID := make(map[string]sqlcgen.ListBatchesByIDsRow, len(batches))
	for _, b := range batches {
		batchByID[b.ID] = b
	}
	asgns, err := s.q.ListAssignmentsByBatchIDs(ctx, uBatchIDs)
	if err != nil {
		return mistakeDBRow{}, err
	}
	onlineBatchIDs := make(map[string]bool, len(asgns))
	for _, a := range asgns {
		onlineBatchIDs[a.BatchID] = true
	}
	asSubs, err := s.q.ListAssignmentSubmissionsByStudent(ctx, studentID)
	if err != nil {
		return mistakeDBRow{}, err
	}
	returnedSubIDs := make(map[string]bool)
	for _, as := range asSubs {
		if as.State == "returned" && as.SubmissionID != nil && *as.SubmissionID != "" {
			returnedSubIDs[*as.SubmissionID] = true
		}
	}

	isSubVisible := func(sub sqlcgen.ListSubmissionsByIDsRow) bool {
		b, ok := batchByID[sub.BatchID]
		if !ok || !b.Published {
			return false
		}
		if onlineBatchIDs[sub.BatchID] {
			return returnedSubIDs[sub.ID]
		}
		return true
	}

	var ordered []string
	if m.QuestionResultID != nil && *m.QuestionResultID != "" {
		ordered = append(ordered, *m.QuestionResultID)
	}
	revHist := append([]string(nil), histIDs...)
	slices.Reverse(revHist)
	ordered = append(ordered, revHist...)

	var visibleQR *sqlcgen.ListQuestionResultsByIDsRow
	var visibleBatch *sqlcgen.ListBatchesByIDsRow
	for _, rid := range ordered {
		qr, ok := resByID[rid]
		if !ok {
			continue
		}
		sub, ok := subByID[qr.SubmissionID]
		if !ok || !isSubVisible(sub) {
			continue
		}
		b, ok := batchByID[sub.BatchID]
		if !ok {
			continue
		}
		qrCopy, bCopy := qr, b
		visibleQR, visibleBatch = &qrCopy, &bCopy
		break
	}

	if visibleQR == nil {
		if m.QuestionID != nil && *m.QuestionID != "" {
			allowed, err := s.q.CanStudentReadPoolQuestionViaOtherBatch(ctx, sqlcgen.CanStudentReadPoolQuestionViaOtherBatchParams{
				StudentID:  studentID,
				QuestionID: m.QuestionID,
				ID:         m.ID,
			})
			if err == nil && allowed {
				poolQ, qErr := s.q.GetQuestionByID(ctx, *m.QuestionID)
				if qErr == nil {
					m.FigureImageKey = poolQ.FigureImageKey
				} else {
					m.FigureImageKey = nil
				}
				return m, nil
			}
		}
		return mistakeDBRow{}, errForbidden("没有权限")
	}

	if m.QuestionResultID == nil || visibleQR.ID != *m.QuestionResultID {
		var slotFig, poolFig *string
		slotID := visibleQR.PaperQuestionID
		if slotID == nil {
			slotID = visibleQR.PaperItemID
		}
		if slotID != nil && *slotID != "" {
			if pq, err := s.q.GetPaperQuestionByID(ctx, *slotID); err == nil && pq.OwnerID == visibleBatch.OwnerID {
				slotFig = pq.FigureImageKey
			}
		}
		qID := visibleQR.QuestionID
		if qID == nil {
			qID = m.QuestionID
		}
		if qID != nil && *qID != "" {
			if q, err := s.q.GetQuestionByID(ctx, *qID); err == nil && q.OwnerID == visibleBatch.OwnerID {
				poolFig = q.FigureImageKey
			}
		}
		if slotFig != nil {
			m.FigureImageKey = slotFig
		} else {
			m.FigureImageKey = poolFig
		}
	}
	return m, nil
}
