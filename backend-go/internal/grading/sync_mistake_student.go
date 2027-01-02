package grading

import (
	"context"
	"encoding/json"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func syncStudentMistakeLockedTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	opts syncMistakeOpts,
	res sqlcgen.QuestionResult,
	effQID *string,
	locked []MistakeRow,
) (*MistakeRow, error) {
	var qMatch, rMatch *MistakeRow
	for i := range locked {
		if effQID != nil && locked[i].QuestionID != nil && *locked[i].QuestionID == *effQID && qMatch == nil {
			qMatch = &locked[i]
		}
		if locked[i].QuestionResultID != nil && *locked[i].QuestionResultID == res.ID && rMatch == nil {
			rMatch = &locked[i]
		}
	}
	existing := qMatch
	if existing == nil {
		existing = rMatch
	}
	var absorbed *MistakeRow
	if qMatch != nil && rMatch != nil && qMatch.ID != rMatch.ID {
		absorbed = rMatch
	}

	if !isConfirmedWrongResultTx(ctx, q, res) {
		if err := handleStudentCorrectMistakeTx(ctx, q, opts, res, locked); err != nil {
			return nil, err
		}
		return nil, nil
	}

	orig, paperQID, prev, err := resolveMistakeSourceTx(ctx, q, res, opts.Slot, existing)
	if err != nil {
		return nil, err
	}
	absorbedHist := extractMistakeHistory(absorbed)
	var mergedTopics, mergedCorrs, mergedSim []byte
	mergedFav := false
	if prev != nil {
		mergedTopics, mergedCorrs, mergedSim, mergedFav = prev.TopicIds, prev.Corrections, prev.SimilarItems, prev.Favorite
	}
	if absorbed != nil {
		mergedTopics = mergeUniqueStringJSON(mergedTopics, absorbed.TopicIds)
		mergedCorrs = mergeSortedCorrectionsJSON(mergedCorrs, absorbed.Corrections)
		mergedSim = mergeJSONArrays(mergedSim, absorbed.SimilarItems)
		mergedFav = mergedFav || absorbed.Favorite
		if absorbed.FigureImageKey != nil && (prev == nil || prev.FigureImageKey == nil || *absorbed.FigureImageKey != *prev.FigureImageKey) {
			if opts.RetiredFigures != nil {
				*opts.RetiredFigures = append(*opts.RetiredFigures, *absorbed.FigureImageKey)
			}
		}
		if err := q.DeleteMistakeByID(ctx, absorbed.ID); err != nil {
			return nil, err
		}
	}

	prevHist := extractMistakeHistory(prev)
	orderedRawHist := append(append([]string(nil), prevHist...), absorbedHist...)
	if prev != nil && absorbed != nil && prev.QuestionResultID != nil && *prev.QuestionResultID != res.ID {
		if prevLatestQR, lErr := q.GetQuestionResultByID(ctx, *prev.QuestionResultID); lErr == nil && prevLatestQR.UpdatedAt.After(res.UpdatedAt) {
			orderedRawHist = append(append([]string(nil), absorbedHist...), prevHist...)
		}
	}
	baseHist := normalizeHistoryResultIDs(orderedRawHist)
	isNew := true
	for _, rid := range baseHist {
		if rid == res.ID {
			isNew = false
			break
		}
	}
	nextHist := baseHist
	if isNew {
		nextHist = normalizeHistoryResultIDs(append(baseHist, res.ID))
	}
	nextMastered := false
	if prev != nil {
		nextMastered = prev.Mastered && !isNew
	}

	latestResultID := ""
	if len(nextHist) > 0 {
		latestResultID = nextHist[len(nextHist)-1]
	}
	preserveLatest := false
	var latestQR sqlcgen.QuestionResult
	latestHidesAnalysis := false
	if prev != nil && !isNew && latestResultID != "" && latestResultID != res.ID {
		if lqr, lErr := q.GetQuestionResultByID(ctx, latestResultID); lErr == nil && isConfirmedWrongResultTx(ctx, q, lqr) {
			latestQR = lqr
			preserveLatest = true
			if lsub, sErr := q.GetSubmissionByID(ctx, lqr.SubmissionID); sErr == nil {
				if lbatch, bErr := q.GetBatchByID(ctx, lsub.BatchID); bErr == nil {
					latestHidesAnalysis = !lbatch.Published || !lbatch.ShowAnswers
				} else {
					latestHidesAnalysis = true
				}
			} else {
				latestHidesAnalysis = true
			}
		}
	}

	stem := ""
	if orig != nil {
		stem = orig.StemLatex
	} else if prev != nil && prev.StemLatex != "" {
		stem = prev.StemLatex
	} else if res.WrongExcerptLatex != nil {
		stem = *res.WrongExcerptLatex
	}
	effectiveHideAnalysis := opts.HideAnalysis
	if preserveLatest {
		effectiveHideAnalysis = effectiveHideAnalysis || latestHidesAnalysis
	}
	analysis := ""
	if !effectiveHideAnalysis && (orig == nil || !orig.SuppressAIAnalysis) {
		if preserveLatest {
			if prev.AnalysisLatex != "" {
				analysis = prev.AnalysisLatex
			} else if orig != nil && orig.AnalysisLatex != "" {
				analysis = orig.AnalysisLatex
			}
		} else {
			if orig != nil && orig.AnalysisLatex != "" {
				analysis = orig.AnalysisLatex
			} else if prev != nil && prev.AnalysisLatex != "" {
				analysis = prev.AnalysisLatex
			}
		}
	}
	if hasUnverifiedAnalysisWarning(analysis, nil) {
		analysis = ""
	}
	var figKey *string
	figMode := "auto"
	var figSvg *string
	if opts.BatchShowAnswers {
		figKey, figMode, figSvg = resolveMistakeFigure(orig, prev, opts.CroppedFigureKey, opts.RetiredFigures)
	} else if prev != nil {
		figKey = prev.FigureImageKey
		if prev.FigureMode != "" {
			figMode = prev.FigureMode
		}
		figSvg = prev.FigureSvg
	}
	var kps []string
	if orig != nil {
		kps = orig.KnowledgePoints
	}
	normText := papers.NormalizeLatexForSearch(stem, kps)
	textUnchanged := prev != nil && prev.NormalizedText == normText
	updateEmb, embedLit, embSpace := resolveMistakeEmbedding(ctx, q, opts.OwnerID, stem, normText, textUnchanged, prev)

	m := buildBaseMistakeRow(opts.OwnerID, res, paperQID, effQID, prev, opts.Now)
	if preserveLatest {
		lid := latestQR.ID
		m.QuestionResultID = &lid
		m.PaperQuestionID = prev.PaperQuestionID
		m.StudentWrongLatex = prev.StudentWrongLatex
	} else {
		m.StudentWrongLatex = res.StudentAnswerLatex
	}
	m.AttemptCount = int32(max(1, len(nextHist)))
	m.HistoryResultIds = mustJSON(nextHist)
	m.StemLatex = stem
	m.AnalysisLatex = analysis
	m.FigureSvg = figSvg
	m.FigureImageKey = figKey
	m.FigureMode = figMode
	m.TopicIds = mergedTopics
	m.Corrections = mergedCorrs
	m.SimilarItems = mergedSim
	m.Favorite = mergedFav
	m.Mastered = nextMastered
	m.NormalizedText = normText
	m.EmbeddingSpace = embSpace
	saved, err := upsertMistakeRowTx(ctx, q, m, updateEmb, embedLit)
	if err != nil {
		return nil, err
	}
	return &saved, nil
}

func handleStudentCorrectMistakeTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	opts syncMistakeOpts,
	res sqlcgen.QuestionResult,
	locked []MistakeRow,
) error {
	for _, target := range locked {
		hist := extractMistakeHistory(&target)
		contains := false
		linkedAll := make([]string, 0, len(hist)+1)
		if target.QuestionResultID != nil && *target.QuestionResultID != "" {
			linkedAll = append(linkedAll, *target.QuestionResultID)
		}
		rem := make([]string, 0, len(hist))
		for _, rid := range hist {
			linkedAll = append(linkedAll, rid)
			if rid == res.ID {
				contains = true
			} else {
				rem = append(rem, rid)
			}
		}
		if !contains {
			continue
		}
		var aliveRows []sqlcgen.QuestionResult
		if len(rem) > 0 {
			var err error
			aliveRows, err = q.ListQuestionResultsByIDs(ctx, rem)
			if err != nil {
				return err
			}
		}
		aliveMap := make(map[string]sqlcgen.QuestionResult)
		for _, qr := range aliveRows {
			if isConfirmedWrongResultTx(ctx, q, qr) {
				aliveMap[qr.ID] = qr
			}
		}
		aliveHist := make([]string, 0, len(rem))
		for _, rid := range rem {
			if _, ok := aliveMap[rid]; ok {
				aliveHist = append(aliveHist, rid)
			}
		}
		if len(aliveHist) == 0 {
			if hasStudentCorrectionsJSON(target.Corrections) {
				if !opts.BatchShowAnswers || !allResultsShowAnswersTx(ctx, q, opts.OwnerID, linkedAll) {
					target.AnalysisLatex = ""
					target.Corrections = scrubCorrectionsAIReviewJSON(target.Corrections)
				} else if hasUnverifiedAnalysisWarning(target.AnalysisLatex, nil) {
					target.AnalysisLatex = ""
				}
				target.QuestionResultID = nil
				target.PaperQuestionID = nil
				target.HistoryResultIds = []byte("[]")
				target.AttemptCount = 1
				target.UpdatedAt = opts.Now
				if _, err := upsertMistakeRowTx(ctx, q, target, false, ""); err != nil {
					return err
				}
				continue
			}
			if target.FigureImageKey != nil && opts.RetiredFigures != nil {
				*opts.RetiredFigures = append(*opts.RetiredFigures, *target.FigureImageKey)
			}
			if opts.RetiredCorrs != nil {
				*opts.RetiredCorrs = append(*opts.RetiredCorrs, collectMistakeCorrectionImageKeys(&target)...)
			}
			if err := q.DeleteMistakeByID(ctx, target.ID); err != nil {
				return err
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
				fbReturned := true
				if fbAsgns, aErr := q.ListAssignmentsByBatchID(ctx, fbBatch.ID); aErr == nil && len(fbAsgns) > 0 {
					aIDs := make([]string, len(fbAsgns))
					for i, a := range fbAsgns {
						aIDs[i] = a.ID
					}
					fbReturned = false
					if asList, asErr := q.ListAssignmentSubmissionsByAssignmentIDsAndStudent(ctx, sqlcgen.ListAssignmentSubmissionsByAssignmentIDsAndStudentParams{
						Column1: aIDs, StudentID: opts.OwnerID,
					}); asErr == nil {
						for _, as := range asList {
							if as.State == "returned" && derefStr(as.SubmissionID) == fbSub.ID {
								fbReturned = true
								break
							}
						}
					}
				}
				if fbBatch.Published && fbBatch.ShowAnswers && fbReturned && (fbOrig == nil || !fbOrig.SuppressAIAnalysis) {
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
		base.UpdatedAt = opts.Now
		if _, err := upsertMistakeRowTx(ctx, q, base, false, ""); err != nil {
			return err
		}
	}
	return nil
}

func mergeSortedCorrectionsJSON(a, b []byte) []byte {
	var arrA, arrB []json.RawMessage
	_ = json.Unmarshal(rawJSONOrEmptyArray(a), &arrA)
	_ = json.Unmarshal(rawJSONOrEmptyArray(b), &arrB)
	all := append(arrA, arrB...)
	if len(all) == 0 {
		return []byte("[]")
	}
	type item struct {
		createdAt string
		raw       json.RawMessage
	}
	items := make([]item, len(all))
	for i, r := range all {
		var meta struct {
			CreatedAt string `json:"createdAt"`
		}
		_ = json.Unmarshal(r, &meta)
		items[i] = item{createdAt: meta.CreatedAt, raw: r}
	}
	sort.SliceStable(items, func(i, j int) bool {
		return items[i].createdAt < items[j].createdAt
	})
	out := make([]json.RawMessage, len(items))
	for i, it := range items {
		out[i] = it.raw
	}
	return mustJSON(out)
}
