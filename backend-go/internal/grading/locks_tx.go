package grading

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func isStudentSubmissionSyncedTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	batch sqlcgen.Batch,
	sub sqlcgen.Submission,
) (bool, error) {
	if sub.StudentID == nil || *sub.StudentID == "" || *sub.StudentID == batch.OwnerID {
		return false, nil
	}
	asgns, err := q.ListAssignmentsByBatchID(ctx, batch.ID)
	if err != nil {
		return false, err
	}
	if len(asgns) > 0 {
		linkedAs, aErr := q.GetAssignmentSubmissionBySubmissionID(ctx, &sub.ID)
		if aErr != nil {
			if db.IsNotFound(aErr) {
				return false, nil
			}
			return false, aErr
		}
		return linkedAs.State == "returned" && linkedAs.StudentID == *sub.StudentID, nil
	}
	return batch.Published && sub.Status == "done", nil
}

func syncReturnedStudentMistakeTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	batch sqlcgen.Batch,
	sub sqlcgen.Submission,
	row sqlcgen.QuestionResult,
	slot *sourceQuestionInfo,
	nowTime time.Time,
	retiredFigures, retiredCorrs *[]string,
) error {
	okSync, err := isStudentSubmissionSyncedTx(ctx, q, batch, sub)
	if err != nil || !okSync {
		return err
	}
	hasFormal := false
	if batch.PaperID != nil {
		if p, pErr := q.GetPaperByID(ctx, *batch.PaperID); pErr == nil && !isAutoDraftPaper(&p) {
			hasFormal = true
		}
	}
	slotID := row.PaperQuestionID
	if slotID == nil {
		slotID = row.PaperItemID
	}
	isDraftPQ := !hasFormal && (row.QuestionID == nil || (slot != nil && slot.QuestionID != nil && *slot.QuestionID == *row.QuestionID))
	if slot == nil {
		isDraftPQ = slotID == nil && row.QuestionID == nil
	}
	var teacherMistake *MistakeRow
	if isDraftPQ && (slot == nil || (slot.FigureImageKey == nil && slot.FigureSvg == nil)) {
		teacherMistake, _ = findMistakeForResultTx(ctx, q, batch.OwnerID, row)
	}
	var cropKey *string
	showAnswers := batch.Published && batch.ShowAnswers
	if showAnswers && teacherMistake != nil {
		figKind := "none"
		if slot != nil && slot.FigureKind != "" {
			figKind = slot.FigureKind
		}
		cropKey = figurepolicy.ReusableImageKey(figKind, teacherMistake.FigureImageKey)
	}
	synced, err := syncMistakeTx(ctx, q, syncMistakeOpts{
		OwnerID:          *sub.StudentID,
		Result:           row,
		Slot:             slot,
		CroppedFigureKey: cropKey,
		HideAnalysis:     !showAnswers,
		BatchShowAnswers: showAnswers,
		Now:              nowTime,
		RetiredFigures:   retiredFigures,
		RetiredCorrs:     retiredCorrs,
	})
	if err != nil || synced == nil {
		return err
	}
	canUseDraft := isDraftPQ && (synced.QuestionID == nil || (slot != nil && slot.QuestionID != nil && *slot.QuestionID == *synced.QuestionID))
	var dq *DraftStandardQuestion
	if canUseDraft {
		if ds := parseDraftStandard(batch.DraftStandard); ds != nil && ds.Status == "ready" {
			targetNo := normalizeQuestionNo(row.QuestionNo)
			for i := range ds.Questions {
				if normalizeQuestionNo(ds.Questions[i].No) == targetNo {
					dq = &ds.Questions[i]
					break
				}
			}
		}
	}
	changed := false
	if canUseDraft && dq != nil && strings.TrimSpace(dq.StemLatex) != "" && synced.StemLatex != strings.TrimSpace(dq.StemLatex) {
		synced.StemLatex = strings.TrimSpace(dq.StemLatex)
		changed = true
	}
	if !batch.Published || !batch.ShowAnswers {
		if synced.AnalysisLatex != "" {
			synced.AnalysisLatex = ""
			changed = true
		}
	}
	if showAnswers && canUseDraft && synced.FigureSvg == nil && teacherMistake != nil && teacherMistake.FigureSvg != nil {
		synced.FigureSvg = teacherMistake.FigureSvg
		changed = true
	}
	if showAnswers && canUseDraft && teacherMistake != nil && cropKey != nil &&
		(slot == nil || (slot.FigureImageKey == nil && slot.FigureSvg == nil)) &&
		synced.FigureMode != teacherMistake.FigureMode {
		synced.FigureMode = teacherMistake.FigureMode
		changed = true
	}
	if changed {
		synced.UpdatedAt = nowTime
		_, err = upsertMistakeRowTx(ctx, q, *synced, false, "")
	}
	return err
}

func removeStudentMistakesForResultTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	sub sqlcgen.Submission,
	batchOwnerID string,
	row sqlcgen.QuestionResult,
	showAnswers bool,
	nowTime time.Time,
	retiredFigures, retiredCorrs *[]string,
) error {
	if sub.StudentID == nil || *sub.StudentID == "" || *sub.StudentID == batchOwnerID {
		return nil
	}
	cleared := row
	cleared.Verdict = "correct"
	_, err := syncMistakeTx(ctx, q, syncMistakeOpts{
		OwnerID:          *sub.StudentID,
		Result:           cleared,
		HideAnalysis:     !showAnswers,
		BatchShowAnswers: showAnswers,
		Now:              nowTime,
		RetiredFigures:   retiredFigures,
		RetiredCorrs:     retiredCorrs,
	})
	return err
}

// lockSubmissionResultsContextTx enforces global topological lock order:
// batches -> submissions -> question_results(COLLATE "C" ASC).
func lockSubmissionResultsContextTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	batchID, submissionID string,
) (sqlcgen.Batch, sqlcgen.Submission, []sqlcgen.QuestionResult, error) {
	liveBatch, err := q.LockBatchByID(ctx, batchID)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Batch{}, sqlcgen.Submission{}, nil, errNotFound("记录不存在")
		}
		return sqlcgen.Batch{}, sqlcgen.Submission{}, nil, err
	}
	sub, err := q.LockSubmissionByID(ctx, submissionID)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Batch{}, sqlcgen.Submission{}, nil, errNotFound("记录不存在")
		}
		return sqlcgen.Batch{}, sqlcgen.Submission{}, nil, err
	}
	if sub.BatchID != liveBatch.ID {
		return sqlcgen.Batch{}, sqlcgen.Submission{}, nil, errNotFound("答卷不存在")
	}
	locked, err := q.LockQuestionResultsBySubmissionID(ctx, sub.ID)
	if err != nil {
		return sqlcgen.Batch{}, sqlcgen.Submission{}, nil, err
	}
	sort.Slice(locked, func(i, j int) bool {
		if locked[i].OrderIndex != locked[j].OrderIndex {
			return locked[i].OrderIndex < locked[j].OrderIndex
		}
		return locked[i].ID < locked[j].ID
	})
	return liveBatch, sub, locked, nil
}

