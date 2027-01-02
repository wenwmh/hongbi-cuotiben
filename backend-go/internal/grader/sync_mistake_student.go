package grader

import (
	"context"
	"encoding/json"
	"sort"

	"github.com/google/uuid"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func extractMistakeHistory(m mistakeSnapshot) []string {
	if len(m.HistoryResultIDs) > 0 {
		return normalizeHistoryIDs(m.HistoryResultIDs)
	}
	if m.QuestionResultID != nil && *m.QuestionResultID != "" {
		return []string{*m.QuestionResultID}
	}
	return nil
}

// syncStudentMistakeTx implements student-side mistake deduplication, rollback, asset merge,
// and preserveLatest anti-leak parity with apps/worker/src/results.ts:374-545.
func syncStudentMistakeTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	ownerID string,
	res sqlcgen.QuestionResult,
	slot *sqlcgen.ListPaperQuestionsByPaperIDRow,
	effQID *string,
	locked []mistakeSnapshot,
	autoLocalEmbed bool,
	croppedFigureKey *string,
	hideAnalysis bool,
) (*SyncMistakeOut, error) {
	out := &SyncMistakeOut{}
	var qMatch, rMatch *mistakeSnapshot
	for i := range locked {
		if effQID != nil && derefStr(locked[i].QuestionID) == *effQID && qMatch == nil {
			qMatch = &locked[i]
		}
		if derefStr(locked[i].QuestionResultID) == res.ID && rMatch == nil {
			rMatch = &locked[i]
		}
	}
	existing := qMatch
	var absorbed *mistakeSnapshot
	if existing != nil {
		if rMatch != nil && rMatch.ID != existing.ID {
			absorbed = rMatch
		}
	} else {
		existing = rMatch
	}

	if !isConfirmedWrongResultTx(ctx, q, res) {
		batchShowAnswers := !hideAnalysis
		if batchShowAnswers && res.SubmissionID != "" {
			if sub, serr := q.GetSubmissionByID(ctx, res.SubmissionID); serr == nil {
				if b, berr := q.GetBatchByID(ctx, sub.BatchID); berr == nil {
					batchShowAnswers = b.Published && b.ShowAnswers
				}
			}
		}
		if err := rollbackStudentMistakesOnCorrectTx(ctx, q, ownerID, res.ID, locked, out, batchShowAnswers); err != nil {
			return out, err
		}
		return out, nil
	}

	src := resolveMistakeSourceTx(ctx, q, res, slot, existing)
	var absorbedHist []string
	var mergedTopics, mergedCorrs, mergedSim []byte
	mergedFav := false
	if existing != nil {
		mergedTopics = nonEmptyArrayBytes(existing.TopicIDs)
		mergedCorrs = nonEmptyArrayBytes(existing.Corrections)
		mergedSim = nonEmptyArrayBytes(existing.SimilarItems)
		mergedFav = existing.Favorite
	} else {
		mergedTopics, mergedCorrs, mergedSim = []byte("[]"), []byte("[]"), []byte("[]")
	}
	if absorbed != nil {
		absorbedHist = extractMistakeHistory(*absorbed)
		mergedTopics = mustMarshalNoEscape(uniqueStrings(append(parseStringSliceJSON(mergedTopics), parseStringSliceJSON(absorbed.TopicIDs)...)))
		mergedCorrs = mergeCorrectionsBytes(mergedCorrs, absorbed.Corrections)
		mergedSim = mergeJSONArrayBytes(mergedSim, absorbed.SimilarItems)
		mergedFav = mergedFav || absorbed.Favorite
		if absorbed.FigureImageKey != nil && (existing == nil || derefStr(existing.FigureImageKey) != *absorbed.FigureImageKey) {
			out.RetiredFigureKeys = append(out.RetiredFigureKeys, *absorbed.FigureImageKey)
		}
		if err := q.DeleteMistakeByID(ctx, absorbed.ID); err != nil {
			return out, err
		}
	}

	var prevHist []string
	if existing != nil {
		prevHist = extractMistakeHistory(*existing)
	}
	orderedRaw := append(append([]string(nil), prevHist...), absorbedHist...)
	if existing != nil && absorbed != nil && existing.QuestionResultID != nil && *existing.QuestionResultID != res.ID {
		if prevLatest, err := q.GetQuestionResultByID(ctx, *existing.QuestionResultID); err == nil && prevLatest.UpdatedAt.After(res.UpdatedAt) {
			orderedRaw = append(append([]string(nil), absorbedHist...), prevHist...)
		}
	}
	baseHist := normalizeHistoryIDs(orderedRaw)
	isNewAttempt := !containsStr(baseHist, res.ID)
	nextHist := baseHist
	if isNewAttempt {
		nextHist = normalizeHistoryIDs(append(baseHist, res.ID))
	}

	// Anti-leak guard for historical attempt regrade: never roll back pointer or expose answers
	// if a newer wrong attempt exists whose batch has showAnswers=false.
	preserveLatest := false
	latestHidesAnalysis := false
	var latestQR *sqlcgen.QuestionResult
	if existing != nil && !isNewAttempt && len(nextHist) > 0 && nextHist[len(nextHist)-1] != res.ID {
		if lqr, err := q.GetQuestionResultByID(ctx, nextHist[len(nextHist)-1]); err == nil && isConfirmedWrongResultTx(ctx, q, lqr) {
			preserveLatest = true
			latestQR = &lqr
			latestHidesAnalysis = true
			if lSub, serr := q.GetSubmissionByID(ctx, lqr.SubmissionID); serr == nil {
				if lBatch, berr := q.GetBatchByID(ctx, lSub.BatchID); berr == nil {
					latestHidesAnalysis = !lBatch.Published || !lBatch.ShowAnswers
				}
			}
		}
	}

	stem := src.StemLatex
	if !src.HasOriginal {
		if existing != nil && existing.StemLatex != "" {
			stem = existing.StemLatex
		} else if res.WrongExcerptLatex != nil {
			stem = *res.WrongExcerptLatex
		}
	}
	effHideAnalysis := hideAnalysis
	if preserveLatest {
		effHideAnalysis = hideAnalysis || latestHidesAnalysis
	}
	analysis := ""
	if !effHideAnalysis && !src.SuppressAIAnalysis {
		prevAna := ""
		if existing != nil {
			prevAna = existing.AnalysisLatex
		}
		if preserveLatest {
			analysis = firstNonEmpty(prevAna, src.AnalysisLatex)
		} else {
			analysis = firstNonEmpty(src.AnalysisLatex, prevAna)
		}
		if hasUnresolvedAIWarningText(analysis) {
			analysis = ""
		}
	}

	figSvg := src.FigureSvg
	if !src.HasOriginal && existing != nil {
		figSvg = existing.FigureSvg
	}
	var figKey *string
	figMode := "auto"
	if src.HasOriginal && (src.FigureImageKey != nil || src.FigureSvg != nil || croppedFigureKey == nil) {
		figKey = src.FigureImageKey
		figMode = firstNonEmpty(src.FigureMode, "auto")
		if existing != nil && existing.FigureImageKey != nil && derefStr(figKey) != *existing.FigureImageKey {
			out.RetiredFigureKeys = append(out.RetiredFigureKeys, *existing.FigureImageKey)
		}
	} else if croppedFigureKey != nil && *croppedFigureKey != "" {
		if existing != nil && existing.FigureImageKey != nil && *croppedFigureKey != *existing.FigureImageKey {
			out.RetiredFigureKeys = append(out.RetiredFigureKeys, *existing.FigureImageKey)
		}
		figKey = croppedFigureKey
		figMode = "image"
	} else if existing != nil {
		figKey = existing.FigureImageKey
		figMode = existing.FigureMode
	}

	normText := agent.NormalizeLatexForSearch(stem, src.KnowledgePoints)
	textUnchanged := existing != nil && existing.NormalizedText == normText
	vecLit, embSpace := "", ""
	if !textUnchanged && autoLocalEmbed {
		vecLit = pgvector.NewVector(agent.LocalTextEmbedding1536(firstNonEmpty(normText, stem))).String()
		embSpace = agent.LocalEmbeddingSpace
	}

	mistakeID := uuid.NewString()
	title := "第 " + res.QuestionNo + " 题"
	mastered := false
	createdAt := NextMonotonicTime()
	if existing != nil {
		mistakeID, title, mastered, createdAt = existing.ID, existing.Title, existing.Mastered, existing.CreatedAt
		if isNewAttempt && mastered {
			mastered = false
		}
	}
	if effQID == nil && existing != nil {
		effQID = existing.QuestionID
	}
	targetQRID := &res.ID
	targetWrong := res.StudentAnswerLatex
	targetPQID := src.PaperQuestionID
	if preserveLatest && latestQR != nil {
		lid := latestQR.ID
		targetQRID = &lid
		targetWrong = latestQR.StudentAnswerLatex
		if existing != nil && existing.PaperQuestionID != nil {
			targetPQID = existing.PaperQuestionID
		}
	}
	saved, err := q.UpsertMistake(ctx, sqlcgen.UpsertMistakeParams{
		ID: mistakeID, OwnerID: ownerID, QuestionResultID: targetQRID, PaperQuestionID: targetPQID,
		QuestionID: effQID, Title: title, StemLatex: stem, StudentWrongLatex: targetWrong,
		AnalysisLatex: analysis, FigureSvg: figSvg, FigureImageKey: figKey, FigureMode: figMode,
		TopicIds: mergedTopics, Favorite: mergedFav, Mastered: mastered, Corrections: mergedCorrs,
		SimilarItems: mergedSim, AttemptCount: int32(max(1, len(nextHist))),
		HistoryResultIds: mustMarshalNoEscape(nextHist), NormalizedText: normText,
		Column21: vecLit, EmbeddingSpace: embSpace, CreatedAt: createdAt, UpdatedAt: NextMonotonicTime(),
		Column25: textUnchanged,
	})
	if err != nil {
		return out, err
	}
	out.MistakeID = saved.ID
	out.FigureImageKey = saved.FigureImageKey
	return out, nil
}

func rollbackStudentMistakesOnCorrectTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	ownerID, resultID string,
	targets []mistakeSnapshot,
	out *SyncMistakeOut,
	batchShowAnswers bool,
) error {
	for i := range targets {
		t := targets[i]
		curHist := extractMistakeHistory(t)
		// Never delete standalone student mistakes that do not contain resultID!
		if !containsStr(curHist, resultID) {
			continue
		}
		var remaining []string
		for _, rid := range curHist {
			if rid != resultID {
				remaining = append(remaining, rid)
			}
		}
		var aliveHist []string
		aliveByID := make(map[string]sqlcgen.QuestionResult)
		if len(remaining) > 0 {
			if rows, err := q.ListQuestionResultsByIDs(ctx, remaining); err == nil {
				for _, r := range rows {
					if isConfirmedWrongResultTx(ctx, q, r) {
						aliveByID[r.ID] = r
					}
				}
			}
			for _, rid := range remaining {
				if _, ok := aliveByID[rid]; ok {
					aliveHist = append(aliveHist, rid)
				}
			}
		}
		if len(aliveHist) == 0 {
			if hasNonEmptyJSONArr(t.Corrections) {
				retainedAna := t.AnalysisLatex
				retainedCorrs := nonEmptyArrayBytes(t.Corrections)
				if !batchShowAnswers {
					retainedAna = ""
					retainedCorrs = scrubCorrectionsAIReviewJSON(retainedCorrs)
				}
				if hasUnresolvedAIWarningText(retainedAna) {
					retainedAna = ""
				}
				_, err := q.UpsertMistake(ctx, sqlcgen.UpsertMistakeParams{
					ID: t.ID, OwnerID: ownerID, QuestionResultID: nil, PaperQuestionID: nil,
					QuestionID: t.QuestionID, Title: t.Title, StemLatex: t.StemLatex,
					StudentWrongLatex: t.StudentWrongLatex, AnalysisLatex: retainedAna,
					FigureSvg: t.FigureSvg, FigureImageKey: t.FigureImageKey, FigureMode: t.FigureMode,
					TopicIds: nonEmptyArrayBytes(t.TopicIDs), Favorite: t.Favorite, Mastered: t.Mastered,
					Corrections: retainedCorrs, SimilarItems: nonEmptyArrayBytes(t.SimilarItems),
					AttemptCount: 1, HistoryResultIds: []byte("[]"),
					NormalizedText: t.NormalizedText, Column21: "", EmbeddingSpace: t.EmbeddingSpace,
					CreatedAt: t.CreatedAt, UpdatedAt: NextMonotonicTime(t.UpdatedAt), Column25: true,
				})
				if err != nil {
					return err
				}
				continue
			}
			if t.FigureImageKey != nil && *t.FigureImageKey != "" {
				out.RetiredFigureKeys = append(out.RetiredFigureKeys, *t.FigureImageKey)
			}
			out.RetiredCorrectionKeys = append(out.RetiredCorrectionKeys, collectCorrectionKeys(t.Corrections)...)
			if err := q.DeleteMistakeByID(ctx, t.ID); err != nil {
				return err
			}
			continue
		}
		fbID := aliveHist[len(aliveHist)-1]
		fbQR := aliveByID[fbID]
		fbAsUpsert := sqlcgen.QuestionResult(fbQR)
		fbSrc := resolveMistakeSourceTx(ctx, q, fbAsUpsert, nil, &t)
		fbAnalysis := computeStudentFallbackAnalysisTx(ctx, q, ownerID, fbQR, fbSrc, t.AnalysisLatex)
		_, err := q.UpsertMistake(ctx, sqlcgen.UpsertMistakeParams{
			ID: t.ID, OwnerID: ownerID, QuestionResultID: &fbQR.ID, PaperQuestionID: fbSrc.PaperQuestionID,
			QuestionID: t.QuestionID, Title: t.Title, StemLatex: t.StemLatex,
			StudentWrongLatex: fbQR.StudentAnswerLatex, AnalysisLatex: fbAnalysis,
			FigureSvg: t.FigureSvg, FigureImageKey: t.FigureImageKey, FigureMode: t.FigureMode,
			TopicIds: nonEmptyArrayBytes(t.TopicIDs), Favorite: t.Favorite, Mastered: t.Mastered,
			Corrections: nonEmptyArrayBytes(t.Corrections), SimilarItems: nonEmptyArrayBytes(t.SimilarItems),
			AttemptCount: int32(len(aliveHist)), HistoryResultIds: mustMarshalNoEscape(aliveHist),
			NormalizedText: t.NormalizedText, Column21: "", EmbeddingSpace: t.EmbeddingSpace,
			CreatedAt: t.CreatedAt, UpdatedAt: NextMonotonicTime(t.UpdatedAt), Column25: true,
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func computeStudentFallbackAnalysisTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	studentID string,
	fbQR sqlcgen.QuestionResult,
	fbSrc mistakeSourceInfo,
	prevAnalysis string,
) string {
	fbSub, err := q.GetSubmissionByID(ctx, fbQR.SubmissionID)
	if err != nil {
		return ""
	}
	fbBatch, err := q.GetBatchByID(ctx, fbSub.BatchID)
	if err != nil || !fbBatch.Published || !fbBatch.ShowAnswers {
		return ""
	}
	asgns, err := q.ListAssignmentsByBatchIDs(ctx, []string{fbBatch.ID})
	if err == nil && len(asgns) > 0 {
		asgnIDs := make([]string, 0, len(asgns))
		for _, a := range asgns {
			asgnIDs = append(asgnIDs, a.ID)
		}
		asList, aerr := q.ListAssignmentSubmissionsByAssignmentAndStudent(ctx, sqlcgen.ListAssignmentSubmissionsByAssignmentAndStudentParams{
			Column1: asgnIDs, StudentID: studentID,
		})
		returned := false
		if aerr == nil {
			for _, as := range asList {
				if as.State == "returned" && derefStr(as.SubmissionID) == fbSub.ID {
					returned = true
					break
				}
			}
		}
		if !returned {
			return ""
		}
	}
	if fbSrc.SuppressAIAnalysis {
		return ""
	}
	res := firstNonEmpty(fbSrc.AnalysisLatex, prevAnalysis)
	if hasUnresolvedAIWarningText(res) {
		return ""
	}
	return res
}

func scrubCorrectionsAIReviewJSON(raw []byte) []byte {
	var arr []map[string]any
	if err := json.Unmarshal(nonEmptyArrayBytes(raw), &arr); err != nil || len(arr) == 0 {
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
	return mustMarshalNoEscape(arr)
}

func mergeCorrectionsBytes(a, b []byte) []byte {
	all := append(parseCorrectionsJSON(a), parseCorrectionsJSON(b)...)
	sort.SliceStable(all, func(i, j int) bool { return all[i].CreatedAt < all[j].CreatedAt })
	return mustMarshalNoEscape(all)
}

func mergeJSONArrayBytes(a, b []byte) []byte {
	var xs, ys []json.RawMessage
	_ = json.Unmarshal(nonEmptyArrayBytes(a), &xs)
	_ = json.Unmarshal(nonEmptyArrayBytes(b), &ys)
	all := append(xs, ys...)
	if all == nil {
		all = []json.RawMessage{}
	}
	return mustMarshalNoEscape(all)
}
