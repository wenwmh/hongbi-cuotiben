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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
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
	EmbeddingOff       bool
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
		OwnerID: p.StudentID, Column2: []string{qr.ID},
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

	slotID := firstNonEmpty(deref(qr.PaperQuestionID), deref(qr.PaperItemID))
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
		effQID = slotPtr.QuestionID
	}

	var candIDs []string
	for _, m := range byRes {
		candIDs = append(candIDs, m.ID)
	}
	if effQID != "" {
		rows, qErr := qtx.ListMistakesLiteByOwnerAndQuestionIDs(ctx, sqlcgen.ListMistakesLiteByOwnerAndQuestionIDsParams{
			OwnerID: p.StudentID, Column2: []string{effQID},
		})
		if qErr != nil {
			return "", false, qErr
		}
		for _, r := range rows {
			candIDs = append(candIDs, r.ID)
		}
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

	if !isConfirmedWrongResult(qr.Status, qr.Verdict, qr.QuestionNo, qr.Score, qr.MaxScore, qr.ReviewHold, qr.Recheck) {
		if err := pruneCorrectAttemptTx(ctx, qtx, p, qr.ID, locked); err != nil {
			return "", false, err
		}
		return "", false, nil
	}

	var qMatch, rMatch *sqlcgen.GetMistakeLiteByIDRow
	for i := range locked {
		if effQID != "" && deref(locked[i].QuestionID) == effQID && qMatch == nil {
			qMatch = &locked[i]
		}
		if (deref(locked[i].QuestionResultID) == qr.ID || containsStr(extractMistakeHistory(locked[i]), qr.ID)) && rMatch == nil {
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
		var lErr error
		slotPtr, lErr = lookupOwnedSlotTx(ctx, qtx, *existing.PaperQuestionID, p.Batch.OwnerID, p.PQByID)
		if lErr != nil {
			return "", false, lErr
		}
	}
	matchedSlot := matchingSlot(qidForMatch, slotPtr)
	var poolPtr *sqlcgen.ListPoolQuestionsLiteByIDsRow
	if matchedSlot == nil && qidForMatch != nil && *qidForMatch != "" {
		var lErr error
		poolPtr, lErr = lookupOwnedPoolQuestionTx(ctx, qtx, *qidForMatch, p.Batch.OwnerID, p.PoolByID)
		if lErr != nil {
			return "", false, lErr
		}
	}

	var prev *sqlcgen.GetMistakeLiteByIDRow
	if existing != nil {
		hm := historicalMistakeView(*existing, &qr, slotPtr, poolPtr)
		prev = &hm
	}

	topicIDs, corrs, similarRaw, fav, absorbedHist, err := mergeMistakeStateTx(ctx, qtx, prev, absorbed, p.RetiredFigureKeys)
	if err != nil {
		return "", false, err
	}

	prevHist := []string{}
	if prev != nil {
		prevHist = extractMistakeHistory(*prev)
	}
	orderedRaw := append(append([]string{}, prevHist...), absorbedHist...)
	if prev != nil && absorbed != nil && prev.QuestionResultID != nil && *prev.QuestionResultID != qr.ID {
		prevQR, gErr := qtx.GetQuestionResultByID(ctx, *prev.QuestionResultID)
		if gErr != nil && !db.IsNotFound(gErr) {
			return "", false, gErr
		}
		if gErr == nil && prevQR.UpdatedAt.After(qr.UpdatedAt) {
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

	preserveLatest, latestQR, latestHidesAnalysis, err := checkPreserveLatestAttemptTx(ctx, qtx, prev, isNewAttempt, nextHist, qr.ID)
	if err != nil {
		return "", false, err
	}

	var origStem, origAnalysis, origFigMode, origFigKind string
	var origFigSvg, origFigKey *string
	var origKP []string
	hasOrig := false
	suppressAI := false
	if matchedSlot != nil {
		hasOrig = true
		origFigKind = matchedSlot.FigureKind
		origStem, origAnalysis = matchedSlot.StemLatex, matchedSlot.AnalysisLatex
		if isPaperSlotUnverified(matchedSlot) {
			origAnalysis = ""
			suppressAI = true
		} else if pqPool, ok := p.PoolByID[matchedSlot.QuestionID]; ok && isPoolQuestionUnverified(&pqPool) {
			origAnalysis = ""
			suppressAI = true
		}
		origFigSvg = matchedSlot.FigureSvg
		origFigKey = figurepolicy.ReusableImageKey(matchedSlot.FigureKind, matchedSlot.FigureImageKey)
		origFigMode = matchedSlot.FigureMode
		origKP = parseStringSlice(matchedSlot.KnowledgePoints)
	} else if poolPtr != nil {
		hasOrig = true
		origFigKind = poolPtr.FigureKind
		origStem, origAnalysis = poolPtr.StemLatex, poolPtr.AnalysisLatex
		if isPoolQuestionUnverified(poolPtr) {
			origAnalysis = ""
			suppressAI = true
		}
		origFigSvg = poolPtr.FigureSvg
		origFigKey = figurepolicy.ReusableImageKey(poolPtr.FigureKind, poolPtr.FigureImageKey)
		origFigMode = poolPtr.FigureMode
		origKP = parseStringSlice(poolPtr.KnowledgePoints)
	}

	isDraftPQ := (!p.BatchHasFormal && slotPtr != nil && (qr.QuestionID == nil || slotPtr.QuestionID == deref(qr.QuestionID))) ||
		(slotID == "" && (qr.QuestionID == nil || *qr.QuestionID == ""))
	var croppedFigKey *string
	if p.Batch.ShowAnswers && isDraftPQ && (slotPtr == nil || (slotPtr.FigureImageKey == nil && slotPtr.FigureSvg == nil)) && p.TeacherMistake != nil {
		cropKind := origFigKind
		if cropKind == "" {
			cropKind = "none"
		}
		croppedFigKey = figurepolicy.ReusableImageKey(cropKind, p.TeacherMistake.FigureImageKey)
	}

	stem := origStem
	if !hasOrig {
		if prev != nil && prev.StemLatex != "" {
			stem = prev.StemLatex
		} else {
			stem = deref(qr.WrongExcerptLatex)
		}
	}

	protectLatestAnalysis := preserveLatest && !latestHidesAnalysis && !suppressAI
	hideAnalysis := (!p.Batch.ShowAnswers && !protectLatestAnalysis) || (preserveLatest && latestHidesAnalysis) || suppressAI
	analysis := ""
	if !hideAnalysis {
		if preserveLatest {
			if !p.Batch.ShowAnswers {
				analysis = derefMistakeAnalysis(prev)
			} else {
				analysis = firstNonEmpty(derefMistakeAnalysis(prev), origAnalysis)
			}
		} else {
			analysis = firstNonEmpty(origAnalysis, derefMistakeAnalysis(prev))
		}
	}

	var figSvg *string
	var figKey *string
	figMode := "auto"
	if !p.Batch.ShowAnswers {
		if prev != nil {
			figSvg = prev.FigureSvg
			figKey = prev.FigureImageKey
			if prev.FigureMode != "" {
				figMode = prev.FigureMode
			}
		}
	} else {
		if hasOrig {
			figSvg = origFigSvg
		} else if prev != nil {
			figSvg = prev.FigureSvg
		}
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
	}

	finalQID := strPtrOrNil(effQID)
	if finalQID == nil && prev != nil {
		finalQID = prev.QuestionID
	}
	canUseDraft := isDraftPQ && (finalQID == nil || (slotPtr != nil && slotPtr.QuestionID == *finalQID))
	if canUseDraft {
		if dq, ok := p.DraftByNo[normalizeQuestionNo(qr.QuestionNo)]; ok {
			if sTrim := strings.TrimSpace(dq.StemLatex); sTrim != "" {
				stem = sTrim
			}
		}
		if p.Batch.ShowAnswers {
			if figSvg == nil && p.TeacherMistake != nil && p.TeacherMistake.FigureSvg != nil {
				figSvg = p.TeacherMistake.FigureSvg
			}
			if p.TeacherMistake != nil && croppedFigKey != nil && (slotPtr == nil || (slotPtr.FigureImageKey == nil && slotPtr.FigureSvg == nil)) {
				figMode = p.TeacherMistake.FigureMode
			}
		}
	}
	if (!p.Batch.ShowAnswers && !protectLatestAnalysis) || hasUnresolvedAnalysisTextWarning(analysis) {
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
		vecLit, embSpace = computeLocalOrEmptyVector(firstNonEmpty(normText, stem), p.AutoLocalEmbed && !p.EmbeddingOff)
	}

	id := uuid.NewString()
	createdAt := p.Stamp
	title := "第 " + qr.QuestionNo + " 题"
	if prev != nil {
		id, createdAt, title = prev.ID, prev.CreatedAt, prev.Title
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
		qrIDPtr, pqIDPtr, wrongLatex = &idCopy, prev.PaperQuestionID, prev.StudentWrongLatex
	}

	finalQID, pqIDPtr, err = sanitizeMistakeFKsTx(ctx, qtx, finalQID, pqIDPtr)
	if err != nil {
		return "", false, err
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
	needsIndex := !saved.HasEmbedding && !p.AutoLocalEmbed && !p.EmbeddingOff
	return saved.ID, needsIndex, nil
}

func derefMistakeAnalysis(m *sqlcgen.GetMistakeLiteByIDRow) string {
	if m == nil {
		return ""
	}
	return m.AnalysisLatex
}

func mergeMistakeStateTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	prev, absorbed *sqlcgen.GetMistakeLiteByIDRow,
	retiredFig *[]string,
) ([]string, []CorrectionRecord, []byte, bool, []string, error) {
	topicIDs := []string{}
	corrs := []CorrectionRecord{}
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
			*retiredFig = append(*retiredFig, *absorbed.FigureImageKey)
		}
		if err := qtx.DeleteMistakeByID(ctx, absorbed.ID); err != nil {
			return nil, nil, nil, false, nil, err
		}
	}
	if corrs == nil {
		corrs = []CorrectionRecord{}
	}
	return topicIDs, corrs, similarRaw, fav, absorbedHist, nil
}