// prelockUsersAndMistakesTx acquires locks at the tail of the global lock order:
// users(COLLATE "C" ASC) -> mistakes(COLLATE "C" ASC).
func prelockUsersAndMistakesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	teacherOwnerID string,
	studentID *string,
	resultIDs []string,
	questionIDs []*string,
) error {
	userSet := map[string]bool{teacherOwnerID: true}
	if studentID != nil && *studentID != "" {
		userSet[*studentID] = true
	}
	userIDs := make([]string, 0, len(userSet))
	for uid := range userSet {
		userIDs = append(userIDs, uid)
	}
	sort.Strings(userIDs)
	if _, err := q.LockUsersByIDs(ctx, userIDs); err != nil {
		return err
	}
	resSet := make(map[string]bool, len(resultIDs))
	uniqRes := make([]string, 0, len(resultIDs))
	for _, rid := range resultIDs {
		if rid != "" && !resSet[rid] {
			resSet[rid] = true
			uniqRes = append(uniqRes, rid)
		}
	}
	qidSet := make(map[string]bool)
	for _, qid := range questionIDs {
		if qid != nil && *qid != "" {
			qidSet[*qid] = true
		}
	}
	mistakeIDs := make(map[string]bool)
	if len(uniqRes) > 0 {
		ms, err := q.ListMistakesByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesByOwnerAndResultIDsParams{
			OwnerID: teacherOwnerID,
			Column2: uniqRes,
		})
		if err != nil {
			return err
		}
		for _, m := range ms {
			mistakeIDs[m.ID] = true
			if m.QuestionID != nil && *m.QuestionID != "" {
				qidSet[*m.QuestionID] = true
			}
		}
	}
	if studentID != nil && *studentID != "" && *studentID != teacherOwnerID {
		stuMistakes, err := q.ListMistakesByOwner(ctx, *studentID)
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
				mistakeIDs[m.ID] = true
				if m.QuestionID != nil && *m.QuestionID != "" {
					qidSet[*m.QuestionID] = true
				}
			}
		}
		for _, m := range stuMistakes {
			if m.QuestionID != nil && qidSet[*m.QuestionID] {
				mistakeIDs[m.ID] = true
			}
		}
	}
	if len(mistakeIDs) > 0 {
		ids := make([]string, 0, len(mistakeIDs))
		for id := range mistakeIDs {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		if _, err := q.LockMistakesByIDs(ctx, ids); err != nil {
			return err
		}
	}
	return nil
}

// lockResultEditUsersAndMistakesTx enforces users(COLLATE "C" ASC) -> mistakes(COLLATE "C" ASC)
// for single-result edits (PATCH /results/:id and POST /results/:id/resolve-recheck).
func lockResultEditUsersAndMistakesTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	liveBatch sqlcgen.Batch,
	sub sqlcgen.Submission,
	live sqlcgen.QuestionResult,
) (isReturnedStu bool, prevM *MistakeRow, prevStuM *MistakeRow, err error) {
	userIDs := []string{liveBatch.OwnerID}
	if okSync, sErr := isStudentSubmissionSyncedTx(ctx, q, liveBatch, sub); sErr != nil {
		return false, nil, nil, sErr
	} else if okSync {
		isReturnedStu = true
		userIDs = append(userIDs, *sub.StudentID)
	}
	sort.Strings(userIDs)
	if _, err = q.LockUsersByIDs(ctx, userIDs); err != nil {
		return false, nil, nil, err
	}
	foundM, err := findMistakeForResultTx(ctx, q, liveBatch.OwnerID, live)
	if err != nil {
		return false, nil, nil, err
	}
	var foundStuM *MistakeRow
	if isReturnedStu && sub.StudentID != nil {
		foundStuM, err = findMistakeForResultTx(ctx, q, *sub.StudentID, live)
		if err != nil {
			return false, nil, nil, err
		}
	}
	mIDs := make([]string, 0, 2)
	if foundM != nil {
		mIDs = append(mIDs, foundM.ID)
	}
	if foundStuM != nil && (foundM == nil || foundStuM.ID != foundM.ID) {
		mIDs = append(mIDs, foundStuM.ID)
	}
	sort.Strings(mIDs)
	lockedM := make(map[string]MistakeRow, len(mIDs))
	if len(mIDs) > 0 {
		rows, lErr := q.LockMistakesByIDs(ctx, mIDs)
		if lErr != nil {
			return false, nil, nil, lErr
		}
		for _, m := range mistakeSliceFromAny(rows) {
			lockedM[m.ID] = m
		}
	}
	if foundM != nil {
		if lm, ok := lockedM[foundM.ID]; ok {
			cp := lm
			prevM = &cp
		}
	}
	if foundStuM != nil {
		if lm, ok := lockedM[foundStuM.ID]; ok {
			cp := lm
			prevStuM = &cp
		}
	}
	return isReturnedStu, prevM, prevStuM, nil
}
