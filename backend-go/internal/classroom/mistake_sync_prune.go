package classroom

import (
	"context"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

func lookupOwnedSlotTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	slotID, ownerID string,
	cache map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow,
) (*sqlcgen.ListPaperQuestionsLiteByIDsRow, error) {
	if slotID == "" {
		return nil, nil
	}
	if pq, ok := cache[slotID]; ok {
		if ownerID == "" || pq.OwnerID == ownerID {
			v := pq
			return &v, nil
		}
		return nil, nil
	}
	rows, err := qtx.ListPaperQuestionsLiteByIDs(ctx, []string{slotID})
	if err != nil {
		return nil, err
	}
	if len(rows) > 0 && (ownerID == "" || rows[0].OwnerID == ownerID) {
		v := rows[0]
		if cache != nil {
			cache[v.ID] = v
		}
		return &v, nil
	}
	return nil, nil
}

func lookupOwnedPoolQuestionTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	qid, ownerID string,
	cache map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow,
) (*sqlcgen.ListPoolQuestionsLiteByIDsRow, error) {
	if qid == "" {
		return nil, nil
	}
	if pq, ok := cache[qid]; ok {
		if ownerID == "" || pq.OwnerID == ownerID {
			v := pq
			return &v, nil
		}
		return nil, nil
	}
	rows, err := qtx.ListPoolQuestionsLiteByIDs(ctx, []string{qid})
	if err != nil {
		return nil, err
	}
	if len(rows) > 0 && (ownerID == "" || rows[0].OwnerID == ownerID) {
		v := rows[0]
		if cache != nil {
			cache[v.ID] = v
		}
		return &v, nil
	}
	return nil, nil
}

func sanitizeMistakeFKsTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	questionID, paperQuestionID *string,
) (*string, *string, error) {
	var cleanQID *string
	if questionID != nil && *questionID != "" {
		ok, err := qtx.QuestionExistsByID(ctx, *questionID)
		if err != nil {
			return nil, nil, err
		}
		if ok {
			v := *questionID
			cleanQID = &v
		}
	}
	var cleanPQID *string
	if paperQuestionID != nil && *paperQuestionID != "" {
		ok, err := qtx.PaperQuestionExistsByID(ctx, *paperQuestionID)
		if err != nil {
			return nil, nil, err
		}
		if ok {
			v := *paperQuestionID
			cleanPQID = &v
		}
	}
	return cleanQID, cleanPQID, nil
}

func checkPreserveLatestAttemptTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	prev *sqlcgen.GetMistakeLiteByIDRow,
	isNewAttempt bool,
	nextHist []string,
	curResultID string,
) (bool, sqlcgen.GetQuestionResultByIDRow, bool, error) {
	var zero sqlcgen.GetQuestionResultByIDRow
	if prev == nil || isNewAttempt || len(nextHist) == 0 {
		return false, zero, false, nil
	}
	latestResID := nextHist[len(nextHist)-1]
	if latestResID == "" || latestResID == curResultID {
		return false, zero, false, nil
	}
	lqr, gErr := qtx.GetQuestionResultByID(ctx, latestResID)
	if gErr != nil {
		if db.IsNotFound(gErr) {
			return false, zero, false, nil
		}
		return false, zero, false, gErr
	}
	if !isConfirmedWrongResult(lqr.Status, lqr.Verdict, lqr.QuestionNo, lqr.Score, lqr.MaxScore, lqr.ReviewHold, lqr.Recheck) {
		return false, zero, false, nil
	}
	lSub, sErr := qtx.GetSubmissionByID(ctx, lqr.SubmissionID)
	if sErr != nil {
		if db.IsNotFound(sErr) {
			return true, lqr, true, nil
		}
		return false, zero, false, sErr
	}
	lBatch, bErr := qtx.GetBatchByID(ctx, lSub.BatchID)
	if bErr != nil {
		if db.IsNotFound(bErr) {
			return true, lqr, true, nil
		}
		return false, zero, false, bErr
	}
	return true, lqr, !lBatch.Published || !lBatch.ShowAnswers, nil
}

func allOtherResultsShowAnswersQtx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	studentID, skipResultID string,
	resultIDs []string,
) bool {
	for _, rid := range resultIDs {
		if rid == "" || rid == skipResultID {
			continue
		}
		qr, err := qtx.GetQuestionResultByID(ctx, rid)
		if err != nil {
			return false
		}
		sub, err := qtx.GetSubmissionByID(ctx, qr.SubmissionID)
		if err != nil || deref(sub.StudentID) != studentID {
			return false
		}
		batch, err := qtx.GetBatchByID(ctx, sub.BatchID)
		if err != nil || !batch.Published || !batch.ShowAnswers {
			return false
		}
		asgns, err := qtx.ListAssignmentsByBatchIDs(ctx, []string{batch.ID})
		if err != nil {
			return false
		}
		if len(asgns) > 0 {
			asSub, aErr := qtx.GetAssignmentSubmissionByStudent(ctx, sqlcgen.GetAssignmentSubmissionByStudentParams{
				AssignmentID: asgns[0].ID, StudentID: studentID,
			})
			if aErr != nil || asSub.State != "returned" || deref(asSub.SubmissionID) != sub.ID {
				return false
			}
		}
	}
	return true
}

func fallbackMistakeToAliveAttemptTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	target sqlcgen.GetMistakeLiteByIDRow,
	ownerID string,
	isTeacher bool,
	aliveHist []string,
	fbQR sqlcgen.ListQuestionResultsByIDsRow,
	stamp time.Time,
) error {
	var fbSub *sqlcgen.GetSubmissionByIDRow
	if subRow, sErr := qtx.GetSubmissionByID(ctx, fbQR.SubmissionID); sErr != nil && !db.IsNotFound(sErr) {
		return sErr
	} else if sErr == nil {
		fbSub = &subRow
	}
	var fbBatch *sqlcgen.GetBatchByIDRow
	fbOwnerID := ""
	if fbSub != nil {
		if bRow, bErr := qtx.GetBatchByID(ctx, fbSub.BatchID); bErr != nil && !db.IsNotFound(bErr) {
			return bErr
		} else if bErr == nil {
			fbBatch = &bRow
			fbOwnerID = bRow.OwnerID
		}
	}

	fbSlotID := firstNonEmpty(deref(fbQR.PaperQuestionID), deref(fbQR.PaperItemID), deref(target.PaperQuestionID))
	fbSlot, err := lookupOwnedSlotTx(ctx, qtx, fbSlotID, fbOwnerID, nil)
	if err != nil {
		return err
	}
	fbQID := firstNonEmpty(deref(fbQR.QuestionID), deref(target.QuestionID))
	if fbQID == "" && fbSlot != nil {
		fbQID = fbSlot.QuestionID
	}
	fbMatchedSlot := matchingSlot(strPtrOrNil(fbQID), fbSlot)
	var fbPool *sqlcgen.ListPoolQuestionsLiteByIDsRow
	if fbMatchedSlot == nil && fbQID != "" {
		fbPool, err = lookupOwnedPoolQuestionTx(ctx, qtx, fbQID, fbOwnerID, nil)
		if err != nil {
			return err
		}
	}
	fbQRConv := sqlcgen.ListQuestionResultsBySubmissionRow(fbQR)
	prev := historicalMistakeView(target, &fbQRConv, fbSlot, fbPool)

	var fbPQIDPtr *string
	origAnalysis := ""
	suppressAI := false
	if fbMatchedSlot != nil {
		idCopy := fbMatchedSlot.ID
		fbPQIDPtr = &idCopy
		if isUnverifiedOrWarnedQuestion(fbMatchedSlot.PoolStatus, fbMatchedSlot.AnswerSource, fbMatchedSlot.AnalysisLatex, fbMatchedSlot.Parts) {
			suppressAI = true
		} else {
			origAnalysis = fbMatchedSlot.AnalysisLatex
		}
	} else if fbPool != nil {
		if isUnverifiedOrWarnedQuestion(fbPool.PoolStatus, fbPool.AnswerSource, fbPool.AnalysisLatex, fbPool.Parts) {
			suppressAI = true
		} else {
			origAnalysis = fbPool.AnalysisLatex
		}
	}

	fbAnalysis := ""
	if !suppressAI && fbSub != nil && fbBatch != nil {
		if isTeacher {
			fbAnalysis = firstNonEmpty(origAnalysis, prev.AnalysisLatex)
		} else if fbBatch.Published && fbBatch.ShowAnswers {
			fbAsgns, aErr := qtx.ListAssignmentsByBatchIDs(ctx, []string{fbBatch.ID})
			if aErr != nil {
				return aErr
			}
			fbReturned := true
			if len(fbAsgns) > 0 {
				fbReturned = false
				asgnIDs := make([]string, len(fbAsgns))
				for i, a := range fbAsgns {
					asgnIDs[i] = a.ID
				}
				asRows, asErr := qtx.ListStudentAssignmentSubmissions(ctx, sqlcgen.ListStudentAssignmentSubmissionsParams{
					StudentID: ownerID, Column2: asgnIDs,
				})
				if asErr != nil {
					return asErr
				}
				for _, as := range asRows {
					if as.State == "returned" && deref(as.SubmissionID) == fbSub.ID {
						fbReturned = true
						break
					}
				}
			}
			if fbReturned {
				fbAnalysis = firstNonEmpty(origAnalysis, prev.AnalysisLatex)
			}
		}
	}
	if hasUnresolvedAnalysisTextWarning(fbAnalysis) {
		fbAnalysis = ""
	}

	finalQID, finalPQID, err := sanitizeMistakeFKsTx(ctx, qtx, prev.QuestionID, fbPQIDPtr)
	if err != nil {
		return err
	}
	fbQRID := fbQR.ID
	_, err = qtx.UpsertMistakeWithVector(ctx, sqlcgen.UpsertMistakeWithVectorParams{
		ID: prev.ID, OwnerID: prev.OwnerID, QuestionResultID: &fbQRID,
		PaperQuestionID: finalPQID, QuestionID: finalQID, Title: prev.Title,
		StemLatex: prev.StemLatex, StudentWrongLatex: fbQR.StudentAnswerLatex, AnalysisLatex: fbAnalysis,
		FigureSvg: prev.FigureSvg, FigureImageKey: prev.FigureImageKey, FigureMode: prev.FigureMode,
		TopicIds: prev.TopicIds, Favorite: prev.Favorite, Mastered: prev.Mastered,
		Corrections: prev.Corrections, SimilarItems: prev.SimilarItems,
		AttemptCount: int32(len(aliveHist)), HistoryResultIds: mustJSON(aliveHist),
		NormalizedText: prev.NormalizedText, Column21: "", EmbeddingSpace: prev.EmbeddingSpace,
		CreatedAt: prev.CreatedAt, UpdatedAt: stamp, Column25: prev.HasEmbedding,
	})
	return err
}

func pruneCorrectAttemptTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	p syncMistakeParams,
	correctResultID string,
	locked []sqlcgen.GetMistakeLiteByIDRow,
) error {
	for _, target := range locked {
		curHist := extractMistakeHistory(target)
		if !containsStr(curHist, correctResultID) {
			continue
		}
		var rem []string
		for _, rid := range curHist {
			if rid != correctResultID {
				rem = append(rem, rid)
			}
		}
		aliveByID := make(map[string]sqlcgen.ListQuestionResultsByIDsRow)
		if len(rem) > 0 {
			rows, err := qtx.ListQuestionResultsByIDs(ctx, rem)
			if err != nil {
				return err
			}
			for _, r := range rows {
				if isConfirmedWrongResult(r.Status, r.Verdict, r.QuestionNo, r.Score, r.MaxScore, r.ReviewHold, r.Recheck) {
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
			if !hasStudentCorrectionsJSON(target.Corrections) {
				if target.FigureImageKey != nil && *target.FigureImageKey != "" {
					*p.RetiredFigureKeys = append(*p.RetiredFigureKeys, *target.FigureImageKey)
				}
				if err := qtx.DeleteMistakeByID(ctx, target.ID); err != nil {
					return err
				}
				continue
			}
			nextQID, _, err := sanitizeMistakeFKsTx(ctx, qtx, target.QuestionID, nil)
			if err != nil {
				return err
			}
			nextAnalysis := target.AnalysisLatex
			nextCorrs := target.Corrections
			if !p.Batch.ShowAnswers || !allOtherResultsShowAnswersQtx(ctx, qtx, p.StudentID, correctResultID, curHist) {
				nextAnalysis = ""
				nextCorrs = scrubCorrectionsAIReviewJSON(nextCorrs)
			}
			if hasUnresolvedAnalysisTextWarning(nextAnalysis) {
				nextAnalysis = ""
			}
			if _, err := qtx.UpsertMistakeWithVector(ctx, sqlcgen.UpsertMistakeWithVectorParams{
				ID: target.ID, OwnerID: target.OwnerID, QuestionResultID: nil,
				PaperQuestionID: nil, QuestionID: nextQID, Title: target.Title,
				StemLatex: target.StemLatex, StudentWrongLatex: target.StudentWrongLatex, AnalysisLatex: nextAnalysis,
				FigureSvg: target.FigureSvg, FigureImageKey: target.FigureImageKey, FigureMode: target.FigureMode,
				TopicIds: target.TopicIds, Favorite: target.Favorite, Mastered: target.Mastered,
				Corrections: nextCorrs, SimilarItems: target.SimilarItems,
				AttemptCount: 1, HistoryResultIds: []byte("[]"),
				NormalizedText: target.NormalizedText, Column21: "", EmbeddingSpace: target.EmbeddingSpace,
				CreatedAt: target.CreatedAt, UpdatedAt: p.Stamp, Column25: target.HasEmbedding,
			}); err != nil {
				return err
			}
			continue
		}

		fbQR := aliveByID[aliveHist[len(aliveHist)-1]]
		if err := fallbackMistakeToAliveAttemptTx(ctx, qtx, target, p.StudentID, false, aliveHist, fbQR, p.Stamp); err != nil {
			return err
		}
	}
	return nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
