package grader

import (
	"context"
	"encoding/base64"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func formatRunPageSetToken(runID, procToken string) string {
	runID = strings.TrimSpace(runID)
	if runID != "" && validIDRe.MatchString(runID) && len(runID) <= 72 {
		suffix := procToken
		if len(suffix) > 8 {
			suffix = suffix[:8]
		}
		cand := "r-" + runID + "-" + suffix
		if validIDRe.MatchString(cand) {
			return cand
		}
	}
	return procToken
}

func (w *GradeSubmissionWorker) tryReuseRenderedPagesForRun(
	ctx context.Context,
	q *sqlcgen.Queries,
	subID, runID string,
	pageSetID *string,
	pageCount int32,
) ([]RenderedPageMeta, map[int]string, bool) {
	deps := w.Deps
	runID = strings.TrimSpace(runID)
	if deps == nil || deps.Store == nil || runID == "" || pageSetID == nil || pageCount <= 0 {
		return nil, nil, false
	}
	setID := strings.TrimSpace(*pageSetID)
	if !strings.HasPrefix(setID, "r-"+runID+"-") {
		return nil, nil, false
	}
	rows, err := q.ListDocumentPagesByOwnerSet(ctx, sqlcgen.ListDocumentPagesByOwnerSetParams{
		OwnerType: "submission", OwnerID: subID, PageSetID: setID,
	})
	if err != nil || len(rows) != int(pageCount) {
		return nil, nil, false
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].PageIndex < rows[j].PageIndex })
	rendered := make([]RenderedPageMeta, 0, len(rows))
	idByPage := make(map[int]string, len(rows))
	for idx, row := range rows {
		if int(row.PageIndex) != idx+1 || row.FullImageKey == "" || row.PreviewImageKey == "" {
			return nil, nil, false
		}
		fullBytes, ferr := deps.Store.Get(ctx, row.FullImageKey, maxRenderedSubPageBytes)
		if ferr != nil || len(fullBytes) == 0 {
			return nil, nil, false
		}
		prevBytes := fullBytes
		if row.PreviewImageKey != row.FullImageKey {
			if pb, perr := deps.Store.Get(ctx, row.PreviewImageKey, maxRenderedSubPageBytes); perr == nil && len(pb) > 0 {
				prevBytes = pb
			}
		}
		idByPage[int(row.PageIndex)] = row.ID
		rendered = append(rendered, RenderedPageMeta{
			PageIndex:       row.PageIndex,
			SourceFileIndex: row.SourceFileIndex,
			SourcePageNo:    row.SourcePageNo,
			WidthPx:         row.WidthPx,
			HeightPx:        row.HeightPx,
			RotationDeg:     row.RotationDeg,
			PDFMatrix:       row.PdfMatrix,
			FullImageKey:    row.FullImageKey,
			PreviewImageKey: row.PreviewImageKey,
			Base64Full:      base64.StdEncoding.EncodeToString(fullBytes),
			Base64Preview:   base64.StdEncoding.EncodeToString(prevBytes),
		})
	}
	return rendered, idByPage, true
}

func resolveActiveStudentForWorkerTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	b sqlcgen.Batch,
	s sqlcgen.Submission,
) (string, error) {
	if !b.Published || s.StudentID == nil || *s.StudentID == "" || *s.StudentID == b.OwnerID {
		return "", nil
	}
	stuID := *s.StudentID
	asgns, err := q.ListAssignmentsByBatchIDs(ctx, []string{b.ID})
	if err != nil {
		return "", err
	}
	if len(asgns) > 0 {
		subIDCopy := s.ID
		linkedAs, asErr := q.GetAssignmentSubmissionBySubmissionID(ctx, &subIDCopy)
		if asErr != nil {
			if db.IsNotFound(asErr) {
				return "", nil
			}
			return "", asErr
		}
		if linkedAs.State == "returned" && linkedAs.StudentID == stuID {
			return stuID, nil
		}
		return "", nil
	}
	if b.ClassID == nil || *b.ClassID == "" {
		return "", nil
	}
	var inClass bool
	if err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM memberships WHERE class_id = $1 AND student_id = $2)`,
		*b.ClassID, stuID,
	).Scan(&inClass); err != nil {
		return "", err
	}
	if !inClass {
		return "", nil
	}
	return stuID, nil
}

func prelockWorkerUsersAndMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	teacherID, studentID string,
	resultIDs, questionIDs []string,
) error {
	uids := uniqueStrings([]string{teacherID, studentID})
	sort.Strings(uids)
	for _, uid := range uids {
		if _, err := q.LockUserByID(ctx, uid); err != nil && !db.IsNotFound(err) {
			return err
		}
	}
	uRes := uniqueStrings(resultIDs)
	uQIDs := uniqueStrings(questionIDs)
	if len(uRes) == 0 && len(uQIDs) == 0 {
		return nil
	}
	rows, err := tx.Query(ctx, `
		WITH seed AS (
		  SELECT id, question_id
		  FROM mistakes
		  WHERE (owner_id = $1 AND question_result_id = ANY($3::text[]))
		     OR ($2::text <> '' AND owner_id = $2 AND (
		          question_result_id = ANY($3::text[])
		          OR (jsonb_typeof(history_result_ids) = 'array' AND EXISTS (
		               SELECT 1 FROM jsonb_array_elements_text(history_result_ids) AS h(rid) WHERE h.rid = ANY($3::text[])
		             ))
		          OR question_id = ANY($4::text[])
		        ))
		)
		SELECT id FROM mistakes
		WHERE id IN (SELECT id FROM seed)
		   OR ($2::text <> '' AND owner_id = $2 AND question_id IN (
		        SELECT question_id FROM seed WHERE question_id IS NOT NULL AND question_id <> ''
		      ))
		ORDER BY id COLLATE "C" ASC
		FOR UPDATE`,
		teacherID, studentID, uRes, uQIDs,
	)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
	}
	return rows.Err()
}

func collectRemovedQuestionResults(
	prevRows []sqlcgen.QuestionResult,
	consumedPrevID map[string]bool,
	resOut *persistGradeOutput,
	syncQueue []deferredMistakeSync,
) ([]sqlcgen.QuestionResult, []deferredMistakeSync) {
	var removedOlds []sqlcgen.QuestionResult
	for _, pr := range prevRows {
		if !consumedPrevID[pr.ID] {
			removedOlds = append(removedOlds, pr)
		}
	}
	sort.Slice(removedOlds, func(i, j int) bool { return removedOlds[i].ID < removedOlds[j].ID })
	for _, old := range removedOlds {
		if old.AnswerSliceKey != nil && *old.AnswerSliceKey != "" {
			resOut.RetiredSliceKeys = append(resOut.RetiredSliceKeys, *old.AnswerSliceKey)
		}
		fakeCorrect := old
		fakeCorrect.Verdict = "correct"
		syncQueue = append(syncQueue, deferredMistakeSync{upserted: fakeCorrect})
	}
	return removedOlds, syncQueue
}

func lockBatchPaperAndQuestionsTx(ctx context.Context, q *sqlcgen.Queries, paperID *string) (*sqlcgen.Paper, error) {
	if paperID == nil || *paperID == "" {
		return nil, nil
	}
	lp, perr := q.LockPaperByID(ctx, *paperID)
	if perr != nil {
		if db.IsNotFound(perr) {
			return nil, nil
		}
		return nil, perr
	}
	if IsAutoDraftPaper(lp.SourceKind, lp.SourceFiles) {
		pqs, qerr := q.ListPaperQuestionsByPaperID(ctx, lp.ID)
		if qerr != nil {
			return nil, qerr
		}
		var qids []string
		for _, pq := range pqs {
			if pq.QuestionID != "" {
				qids = append(qids, pq.QuestionID)
			}
		}
		sort.Strings(qids)
		for _, qid := range uniqueStrings(qids) {
			if _, lerr := q.LockQuestionByID(ctx, qid); lerr != nil && !db.IsNotFound(lerr) {
				return nil, lerr
			}
		}
	}
	return &lp, nil
}

func syncPersistedSubmissionMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	deps *WorkerDeps,
	b sqlcgen.Batch,
	s sqlcgen.Submission,
	prevResultIDs []string,
	syncQueue []deferredMistakeSync,
	autoLocalEmbed bool,
	resOut *persistGradeOutput,
) error {
	stuID, err := resolveActiveStudentForWorkerTx(ctx, tx, q, b, s)
	if err != nil {
		return err
	}
	allResIDs := append([]string(nil), prevResultIDs...)
	var allQIDs []string
	for _, item := range syncQueue {
		if item.upserted.ID != "" {
			allResIDs = append(allResIDs, item.upserted.ID)
		}
		if item.upserted.QuestionID != nil && *item.upserted.QuestionID != "" {
			allQIDs = append(allQIDs, *item.upserted.QuestionID)
		}
		if item.slotPtr != nil && item.slotPtr.QuestionID != "" {
			allQIDs = append(allQIDs, item.slotPtr.QuestionID)
		}
	}
	if err := prelockWorkerUsersAndMistakesTx(ctx, tx, q, b.OwnerID, stuID, allResIDs, allQIDs); err != nil {
		return err
	}

	var teacherIDsToIndex, stuIDsToIndex []string
	hideStuAnalysis := !b.Published || !b.ShowAnswers
	for _, item := range syncQueue {
		syncOut, serr := SyncMistakeTx(ctx, q, b.OwnerID, item.upserted, item.slotPtr, autoLocalEmbed, item.croppedKey, false)
		if serr != nil {
			return serr
		}
		resOut.RetiredFigureKeys = append(resOut.RetiredFigureKeys, syncOut.RetiredFigureKeys...)
		resOut.RetiredCorrectionKeys = append(resOut.RetiredCorrectionKeys, syncOut.RetiredCorrectionKeys...)
		if item.croppedKey != nil && syncOut.FigureImageKey != nil && *syncOut.FigureImageKey == *item.croppedKey {
			resOut.UsedCroppedKeys[*item.croppedKey] = true
		}
		if syncOut.MistakeID != "" {
			teacherIDsToIndex = append(teacherIDsToIndex, syncOut.MistakeID)
		}
		if stuID != "" {
			stuOut, stuErr := SyncMistakeTx(ctx, q, stuID, item.upserted, item.slotPtr, autoLocalEmbed, item.croppedKey, hideStuAnalysis)
			if stuErr != nil {
				return stuErr
			}
			resOut.RetiredFigureKeys = append(resOut.RetiredFigureKeys, stuOut.RetiredFigureKeys...)
			resOut.RetiredCorrectionKeys = append(resOut.RetiredCorrectionKeys, stuOut.RetiredCorrectionKeys...)
			if item.croppedKey != nil && stuOut.FigureImageKey != nil && *stuOut.FigureImageKey == *item.croppedKey {
				resOut.UsedCroppedKeys[*item.croppedKey] = true
			}
			if stuOut.MistakeID != "" {
				stuIDsToIndex = append(stuIDsToIndex, stuOut.MistakeID)
			}
		}
	}
	if deps != nil && deps.RiverClient != nil {
		if len(teacherIDsToIndex) > 0 {
			if _, ierr := deps.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
				MistakeIDs: uniqueStrings(teacherIDsToIndex), OwnerID: b.OwnerID,
			}, nil); ierr != nil {
				return ierr
			}
		}
		if stuID != "" && len(stuIDsToIndex) > 0 {
			if _, ierr := deps.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
				MistakeIDs: uniqueStrings(stuIDsToIndex), OwnerID: stuID,
			}, nil); ierr != nil {
				return ierr
			}
		}
	}
	return nil
}
