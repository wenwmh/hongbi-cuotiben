package grading

import (
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
)

func hasStudentCorrectionsJSON(raw []byte) bool {
	var arr []json.RawMessage
	if err := json.Unmarshal(rawJSONOrEmptyArray(raw), &arr); err != nil {
		return false
	}
	return len(arr) > 0
}

func scrubCorrectionsAIReviewJSON(raw []byte) []byte {
	var arr []map[string]any
	if err := json.Unmarshal(rawJSONOrEmptyArray(raw), &arr); err != nil || len(arr) == 0 {
		return raw
	}
	changed := false
	for _, entry := range arr {
		if entry == nil {
			continue
		}
		rawReview, exists := entry["aiReview"]
		if !exists || rawReview == nil {
			continue
		}
		review, ok := rawReview.(map[string]any)
		if !ok {
			delete(entry, "aiReview")
			changed = true
			continue
		}
		next := make(map[string]any, len(review))
		for k, v := range review {
			next[k] = v
		}
		if v, ok := next["summary"].(string); !ok || v != "" {
			next["summary"] = ""
			changed = true
		}
		if mp, ok := next["missingPoints"].([]any); !ok || len(mp) != 0 {
			next["missingPoints"] = []string{}
			changed = true
		}
		if v, ok := next["verdict"].(string); ok && v == "correct" {
			next["verdict"] = "partial"
			changed = true
		}
		if sm, ok := next["suggestMastered"].(bool); !ok || sm {
			next["suggestMastered"] = false
			changed = true
		}
		entry["aiReview"] = next
	}
	if !changed {
		return raw
	}
	return mustJSON(arr)
}

func allResultsShowAnswersTx(ctx context.Context, q *sqlcgen.Queries, studentID string, resultIDs []string) bool {
	return allResultsShowAnswersModeTx(ctx, q, studentID, resultIDs, false)
}

func allResultsShowAnswersModeTx(ctx context.Context, q *sqlcgen.Queries, studentID string, resultIDs []string, allowUnpublishedOffline bool) bool {
	if len(resultIDs) == 0 {
		return false
	}
	seen := make(map[string]bool, len(resultIDs))
	for _, rid := range resultIDs {
		if rid == "" || seen[rid] {
			continue
		}
		seen[rid] = true
		qr, err := q.GetQuestionResultByID(ctx, rid)
		if err != nil {
			return false
		}
		sub, err := q.GetSubmissionByID(ctx, qr.SubmissionID)
		if err != nil {
			return false
		}
		batch, err := q.GetBatchByID(ctx, sub.BatchID)
		if err != nil || !batch.ShowAnswers {
			return false
		}
		asgns, err := q.ListAssignmentsByBatchID(ctx, batch.ID)
		if err != nil {
			return false
		}
		if len(asgns) > 0 {
			if !batch.Published {
				return false
			}
			linkedAs, aErr := q.GetAssignmentSubmissionBySubmissionID(ctx, &sub.ID)
			if aErr != nil || linkedAs.State != "returned" || linkedAs.StudentID != studentID {
				return false
			}
		} else if !batch.Published && !allowUnpublishedOffline {
			return false
		}
	}
	return len(seen) > 0
}

