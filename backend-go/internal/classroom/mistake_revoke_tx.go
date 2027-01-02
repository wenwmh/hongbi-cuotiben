package classroom

import (
	"context"
	"encoding/json"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
)

func hasStudentCorrectionsJSON(raw []byte) bool {
	if !hasNonEmptyArray(raw) {
		return false
	}
	var arr []json.RawMessage
	return json.Unmarshal(raw, &arr) == nil && len(arr) > 0
}

func scrubCorrectionsAIReviewJSON(raw []byte) []byte {
	if !hasNonEmptyArray(raw) {
		return raw
	}
	var arr []map[string]any
	if err := json.Unmarshal(raw, &arr); err != nil || len(arr) == 0 {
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
			if k == "antiOracle" {
				changed = true
				continue
			}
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

func isStudentEnrolledInClassTx(ctx context.Context, tx pgx.Tx, classID, studentID string) bool {
	if classID == "" || studentID == "" {
		return false
	}
	var ok bool
	err := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM memberships WHERE class_id = $1 AND student_id = $2)`,
		classID, studentID,
	).Scan(&ok)
	return err == nil && ok
}

func isBatchReleasedToStudentTx(ctx context.Context, tx pgx.Tx, qtx *sqlcgen.Queries, batch sqlcgen.GetBatchByIDRow, subID, studentID string) bool {
	if !batch.Published {
		return false
	}
	if batch.ClassID != nil && *batch.ClassID != "" && !isStudentEnrolledInClassTx(ctx, tx, *batch.ClassID, studentID) {
		return false
	}
	asgns, err := qtx.ListAssignmentsByBatchIDs(ctx, []string{batch.ID})
	if err != nil {
		return false
	}
	if len(asgns) > 0 {
		asgn := asgns[0]
		if asgn.ClassID != deref(batch.ClassID) || asgn.OwnerID != batch.OwnerID {
			return false
		}
		asSub, aErr := qtx.GetAssignmentSubmissionByStudent(ctx, sqlcgen.GetAssignmentSubmissionByStudentParams{
			AssignmentID: asgn.ID, StudentID: studentID,
		})
		if aErr != nil || asSub.State != "returned" || deref(asSub.SubmissionID) != subID {
			return false
		}
	}
	return true
}

func allResultsShowAnswersTx(ctx context.Context, tx pgx.Tx, qtx *sqlcgen.Queries, studentID string, resultIDs []string) bool {
	if len(resultIDs) == 0 {
		return false
	}
	seen := make(map[string]bool, len(resultIDs))
	for _, rid := range resultIDs {
		if rid == "" || seen[rid] {
			continue
		}
		seen[rid] = true
		qr, err := qtx.GetQuestionResultByID(ctx, rid)
		if err != nil {
			return false
		}
		sub, err := qtx.GetSubmissionByID(ctx, qr.SubmissionID)
		if err != nil || deref(sub.StudentID) != studentID {
			return false
		}
		batch, err := qtx.GetBatchByID(ctx, sub.BatchID)
		if err != nil || !batch.ShowAnswers || !isBatchReleasedToStudentTx(ctx, tx, qtx, batch, sub.ID, studentID) {
			return false
		}
	}
	return len(seen) > 0
}

func isStudentResultVisibleInOtherBatchTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	studentID, deletingBatchID string,
	qr sqlcgen.ListQuestionResultsByIDsRow,
) bool {
	if !isConfirmedWrongResult(qr.Status, qr.Verdict, qr.QuestionNo, qr.Score, qr.MaxScore, qr.ReviewHold, qr.Recheck) {
		return false
	}
	sub, err := qtx.GetSubmissionByID(ctx, qr.SubmissionID)
	if err != nil || deref(sub.StudentID) != studentID || sub.Status != "done" ||
		hasGradingAnomalies(sub.GradingAnomalies) || sub.BatchID == deletingBatchID {
		return false
	}
	batch, err := qtx.GetBatchByID(ctx, sub.BatchID)
	return err == nil && isBatchReleasedToStudentTx(ctx, tx, qtx, batch, sub.ID, studentID)
}

func isTeacherResultVisibleInOtherBatchTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	teacherID, deletingBatchID string,
	qr sqlcgen.ListQuestionResultsByIDsRow,
) bool {
	if !isConfirmedWrongResult(qr.Status, qr.Verdict, qr.QuestionNo, qr.Score, qr.MaxScore, qr.ReviewHold, qr.Recheck) {
		return false
	}
	sub, err := qtx.GetSubmissionByID(ctx, qr.SubmissionID)
	if err != nil || sub.Status != "done" || hasGradingAnomalies(sub.GradingAnomalies) || sub.BatchID == deletingBatchID {
		return false
	}
	batch, err := qtx.GetBatchByID(ctx, sub.BatchID)
	return err == nil && batch.OwnerID == teacherID
}

func prelockUsersAndMistakesForDeleteTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	teacherOwnerID string,
	stuIDs, resIDs, qIDs []string,
) error {
	userIDs := uniqueStrings(append([]string{teacherOwnerID}, stuIDs...))
	for _, uid := range userIDs {
		if _, err := qtx.LockUserByID(ctx, uid); err != nil && ignoreNotFound(err) != nil {
			return err
		}
	}
	if len(resIDs) == 0 && len(qIDs) == 0 {
		return nil
	}
	if stuIDs == nil {
		stuIDs = []string{}
	}
	if resIDs == nil {
		resIDs = []string{}
	}
	if qIDs == nil {
		qIDs = []string{}
	}
	rows, err := tx.Query(ctx, `
		WITH seed AS (
		  SELECT id, owner_id, question_id
		  FROM mistakes
		  WHERE (owner_id = $1 AND (
		          question_result_id = ANY($3::text[])
		          OR (jsonb_typeof(history_result_ids) = 'array' AND history_result_ids ?| $3::text[])
		          OR question_id = ANY($4::text[])
		        ))
		     OR (owner_id = ANY($2::text[]) AND (
		          question_result_id = ANY($3::text[])
		          OR (jsonb_typeof(history_result_ids) = 'array' AND history_result_ids ?| $3::text[])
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

func revokeMistakesForDeletedAssignmentTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	liveBatch sqlcgen.LockBatchByIDRow,
	stuIDs, resIDs []string,
	soleAutoDraftIncompleteQIDs map[string]bool,
	stamp time.Time,
	retiredFigKeys, retiredCorrKeys *[]string,
) error {
	revokedSet := make(map[string]bool, len(resIDs))
	for _, rid := range resIDs {
		if rid != "" {
			revokedSet[rid] = true
		}
	}

	if len(resIDs) > 0 {
		tmRows, err := qtx.ListMistakesLiteByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesLiteByOwnerAndResultIDsParams{
			OwnerID: liveBatch.OwnerID, Column2: resIDs,
		})
		if err != nil {
			return err
		}
		sort.Slice(tmRows, func(i, j int) bool { return tmRows[i].ID < tmRows[j].ID })
		for _, rawTM := range tmRows {
			tm := sqlcgen.GetMistakeLiteByIDRow(rawTM)
			hist := extractMistakeHistory(tm)
			var rem []string
			for _, rid := range hist {
				if !revokedSet[rid] {
					rem = append(rem, rid)
				}
			}
			aliveByID := make(map[string]sqlcgen.ListQuestionResultsByIDsRow)
			if len(rem) > 0 {
				qrs, qErr := qtx.ListQuestionResultsByIDs(ctx, rem)
				if qErr != nil {
					return qErr
				}
				for _, r := range qrs {
					if !revokedSet[r.ID] && isTeacherResultVisibleInOtherBatchTx(ctx, qtx, liveBatch.OwnerID, liveBatch.ID, r) {
						aliveByID[r.ID] = r
					}
				}
			}
			var aliveHist []string
			for _, rid := range rem {
				if _, ok := aliveByID[rid]; ok {
					aliveHist = append(aliveHist, rid)
				}
			}
			if len(aliveHist) == 0 {
				if tm.FigureImageKey != nil && *tm.FigureImageKey != "" && retiredFigKeys != nil {
					*retiredFigKeys = append(*retiredFigKeys, *tm.FigureImageKey)
				}
				if retiredCorrKeys != nil {
					for _, c := range parseCorrections(tm.Corrections) {
						if c.ImageKey != nil && *c.ImageKey != "" {
							*retiredCorrKeys = append(*retiredCorrKeys, *c.ImageKey)
						}
					}
				}
				if err := qtx.DeleteMistakeByID(ctx, tm.ID); err != nil {
					return err
				}
				continue
			}
			fbQR := aliveByID[aliveHist[len(aliveHist)-1]]
			if err := fallbackMistakeToAliveAttemptTx(ctx, qtx, tm, liveBatch.OwnerID, true, aliveHist, fbQR, stamp); err != nil {
				return err
			}
		}
	}

	for _, sid := range uniqueStrings(stuIDs) {
		if sid == "" || sid == liveBatch.OwnerID {
			continue
		}
		if err := revokeSingleStudentMistakesOnDeleteTx(
			ctx, tx, qtx, liveBatch, sid, revokedSet, soleAutoDraftIncompleteQIDs, stamp, retiredFigKeys,
		); err != nil {
			return err
		}
	}
	return nil
}

func revokeSingleStudentMistakesOnDeleteTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	liveBatch sqlcgen.LockBatchByIDRow,
	studentID string,
	revokedSet map[string]bool,
	soleAutoDraftIncompleteQIDs map[string]bool,
	stamp time.Time,
	retiredFigKeys *[]string,
) error {
	rawList, err := qtx.ListMistakesLiteByOwner(ctx, studentID)
	if err != nil {
		return err
	}
	sort.Slice(rawList, func(i, j int) bool { return rawList[i].ID < rawList[j].ID })
	for _, row := range rawList {
		sm := sqlcgen.GetMistakeLiteByIDRow(row)
		hist := extractMistakeHistory(sm)
		containsRevoked := sm.QuestionResultID != nil && revokedSet[*sm.QuestionResultID]
		var rem []string
		for _, rid := range hist {
			if revokedSet[rid] {
				containsRevoked = true
			} else {
				rem = append(rem, rid)
			}
		}
		soleAutoQ := sm.QuestionID != nil && soleAutoDraftIncompleteQIDs[*sm.QuestionID]
		if !containsRevoked && !(soleAutoQ && len(hist) == 0) {
			continue
		}

		aliveByID := make(map[string]sqlcgen.ListQuestionResultsByIDsRow)
		if len(rem) > 0 {
			qrs, qErr := qtx.ListQuestionResultsByIDs(ctx, rem)
			if qErr != nil {
				return qErr
			}
			for _, r := range qrs {
				if !revokedSet[r.ID] && isStudentResultVisibleInOtherBatchTx(ctx, tx, qtx, studentID, liveBatch.ID, r) {
					aliveByID[r.ID] = r
				}
			}
		}
		var aliveHist []string
		for _, rid := range rem {
			if _, ok := aliveByID[rid]; ok {
				aliveHist = append(aliveHist, rid)
			}
		}

		if len(aliveHist) == 0 {
			if !hasStudentCorrectionsJSON(sm.Corrections) {
				if sm.FigureImageKey != nil && *sm.FigureImageKey != "" && retiredFigKeys != nil {
					*retiredFigKeys = append(*retiredFigKeys, *sm.FigureImageKey)
				}
				if err := qtx.DeleteMistakeByID(ctx, sm.ID); err != nil {
					return err
				}
				continue
			}
			nextQID := sm.QuestionID
			nextFigKey := sm.FigureImageKey
			if soleAutoQ {
				nextQID = nil
				if nextFigKey != nil && *nextFigKey != "" && retiredFigKeys != nil {
					*retiredFigKeys = append(*retiredFigKeys, *nextFigKey)
				}
				nextFigKey = nil
			}
			nextQID, _, err = sanitizeMistakeFKsTx(ctx, qtx, nextQID, nil)
			if err != nil {
				return err
			}
			nextAnalysis := sm.AnalysisLatex
			nextCorrs := sm.Corrections
			if !liveBatch.ShowAnswers || (len(hist) > 0 && !allResultsShowAnswersTx(ctx, tx, qtx, studentID, hist)) {
				nextAnalysis = ""
				nextCorrs = scrubCorrectionsAIReviewJSON(nextCorrs)
				if nextFigKey != nil && *nextFigKey != "" && retiredFigKeys != nil {
					*retiredFigKeys = append(*retiredFigKeys, *nextFigKey)
				}
				nextFigKey = nil
			}
			if hasUnresolvedAnalysisTextWarning(nextAnalysis) {
				nextAnalysis = ""
			}
			if _, err := qtx.UpsertMistakeWithVector(ctx, sqlcgen.UpsertMistakeWithVectorParams{
				ID: sm.ID, OwnerID: sm.OwnerID, QuestionResultID: nil,
				PaperQuestionID: nil, QuestionID: nextQID, Title: sm.Title,
				StemLatex: sm.StemLatex, StudentWrongLatex: sm.StudentWrongLatex, AnalysisLatex: nextAnalysis,
				FigureSvg: sm.FigureSvg, FigureImageKey: nextFigKey, FigureMode: sm.FigureMode,
				TopicIds: sm.TopicIds, Favorite: sm.Favorite, Mastered: sm.Mastered,
				Corrections: nextCorrs, SimilarItems: sm.SimilarItems,
				AttemptCount: 1, HistoryResultIds: []byte("[]"),
				NormalizedText: sm.NormalizedText, Column21: "", EmbeddingSpace: sm.EmbeddingSpace,
				CreatedAt: sm.CreatedAt, UpdatedAt: stamp, Column25: sm.HasEmbedding,
			}); err != nil {
				return err
			}
			continue
		}

		fbQR := aliveByID[aliveHist[len(aliveHist)-1]]
		if err := fallbackMistakeToAliveAttemptTx(ctx, qtx, sm, studentID, false, aliveHist, fbQR, stamp); err != nil {
			return err
		}
	}
	return nil
}
