package grading

import (
	"context"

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

	if !isWrongVerdict(res.Verdict) {
		if res.Verdict == "correct" {
			if err := handleStudentCorrectMistakeTx(ctx, q, opts, res, locked); err != nil {
				return nil, err
			}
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
		mergedCorrs = mergeJSONArrays(mergedCorrs, absorbed.Corrections)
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
	rawHist := append(append([]string(nil), prevHist...), absorbedHist...)
	baseHist := normalizeHistoryResultIDs(rawHist)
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

	stem := ""
	if orig != nil {
		stem = orig.StemLatex
	} else if prev != nil && prev.StemLatex != "" {
		stem = prev.StemLatex
	} else if res.WrongExcerptLatex != nil {
		stem = *res.WrongExcerptLatex
	}
	analysis := ""
	if !opts.HideAnalysis {
		if orig != nil && orig.AnalysisLatex != "" {
			analysis = orig.AnalysisLatex
		} else if prev != nil && prev.AnalysisLatex != "" {
			analysis = prev.AnalysisLatex
		} else {
			analysis = res.Comment
		}
	}
	figKey, figMode, figSvg := resolveMistakeFigure(orig, prev, opts.CroppedFigureKey, opts.RetiredFigures)
	var kps []string
	if orig != nil {
		kps = orig.KnowledgePoints
	}
	normText := papers.NormalizeLatexForSearch(stem, kps)
	textUnchanged := prev != nil && prev.NormalizedText == normText
	updateEmb, embedLit, embSpace := resolveMistakeEmbedding(ctx, q, opts.OwnerID, stem, normText, textUnchanged, prev)

	m := buildBaseMistakeRow(opts.OwnerID, res, paperQID, effQID, prev, opts.Now)
	m.AttemptCount = int32(max(1, len(nextHist)))
	m.HistoryResultIds = mustJSON(nextHist)
	m.StemLatex = stem
	m.StudentWrongLatex = res.StudentAnswerLatex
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
		rem := make([]string, 0, len(hist))
		for _, rid := range hist {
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
			if isWrongVerdict(qr.Verdict) {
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
			if fbBatch, bErr := q.GetBatchByID(ctx, fbSub.BatchID); bErr == nil && fbBatch.Published && fbBatch.ShowAnswers {
				if fbOrig != nil && fbOrig.AnalysisLatex != "" {
					fbAnalysis = fbOrig.AnalysisLatex
				} else if base.AnalysisLatex != "" {
					fbAnalysis = base.AnalysisLatex
				} else {
					fbAnalysis = fbQR.Comment
				}
			}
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
