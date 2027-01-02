package grading

import (
	"context"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func collectPaperQuestionIDsTx(ctx context.Context, q *sqlcgen.Queries, paperIDs []string) []string {
	if len(paperIDs) == 0 {
		return nil
	}
	set := make(map[string]bool)
	if items, err := q.ListPaperItemsByPaperIDs(ctx, paperIDs); err == nil {
		for _, it := range items {
			if it.QuestionID != "" {
				set[it.QuestionID] = true
			}
		}
	}
	if pqs, err := q.ListPaperQuestionsByPaperIDs(ctx, paperIDs); err == nil {
		for _, pq := range pqs {
			if pq.QuestionID != "" {
				set[pq.QuestionID] = true
			}
		}
	}
	out := make([]string, 0, len(set))
	for id := range set {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func buildReturnedStudentCheckerTx(ctx context.Context, q *sqlcgen.Queries, b sqlcgen.Batch) func(sqlcgen.Submission) bool {
	asgns, _ := q.ListAssignmentsByBatchID(ctx, b.ID)
	retBySub := make(map[string]string)
	if len(asgns) > 0 {
		aIDs := make([]string, 0, len(asgns))
		for _, a := range asgns {
			aIDs = append(aIDs, a.ID)
		}
		if allAs, err := q.ListAssignmentSubmissionsByAssignmentIDs(ctx, aIDs); err == nil {
			for _, as := range allAs {
				if as.State == "returned" && as.SubmissionID != nil {
					retBySub[*as.SubmissionID] = as.StudentID
				}
			}
		}
	}
	return func(sub sqlcgen.Submission) bool {
		if sub.StudentID == nil || *sub.StudentID == "" || *sub.StudentID == b.OwnerID {
			return false
		}
		if len(asgns) > 0 {
			return retBySub[sub.ID] == *sub.StudentID
		}
		return b.Published
	}
}

func prelockBatchSyncUsersAndMistakesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	ownerID string,
	subs []sqlcgen.Submission,
	rowsBySub map[string][]sqlcgen.QuestionResult,
	isReturned func(sqlcgen.Submission) bool,
	extraQIDs []string,
) error {
	stuSet := make(map[string]bool)
	var allResIDs []string
	qidSet := make(map[string]bool)
	for _, qid := range extraQIDs {
		if qid != "" {
			qidSet[qid] = true
		}
	}
	for _, sub := range subs {
		if isReturned(sub) && sub.StudentID != nil {
			stuSet[*sub.StudentID] = true
		}
		for _, qr := range rowsBySub[sub.ID] {
			allResIDs = append(allResIDs, qr.ID)
			if qr.QuestionID != nil && *qr.QuestionID != "" {
				qidSet[*qr.QuestionID] = true
			}
		}
	}
	userSet := map[string]bool{ownerID: true}
	stuIDs := make([]string, 0, len(stuSet))
	for sid := range stuSet {
		stuIDs = append(stuIDs, sid)
		userSet[sid] = true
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
	resSet := make(map[string]bool, len(allResIDs))
	uniqRes := make([]string, 0, len(allResIDs))
	for _, rid := range allResIDs {
		if rid != "" && !resSet[rid] {
			resSet[rid] = true
			uniqRes = append(uniqRes, rid)
		}
	}
	mIDSet := make(map[string]bool)
	if len(uniqRes) > 0 {
		ms, err := q.ListMistakesByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesByOwnerAndResultIDsParams{
			OwnerID: ownerID, Column2: uniqRes,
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
	stuMistakesByID := make(map[string][]sqlcgen.ListMistakesByOwnerRow, len(stuIDs))
	for _, sid := range stuIDs {
		stuMistakes, err := q.ListMistakesByOwner(ctx, sid)
		if err != nil {
			return err
		}
		stuMistakesByID[sid] = stuMistakes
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
	}
	for _, sid := range stuIDs {
		for _, m := range stuMistakesByID[sid] {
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

func unbindDetachedQuestionOnMistakeTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	ownerID string,
	row sqlcgen.QuestionResult,
	isStudent bool,
	oldAutoDraftQIDs map[string]bool,
) {
	if row.PaperQuestionID == nil && row.QuestionID == nil {
		return
	}
	targets := make(map[string]MistakeRow)
	if ms, err := q.ListMistakesByOwnerAndResultID(ctx, sqlcgen.ListMistakesByOwnerAndResultIDParams{
		OwnerID: ownerID, QuestionResultID: &row.ID,
	}); err == nil {
		for _, m := range mistakeSliceFromAny(ms) {
			targets[m.ID] = m
		}
	}
	if isStudent && row.QuestionID != nil {
		if ms, err := q.ListMistakesByOwnerAndQuestionID(ctx, sqlcgen.ListMistakesByOwnerAndQuestionIDParams{
			OwnerID: ownerID, QuestionID: row.QuestionID,
		}); err == nil {
			for _, m := range mistakeSliceFromAny(ms) {
				for _, h := range extractMistakeHistory(&m) {
					if h == row.ID {
						targets[m.ID] = m
						break
					}
				}
			}
		}
	}
	for _, old := range targets {
		clearPQ := row.PaperQuestionID != nil && old.PaperQuestionID != nil && *old.PaperQuestionID == *row.PaperQuestionID
		clearQID := false
		if row.QuestionID != nil && old.QuestionID != nil && *old.QuestionID == *row.QuestionID {
			if !isStudent || oldAutoDraftQIDs[*row.QuestionID] {
				clearQID = true
			} else {
				hist := extractMistakeHistory(&old)
				onlyThis := true
				for _, rid := range hist {
					if rid != row.ID {
						onlyThis = false
						break
					}
				}
				clearQID = onlyThis
			}
		}
		if clearPQ || clearQID {
			if clearPQ {
				old.PaperQuestionID = nil
			}
			if clearQID {
				old.QuestionID = nil
			}
			_, _ = upsertMistakeRowTx(ctx, q, old, false, "")
		}
	}
}