func isStudentResultVisibleTx(ctx context.Context, q *sqlcgen.Queries, studentID string, qr sqlcgen.QuestionResult) bool {
	if !isConfirmedWrongResultTx(ctx, q, qr) {
		return false
	}
	sub, err := q.GetSubmissionByID(ctx, qr.SubmissionID)
	if err != nil || derefStr(sub.StudentID) != studentID || sub.Status != "done" {
		return false
	}
	batch, err := q.GetBatchByID(ctx, sub.BatchID)
	if err != nil || !batch.Published {
		return false
	}
	asgns, err := q.ListAssignmentsByBatchID(ctx, batch.ID)
	if err != nil {
		return false
	}
	if len(asgns) > 0 {
		linkedAs, aErr := q.GetAssignmentSubmissionBySubmissionID(ctx, &sub.ID)
		if aErr != nil || linkedAs.State != "returned" || linkedAs.StudentID != studentID {
			return false
		}
		return true
	}
	if batch.ClassID != nil && *batch.ClassID != "" && q.DB() != nil {
		var inClass bool
		if err := q.DB().QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM memberships WHERE class_id = $1 AND student_id = $2)`,
			*batch.ClassID, studentID,
		).Scan(&inClass); err == nil && !inClass {
			return false
		}
	}
	return true
}

func prelockMultiSubMistakesTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	teacherOwnerID string,
	subs []sqlcgen.Submission,
	qrs []sqlcgen.QuestionResult,
) error {
	userSet := map[string]bool{teacherOwnerID: true}
	var stuIDs []string
	for _, sub := range subs {
		if sub.StudentID != nil && *sub.StudentID != "" && *sub.StudentID != teacherOwnerID && !userSet[*sub.StudentID] {
			userSet[*sub.StudentID] = true
			stuIDs = append(stuIDs, *sub.StudentID)
		}
	}
	userIDs := make([]string, 0, len(userSet))
	for uid := range userSet {
		if uid != "" {
			userIDs = append(userIDs, uid)
		}
	}
	sort.Strings(userIDs)
	if len(userIDs) > 0 {
		if _, err := q.LockUsersByIDs(ctx, userIDs); err != nil {
			return err
		}
	}
	if len(qrs) == 0 {
		return nil
	}
	resSet := make(map[string]bool, len(qrs))
	var resIDs, qIDs []string
	qSet := make(map[string]bool)
	for _, qr := range qrs {
		if qr.ID != "" && !resSet[qr.ID] {
			resSet[qr.ID] = true
			resIDs = append(resIDs, qr.ID)
		}
		if qr.QuestionID != nil && *qr.QuestionID != "" && !qSet[*qr.QuestionID] {
			qSet[*qr.QuestionID] = true
			qIDs = append(qIDs, *qr.QuestionID)
		}
	}
	if qIDs == nil {
		qIDs = []string{}
	}
	if stuIDs == nil {
		stuIDs = []string{}
	}
	rows, err := tx.Query(ctx, `
		WITH seed AS (
		  SELECT id, owner_id, question_id
		  FROM mistakes
		  WHERE (owner_id = $1 AND question_result_id = ANY($3::text[]))
		     OR (owner_id = ANY($2::text[]) AND (
		          question_result_id = ANY($3::text[])
		          OR (jsonb_typeof(history_result_ids) = 'array' AND EXISTS (
		               SELECT 1 FROM jsonb_array_elements_text(history_result_ids) AS h(rid) WHERE h.rid = ANY($3::text[])
		             ))
		          OR question_id = ANY($4::text[])
		        ))
		)
		SELECT m.id FROM mistakes m
		WHERE m.id IN (SELECT id FROM seed)
		   OR (m.owner_id = ANY($2::text[]) AND EXISTS (
		        SELECT 1 FROM seed s WHERE s.question_id IS NOT NULL AND s.question_id <> '' AND s.question_id = m.question_id
		      ))
		ORDER BY m.id COLLATE "C" ASC
		FOR UPDATE`,
		teacherOwnerID, stuIDs, resIDs, qIDs,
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

func revokeStudentMistakesForResultsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	studentID string,
	revokedIDs map[string]bool,
	deletingResults bool,
	stamp time.Time,
	retiredFigs, retiredCorrs *[]string,
) error {
	if studentID == "" || len(revokedIDs) == 0 {
		return nil
	}
	raw, err := q.ListMistakesByOwner(ctx, studentID)
	if err != nil {
		return err
	}
	targets := mistakeSliceFromAny(raw)
	sort.Slice(targets, func(i, j int) bool { return targets[i].ID < targets[j].ID })
	for _, target := range targets {
		hist := extractMistakeHistory(&target)
		contains := target.QuestionResultID != nil && revokedIDs[*target.QuestionResultID]
		linkedAll := make([]string, 0, len(hist)+1)
		if target.QuestionResultID != nil && *target.QuestionResultID != "" {
			linkedAll = append(linkedAll, *target.QuestionResultID)
		}
		rem := make([]string, 0, len(hist))
		for _, rid := range hist {
			linkedAll = append(linkedAll, rid)
			if revokedIDs[rid] {
				contains = true
			} else {
				rem = append(rem, rid)
			}
		}
		if !contains {
			continue
		}
		aliveMap := make(map[string]sqlcgen.QuestionResult)
		if len(rem) > 0 {
			rows, lErr := q.ListQuestionResultsByIDs(ctx, rem)
			if lErr != nil {
				return lErr
			}
			for _, qr := range rows {
				if !revokedIDs[qr.ID] && isStudentResultVisibleTx(ctx, q, studentID, qr) {
					aliveMap[qr.ID] = qr
				}
			}
		}
		var aliveHist []string
		for _, rid := range rem {
			if _, ok := aliveMap[rid]; ok {
				aliveHist = append(aliveHist, rid)
			}
		}
		if len(aliveHist) == 0 {
			if !hasStudentCorrectionsJSON(target.Corrections) {
				if target.FigureImageKey != nil && *target.FigureImageKey != "" && retiredFigs != nil {
					*retiredFigs = append(*retiredFigs, *target.FigureImageKey)
				}
				if retiredCorrs != nil {
					*retiredCorrs = append(*retiredCorrs, collectMistakeCorrectionImageKeys(&target)...)
				}
				if err := q.DeleteMistakeByID(ctx, target.ID); err != nil {
					return err
				}
				continue
			}
			if deletingResults {
				if !allResultsShowAnswersModeTx(ctx, q, studentID, linkedAll, true) {
					target.Corrections = scrubCorrectionsAIReviewJSON(target.Corrections)
					if target.FigureImageKey != nil && *target.FigureImageKey != "" {
						if retiredFigs != nil {
							*retiredFigs = append(*retiredFigs, *target.FigureImageKey)
						}
						target.FigureImageKey = nil
					}
				}
				target.QuestionResultID = nil
				target.PaperQuestionID = nil
				target.HistoryResultIds = []byte("[]")
				target.AttemptCount = 1
				target.AnalysisLatex = ""
				target.UpdatedAt = stamp
				if _, err := upsertMistakeRowTx(ctx, q, target, false, ""); err != nil {
					return err
				}
			} else if target.AnalysisLatex != "" {
				target.AnalysisLatex = ""
				target.UpdatedAt = stamp
				if _, err := upsertMistakeRowTx(ctx, q, target, false, ""); err != nil {
					return err
				}
			}
			continue
		}
		fbQR := aliveMap[aliveHist[len(aliveHist)-1]]
		fbOrig, fbPQID, fbPrev, err := resolveMistakeSourceTx(ctx, q, fbQR, nil, &target)
		if err != nil {
			return err
		}
		base := target
		if fbPrev != nil {
			base = *fbPrev
		}
		fbAnalysis := ""
		if fbSub, sErr := q.GetSubmissionByID(ctx, fbQR.SubmissionID); sErr == nil {
			if fbBatch, bErr := q.GetBatchByID(ctx, fbSub.BatchID); bErr == nil {
				if fbBatch.Published && fbBatch.ShowAnswers && (fbOrig == nil || !fbOrig.SuppressAIAnalysis) {
					if fbOrig != nil && fbOrig.AnalysisLatex != "" {
						fbAnalysis = fbOrig.AnalysisLatex
					} else if base.AnalysisLatex != "" {
						fbAnalysis = base.AnalysisLatex
					}
				}
			}
		}
		if hasUnverifiedAnalysisWarning(fbAnalysis, nil) {
			fbAnalysis = ""
		}
		fbID := fbQR.ID
		base.QuestionResultID = &fbID
		base.PaperQuestionID = fbPQID
		base.AttemptCount = int32(len(aliveHist))
		base.HistoryResultIds = mustJSON(aliveHist)
		base.StudentWrongLatex = fbQR.StudentAnswerLatex
		base.AnalysisLatex = fbAnalysis
		base.UpdatedAt = stamp
		if _, err := upsertMistakeRowTx(ctx, q, base, false, ""); err != nil {
			return err
		}
	}
	return nil
}

func revokeTeacherAndStudentMistakesForSubResultsTx(
	ctx context.Context,
	tx pgx.Tx,
	q *sqlcgen.Queries,
	batchOwnerID string,
	subs []sqlcgen.Submission,
	qrs []sqlcgen.QuestionResult,
	deletingResults bool,
	stamp time.Time,
	retiredFigs, retiredCorrs *[]string,
) error {
	if len(qrs) == 0 {
		return nil
	}
	if err := prelockMultiSubMistakesTx(ctx, tx, q, batchOwnerID, subs, qrs); err != nil {
		return err
	}
	stuBySub := make(map[string]string, len(subs))
	for _, sub := range subs {
		if sub.StudentID != nil && *sub.StudentID != "" && *sub.StudentID != batchOwnerID {
			stuBySub[sub.ID] = *sub.StudentID
		}
	}
	revokedByStu := make(map[string]map[string]bool)
	for _, qr := range qrs {
		cleared := qr
		cleared.Verdict = "correct"
		if _, err := syncMistakeTx(ctx, q, syncMistakeOpts{
			OwnerID:        batchOwnerID,
			Result:         cleared,
			Now:            stamp,
			RetiredFigures: retiredFigs,
			RetiredCorrs:   retiredCorrs,
		}); err != nil {
			return err
		}
		if sid := stuBySub[qr.SubmissionID]; sid != "" {
			if revokedByStu[sid] == nil {
				revokedByStu[sid] = make(map[string]bool)
			}
			revokedByStu[sid][qr.ID] = true
		}
	}
	stuIDs := make([]string, 0, len(revokedByStu))
	for sid := range revokedByStu {
		stuIDs = append(stuIDs, sid)
	}
	sort.Strings(stuIDs)
	for _, sid := range stuIDs {
		if err := revokeStudentMistakesForResultsTx(ctx, q, sid, revokedByStu[sid], deletingResults, stamp, retiredFigs, retiredCorrs); err != nil {
			return err
		}
	}
	return nil
}
