package classroom

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

type syncMistakeParams struct {
	StudentID          string
	Batch              sqlcgen.LockBatchByIDRow
	BatchHasFormal     bool
	QR                 sqlcgen.ListQuestionResultsBySubmissionRow
	PQByID             map[string]sqlcgen.ListPaperQuestionsLiteByIDsRow
	PoolByID           map[string]sqlcgen.ListPoolQuestionsLiteByIDsRow
	DraftByNo          map[string]draftStandardQ
	TeacherMistake     *sqlcgen.GetMistakeLiteByIDRow
	AutoLocalEmbed     bool
	Stamp              time.Time
	RetiredFigureKeys  *[]string
	RetiredCorrImgKeys *[]string
}

// syncStudentMistakeOnReturnTx syncs and deduplicates a student's mistake across exams
// by (studentId, questionId). Caller MUST already hold LockUserByID(studentID) to preserve
// global lock order (... -> submissions -> assignment_submissions -> users -> mistakes).
func syncStudentMistakeOnReturnTx(ctx context.Context, qtx *sqlcgen.Queries, p syncMistakeParams) (string, bool, error) {
	qr := p.QR
	byRes, err := qtx.ListMistakesLiteByOwnerAndResultIDs(ctx, sqlcgen.ListMistakesLiteByOwnerAndResultIDsParams{
		OwnerID: p.StudentID,
		Column2: []string{qr.ID},
	})
	if err != nil {
		return "", false, err
	}
	if (qr.QuestionID == nil || *qr.QuestionID == "") && (len(byRes) == 0 || byRes[0].QuestionID == nil) {
		enriched, hErr := withHistoricalIDs(ctx, qtx, []sqlcgen.ListQuestionResultsBySubmissionRow{qr})
		if hErr != nil {
			return "", false, hErr
		}
		qr = enriched[0]
	}

	slotID := deref(qr.PaperQuestionID)
	if slotID == "" {
		slotID = deref(qr.PaperItemID)
	}
	var slotPtr *sqlcgen.ListPaperQuestionsLiteByIDsRow
	if slotID != "" {
		if pq, ok := p.PQByID[slotID]; ok {
			pqCopy := pq
			slotPtr = &pqCopy
		}
	}

	effQID := deref(qr.QuestionID)
	if effQID == "" && len(byRes) > 0 {
		effQID = deref(byRes[0].QuestionID)
	}
	if effQID == "" && slotPtr != nil {
		effQID = deref(slotPtr.QuestionID)
	}

	var byQ []sqlcgen.GetMistakeLiteByIDRow
	if effQID != "" {
		rows, qErr := qtx.ListMistakesLiteByOwnerAndQuestionIDs(ctx, sqlcgen.ListMistakesLiteByOwnerAndQuestionIDsParams{
			OwnerID: p.StudentID,
			Column2: []string{effQID},
		})
		if qErr != nil {
			return "", false, qErr
		}
		for _, r := range rows {
			byQ = append(byQ, sqlcgen.GetMistakeLiteByIDRow(r))
		}
	}

	var candIDs []string
	for _, m := range byQ {
		candIDs = append(candIDs, m.ID)
	}
	for _, m := range byRes {
		candIDs = append(candIDs, m.ID)
	}
	candIDs = uniqueStrings(candIDs) // sorted COLLATE "C" ASC

	var locked []sqlcgen.GetMistakeLiteByIDRow
	for _, cid := range candIDs {
		lm, lErr := qtx.LockMistakeLiteByID(ctx, cid)
		if lErr != nil {
			if db.IsNotFound(lErr) {
				continue
			}
			return "", false, lErr
		}
		locked = append(locked, sqlcgen.GetMistakeLiteByIDRow(lm))
	}

	if !isWrongVerdict(qr.Verdict) {
		if qr.Verdict == "correct" {
			if err := pruneCorrectAttemptTx(ctx, qtx, p, qr.ID, locked); err != nil {
				return "", false, err
			}
		}
		return "", false, nil
	}

	var qMatch, rMatch *sqlcgen.GetMistakeLiteByIDRow
	for i := range locked {
		if effQID != "" && deref(locked[i].QuestionID) == effQID && qMatch == nil {
			qMatch = &locked[i]
		}
		if deref(locked[i].QuestionResultID) == qr.ID && rMatch == nil {
			rMatch = &locked[i]
		}
	}
	existing := qMatch
	if existing == nil {
		existing = rMatch
	}
	var absorbed *sqlcgen.GetMistakeLiteByIDRow
	if qMatch != nil && rMatch != nil && qMatch.ID != rMatch.ID {
		absorbed = rMatch
	}

	qidForMatch := strPtrOrNil(effQID)
	if qidForMatch == nil && existing != nil {
		qidForMatch = existing.QuestionID
	}
	if slotPtr == nil && existing != nil && existing.PaperQuestionID != nil {
		if pq, ok := p.PQByID[*existing.PaperQuestionID]; ok {
			pqCopy := pq
			slotPtr = &pqCopy
		}
	}
	matchedSlot := matchingSlot(qidForMatch, slotPtr)
	var poolPtr *sqlcgen.ListPoolQuestionsLiteByIDsRow
	if matchedSlot == nil && qidForMatch != nil {
		if pq, ok := p.PoolByID[*qidForMatch]; ok {
			pqCopy := pq
			poolPtr = &pqCopy
		}
	}

	var prev *sqlcgen.GetMistakeLiteByIDRow
	if existing != nil {
		hm := historicalMistakeView(*existing, &qr, slotPtr, poolPtr)
		prev = &hm
	}

	topicIDs := []string{}
	var corrs []CorrectionRecord
	similarRaw := []byte("[]")
	fav := false
	if prev != nil {
		topicIDs = parseStringSlice(prev.TopicIds)
		corrs = parseCorrections(prev.Corrections)
		similarRaw = nonEmptyJSONArray(prev.SimilarItems)
		fav = prev.Favorite
	}
	var absorbedHist []string
	if absorbed != nil {
		absorbedHist = extractMistakeHistory(*absorbed)
		topicIDs = uniqueStrings(append(topicIDs, parseStringSlice(absorbed.TopicIds)...))
		corrs = append(corrs, parseCorrections(absorbed.Corrections)...)
		sort.Slice(corrs, func(i, j int) bool { return corrs[i].CreatedAt < corrs[j].CreatedAt })
		var simA, simB []json.RawMessage
		_ = json.Unmarshal(similarRaw, &simA)
		_ = json.Unmarshal(nonEmptyJSONArray(absorbed.SimilarItems), &simB)
		similarRaw = mustJSON(append(simA, simB...))
		fav = fav || absorbed.Favorite
		if absorbed.FigureImageKey != nil && (prev == nil || deref(absorbed.FigureImageKey) != deref(prev.FigureImageKey)) {
			*p.RetiredFigureKeys = append(*p.RetiredFigureKeys, *absorbed.FigureImageKey)
		}
		if err := qtx.DeleteMistakeByID(ctx, absorbed.ID); err != nil {
			return "", false, err
		}
	}
	if corrs == nil {
		corrs = []CorrectionRecord{}
	}

	prevHist := []string{}
	if prev != nil {
		prevHist = extractMistakeHistory(*prev)
	}
	orderedRaw := append(append([]string{}, prevHist...), absorbedHist...)
	if prev != nil && absorbed != nil && prev.QuestionResultID != nil && *prev.QuestionResultID != qr.ID {
		if prevQR, gErr := qtx.GetQuestionResultByID(ctx, *prev.QuestionResultID); gErr == nil && prevQR.UpdatedAt.After(qr.UpdatedAt) {
			orderedRaw = append(append([]string{}, absorbedHist...), prevHist...)
		}
	}
	baseHist := normalizeHistoryIDs(orderedRaw)
	isNewAttempt := !containsStr(baseHist, qr.ID)
	nextHist := baseHist
	if isNewAttempt {
		nextHist = normalizeHistoryIDs(append(baseHist, qr.ID))
	}
	nextAttemptCount := int32(max(1, len(nextHist)))
	nextMastered := false
	if prev != nil {
		nextMastered = prev.Mastered
		if isNewAttempt && prev.Mastered {
			nextMastered = false
		}
	}

	latestResID := ""
	if len(nextHist) > 0 {
		latestResID = nextHist[len(nextHist)-1]
	}
	preserveLatest := false
	var latestQR sqlcgen.GetQuestionResultByIDRow
	latestHidesAnalysis := false
	if prev != nil && !isNewAttempt && latestResID != "" && latestResID != qr.ID {
		if lqr, gErr := qtx.GetQuestionResultByID(ctx, latestResID); gErr == nil && isWrongVerdict(lqr.Verdict) {
			preserveLatest = true
			latestQR = lqr
			if lSub, sErr := qtx.GetSubmissionByID(ctx, lqr.SubmissionID); sErr == nil {
				if lBatch, bErr := qtx.GetBatchByID(ctx, lSub.BatchID); bErr == nil {
					latestHidesAnalysis = !lBatch.Published || !lBatch.ShowAnswers
				} else {
					latestHidesAnalysis = true
				}
			} else {
				latestHidesAnalysis = true
			}
		}
	}

	var origStem, origAnalysis, origFigMode string
	var origFigSvg, origFigKey *string
	var origKP []string
	hasOrig := false
	if matchedSlot != nil {
		hasOrig = true
		origStem, origAnalysis = matchedSlot.StemLatex, matchedSlot.AnalysisLatex
		origFigSvg, origFigKey, origFigMode = matchedSlot.FigureSvg, matchedSlot.FigureImageKey, matchedSlot.FigureMode
		origKP = parseStringSlice(matchedSlot.KnowledgePoints)
	} else if poolPtr != nil {
		hasOrig = true
		origStem, origAnalysis = poolPtr.StemLatex, poolPtr.AnalysisLatex
		origFigSvg, origFigKey, origFigMode = poolPtr.FigureSvg, poolPtr.FigureImageKey, poolPtr.FigureMode
		origKP = parseStringSlice(poolPtr.KnowledgePoints)
	}

	isDraftPQ := (!p.BatchHasFormal && slotPtr != nil && (qr.QuestionID == nil || deref(slotPtr.QuestionID) == deref(qr.QuestionID))) ||
		(slotID == "" && (qr.QuestionID == nil || *qr.QuestionID == ""))
	var croppedFigKey *string
	if isDraftPQ && (slotPtr == nil || (slotPtr.FigureImageKey == nil && slotPtr.FigureSvg == nil)) && p.TeacherMistake != nil {
		croppedFigKey = p.TeacherMistake.FigureImageKey
	}

	stem := origStem
	if !hasOrig {
		if prev != nil && prev.StemLatex != "" {
			stem = prev.StemLatex
		} else {
			stem = deref(qr.WrongExcerptLatex)
		}
	}

	hideAnalysis := !p.Batch.ShowAnswers
	if preserveLatest {
		hideAnalysis = hideAnalysis || latestHidesAnalysis
	}
	analysis := ""
	if !hideAnalysis {
		if preserveLatest {
			if prev != nil && prev.AnalysisLatex != "" {
				analysis = prev.AnalysisLatex
			} else {
				analysis = origAnalysis
			}
		} else {
			switch {
			case origAnalysis != "":
				analysis = origAnalysis
			case prev != nil && prev.AnalysisLatex != "":
				analysis = prev.AnalysisLatex
			default:
				analysis = qr.Comment
			}
		}
	}

	var figSvg *string
	if hasOrig {
		figSvg = origFigSvg
	} else if prev != nil {
		figSvg = prev.FigureSvg
	}
	var figKey *string
	figMode := "auto"
	switch {
	case hasOrig && (origFigKey != nil || origFigSvg != nil || croppedFigKey == nil):
		figKey = origFigKey
		if origFigMode != "" {
			figMode = origFigMode
		}
		if prev != nil && prev.FigureImageKey != nil && *prev.FigureImageKey != deref(figKey) {
			*p.RetiredFigureKeys = append(*p.RetiredFigureKeys, *prev.FigureImageKey)
		}
	case croppedFigKey != nil && *croppedFigKey != "":
		if prev != nil && prev.FigureImageKey != nil && *prev.FigureImageKey != *croppedFigKey {
			*p.RetiredFigureKeys = append(*p.RetiredFigureKeys, *prev.FigureImageKey)
		}
		figKey = croppedFigKey
		figMode = "image"
	case prev != nil:
		figKey = prev.FigureImageKey
		if prev.FigureMode != "" {
			figMode = prev.FigureMode
		}
	}

	finalQID := strPtrOrNil(effQID)
	if finalQID == nil && prev != nil {
		finalQID = prev.QuestionID
	}
	canUseDraft := isDraftPQ && (finalQID == nil || (slotPtr != nil && deref(slotPtr.QuestionID) == *finalQID))
	if canUseDraft {
		if dq, ok := p.DraftByNo[normalizeQuestionNo(qr.QuestionNo)]; ok {
			if sTrim := strings.TrimSpace(dq.StemLatex); sTrim != "" {
				stem = sTrim
			}
			if p.Batch.ShowAnswers && !hideAnalysis && analysis == "" && dq.AnalysisLatex != "" {
				analysis = dq.AnalysisLatex
			}
		}
		if figSvg == nil && p.TeacherMistake != nil && p.TeacherMistake.FigureSvg != nil {
			figSvg = p.TeacherMistake.FigureSvg
		}
		if p.TeacherMistake != nil && p.TeacherMistake.FigureImageKey != nil && (slotPtr == nil || (slotPtr.FigureImageKey == nil && slotPtr.FigureSvg == nil)) {
			figMode = p.TeacherMistake.FigureMode
		}
	}
	if !p.Batch.ShowAnswers {
		analysis = ""
	}

	normText := papers.NormalizeLatexForSearch(stem, origKP)
	textUnchanged := prev != nil && prev.NormalizedText == normText
	vecLit, embSpace := "", ""
	preserveVec := false
	if textUnchanged {
		preserveVec = true
		embSpace = prev.EmbeddingSpace
	} else {
		vecLit, embSpace = computeLocalOrEmptyVector(firstNonEmpty(normText, stem), p.AutoLocalEmbed)
	}

	id := uuid.NewString()
	createdAt := p.Stamp
	title := "第 " + qr.QuestionNo + " 题"
	if prev != nil {
		id = prev.ID
		createdAt = prev.CreatedAt
		title = prev.Title
	}
	qrIDPtr := &qr.ID
	var pqIDPtr *string
	if matchedSlot != nil {
		idCopy := matchedSlot.ID
		pqIDPtr = &idCopy
	}
	wrongLatex := qr.StudentAnswerLatex
	if preserveLatest {
		idCopy := latestQR.ID
		qrIDPtr = &idCopy
		pqIDPtr = prev.PaperQuestionID
		wrongLatex = prev.StudentWrongLatex
	}

	saved, err := qtx.UpsertMistakeWithVector(ctx, sqlcgen.UpsertMistakeWithVectorParams{
		ID: id, OwnerID: p.StudentID, QuestionResultID: qrIDPtr, PaperQuestionID: pqIDPtr,
		QuestionID: finalQID, Title: title, StemLatex: stem, StudentWrongLatex: wrongLatex,
		AnalysisLatex: analysis, FigureSvg: figSvg, FigureImageKey: figKey, FigureMode: figMode,
		TopicIds: mustJSON(topicIDs), Favorite: fav, Mastered: nextMastered,
		Corrections: mustJSON(corrs), SimilarItems: similarRaw, AttemptCount: nextAttemptCount,
		HistoryResultIds: mustJSON(nextHist), NormalizedText: normText,
		Column21: vecLit, EmbeddingSpace: embSpace, CreatedAt: createdAt, UpdatedAt: p.Stamp, Column25: preserveVec,
	})
	if err != nil {
		return "", false, err
	}
	needsIndex := !saved.HasEmbedding && !p.AutoLocalEmbed
	return saved.ID, needsIndex, nil
}
