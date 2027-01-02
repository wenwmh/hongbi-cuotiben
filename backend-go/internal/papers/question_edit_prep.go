package papers

import (
	"bytes"
	"context"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figurepolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type editPrepInput struct {
	actor       Actor
	pid         string
	qid         string
	mode        string
	req         patchPaperQuestionRequest
	expTime     time.Time
	hasExp      bool
	setSvg      bool
	valSvg      *string
	setTikz     bool
	valTikz     *string
	setCap      bool
	valCap      *string
	normParts   []QuestionPart
	normKP      []string
	normRubric  []RubricItem
	setDiagram  bool
	normDiagram []byte
	autoEmbed   bool
	now         time.Time
}

func hasNonNullJSON(raw []byte) bool {
	t := bytes.TrimSpace(raw)
	return len(t) > 0 && !bytes.Equal(t, []byte("null"))
}

func prepareQuestionEditTx(ctx context.Context, tx pgx.Tx, qtx *sqlcgen.Queries, in editPrepInput) (editWriteArgs, error) {
	prePQ, err := qtx.GetPaperQuestionByID(ctx, in.qid)
	if err != nil {
		if db.IsNotFound(err) {
			return editWriteArgs{}, errNotFound("题目不存在")
		}
		return editWriteArgs{}, err
	}
	if prePQ.PaperID != in.pid {
		return editWriteArgs{}, errNotFound("题目不存在")
	}

	var livePaper sqlcgen.Paper
	var lockedPapers map[string]sqlcgen.Paper
	var livePoolQ *sqlcgen.LockQuestionsByIDsRow
	var errataState errataLockedState

	if in.mode == "fork_variant" {
		lp, batches, err := lockPaperBatchesTx(ctx, qtx, in.pid)
		if err != nil {
			return editWriteArgs{}, err
		}
		livePaper = lp
		lockedPapers = map[string]sqlcgen.Paper{lp.ID: lp}
		if prePQ.QuestionID != "" {
			qs, err := qtx.LockQuestionsByIDs(ctx, []string{prePQ.QuestionID})
			if err != nil {
				return editWriteArgs{}, err
			}
			if len(qs) > 0 {
				livePoolQ = &qs[0]
			}
		}
		if err := assertPaperIdleTx(ctx, qtx, livePaper, batches, "试卷正在使用中，无法替换原题。请在题库另存为独立变式，保留原卷，再用变式新建试卷。"); err != nil {
			return editWriteArgs{}, err
		}
	} else {
		lq, lpMap, st, err := lockErrataPapersQuestionAndBatchesTx(ctx, tx, qtx, prePQ.QuestionID, []string{in.pid})
		if err != nil {
			return editWriteArgs{}, err
		}
		livePoolQ = lq
		lockedPapers = lpMap
		errataState = st
		lp, ok := lpMap[in.pid]
		if !ok {
			return editWriteArgs{}, errNotFound("记录不存在")
		}
		livePaper = lp
	}

	if err := checkOwner(in.actor, livePaper.OwnerID); err != nil {
		return editWriteArgs{}, err
	}
	if livePaper.Status != "done" {
		return editWriteArgs{}, errConflict("试卷尚未完成")
	}

	// Collect ALL paper_items IDs that may be touched in this transaction,
	// then lock ALL paper_items (#10) once in global COLLATE "C" order.
	pqIDsToLock := []string{in.qid}
	if in.req.No != nil {
		pItems, err := qtx.ListPaperItemsByPaperID(ctx, in.pid)
		if err != nil {
			return editWriteArgs{}, err
		}
		for _, it := range pItems {
			pqIDsToLock = append(pqIDsToLock, it.ID)
		}
	}
	if livePoolQ != nil && in.mode == "errata" {
		qItems, err := qtx.ListPaperItemsByQuestionID(ctx, livePoolQ.ID)
		if err != nil {
			return editWriteArgs{}, err
		}
		for _, it := range qItems {
			pqIDsToLock = append(pqIDsToLock, it.ID)
		}
	}

	lockedPQs, err := qtx.LockPaperQuestionsByIDs(ctx, uniqueNonEmptySorted(pqIDsToLock))
	if err != nil {
		return editWriteArgs{}, err
	}
	lockedItemByID := make(map[string]sqlcgen.PaperItem, len(lockedPQs))
	var existingItem *sqlcgen.PaperItem
	var old sqlcgen.LockPaperQuestionsByIDsRow
	foundOld := false
	for _, row := range lockedPQs {
		it := sqlcgen.PaperItem{
			ID: row.ID, PaperID: row.PaperID, QuestionID: row.QuestionID, OwnerID: row.OwnerID,
			OrderIndex: row.OrderIndex, No: row.No, MaxScore: row.MaxScore,
			PartScoresOverride: row.PartScoresOverride, RubricOverride: row.RubricOverride,
			CreatedAt: row.CreatedAt, UpdatedAt: row.ItemUpdatedAt,
		}
		lockedItemByID[row.ID] = it
		if row.ID == in.qid {
			cp := it
			existingItem = &cp
		}
		if row.ID == in.qid && row.PaperID == in.pid {
			old = row
			foundOld = true
		}
	}
	if !foundOld {
		return editWriteArgs{}, errNotFound("题目不存在")
	}
	if old.QuestionID != prePQ.QuestionID {
		return editWriteArgs{}, errLockOrderRetry
	}
	if in.hasExp && !updatedAtMatches(in.expTime, old.UpdatedAt) {
		qv := pqRowToView(
			old.ID, old.PaperID, old.OwnerID, old.QuestionID, old.OrderIndex, old.No, old.Kind, old.MaxScore,
			old.PartScoresOverride, old.StemLatex, old.OptionsJson, old.StructuredOptions, old.OptionLayout, old.Parts,
			old.AnswerLatex, old.AnalysisLatex, old.AnswerSource, old.FigureKind, old.DiagramSpec,
			old.FigureSvg, old.FigureTikz, old.FigureCaption, old.FigureImageKey, old.FigureMode,
			old.KnowledgePoints, old.Rubric, old.NormalizedText, old.HasEmbedding, old.EmbeddingSpace,
			old.CreatedAt, old.UpdatedAt,
		)
		qv.PoolStatus = old.PoolStatus
		attachPaperQuestionReadiness(&qv, old.ReviewedSvgHash, old.HasAnswerConflict, old.MathWitnessStatus, old.IsPlaceholderStem)
		return editWriteArgs{}, errPrecondition("试卷题目已发生变化，请刷新后重试", map[string]any{
			"paper":    toPaperView(livePaper),
			"question": qv,
		})
	}

	nextNo := old.No
	if in.req.No != nil {
		nextNo = strings.TrimSpace(*in.req.No)
		if nextNo == "" {
			return editWriteArgs{}, errBadRequest("数据校验失败")
		}
	}

	baseStruct := parseStructuredOptions(old.StructuredOptions)
	baseJSON := parseStringSlice(old.OptionsJson)
	baseParts := parseQuestionParts(old.Parts)
	baseKind, baseStem, baseLayout := old.Kind, old.StemLatex, old.OptionLayout
	baseAns, baseAna, baseAnsSrc := old.AnswerLatex, old.AnalysisLatex, old.AnswerSource
	baseFigKind, baseFigMode, baseDiagram := old.FigureKind, old.FigureMode, old.DiagramSpec
	baseSvg, baseTikz, baseCap, baseFigKey := old.FigureSvg, old.FigureTikz, old.FigureCaption, old.FigureImageKey
	baseKP, baseRubric := parseStringSlice(old.KnowledgePoints), parseRubricItems(old.Rubric)
	baseNormText := old.NormalizedText
	if livePoolQ != nil {
		baseStruct = parseStructuredOptions(livePoolQ.StructuredOptions)
		baseJSON = parseStringSlice(livePoolQ.OptionsJson)
		baseParts = parseQuestionParts(livePoolQ.Parts)
		baseKind, baseStem, baseLayout = livePoolQ.Kind, livePoolQ.StemLatex, livePoolQ.OptionLayout
		baseAns, baseAna, baseAnsSrc = livePoolQ.AnswerLatex, livePoolQ.AnalysisLatex, livePoolQ.AnswerSource
		baseFigKind, baseFigMode, baseDiagram = livePoolQ.FigureKind, livePoolQ.FigureMode, livePoolQ.DiagramSpec
		baseSvg, baseTikz, baseCap, baseFigKey = livePoolQ.FigureSvg, livePoolQ.FigureTikz, livePoolQ.FigureCaption, livePoolQ.FigureImageKey
		baseKP, baseRubric = parseStringSlice(livePoolQ.KnowledgePoints), parseRubricItems(livePoolQ.Rubric)
		baseNormText = livePoolQ.NormalizedText
	}
	if in.req.StructuredOptions != nil || in.req.Parts != nil {
		var inS []StructuredOption
		if in.req.StructuredOptions != nil {
			inS = *in.req.StructuredOptions
		}
		var inP []QuestionPart
		if in.req.Parts != nil {
			inP = in.normParts
		}
		if err := validateSubFigureImageKeys(baseStruct, baseParts, inS, inP); err != nil {
			return editWriteArgs{}, err
		}
	}

	nextPoolParts := nonNilParts(baseParts)
	var nextPoolDefMax, nextSlotMax float64
	var nextSlotOver map[string]float64
	if in.req.Parts != nil && (len(in.normParts) > 0 || len(baseParts) > 0) {
		if len(in.normParts) > 0 && in.req.MaxScore != nil && roundCents(*in.req.MaxScore) != roundCents(sumPartsMaxScore(in.normParts)) {
			return editWriteArgs{}, errBadRequest("复合题总分必须等于各小问分值之和")
		}
		nextPoolParts = nonNilParts(in.normParts)
		if len(in.normParts) > 0 {
			nextPoolDefMax = sumPartsMaxScore(in.normParts)
			nextSlotMax = nextPoolDefMax
		} else if in.req.MaxScore != nil {
			nextPoolDefMax, nextSlotMax = *in.req.MaxScore, *in.req.MaxScore
		} else {
			nextSlotMax, nextPoolDefMax = old.MaxScore, old.MaxScore
			if livePoolQ != nil {
				nextPoolDefMax = livePoolQ.DefaultMaxScore
			}
		}
	} else if in.req.MaxScore != nil {
		if livePoolQ != nil && in.mode == "errata" && (livePoolQ.UsageCount > 1 || len(nextPoolParts) > 0) {
			nextPoolDefMax = livePoolQ.DefaultMaxScore
			sMax, sOver, err := resolveCompositeSlotScores(nextPoolParts, livePoolQ.DefaultMaxScore, in.req.MaxScore, nil)
			if err != nil {
				return editWriteArgs{}, err
			}
			nextSlotMax, nextSlotOver = sMax, sOver
		} else {
			sMax, sOver, err := resolveCompositeSlotScores(nextPoolParts, old.MaxScore, in.req.MaxScore, nil)
			if err != nil {
				return editWriteArgs{}, err
			}
			nextPoolDefMax, nextSlotMax, nextSlotOver = sMax, sMax, sOver
		}
	} else {
		nextSlotMax, nextPoolDefMax = old.MaxScore, old.MaxScore
		if livePoolQ != nil {
			nextPoolDefMax = livePoolQ.DefaultMaxScore
		}
		if existingItem != nil {
			nextSlotMax = existingItem.MaxScore
			nextSlotOver = parsePartScoreOverrideMap(existingItem.PartScoresOverride)
		}
	}
	sanitizePartsSVG(nextPoolParts)

	nextKind, nextStemRaw := baseKind, baseStem
	if in.req.Kind != nil {
		nextKind = *in.req.Kind
	}
	if in.mode == "errata" {
		if err := checkErrataScoringContractTx(
			ctx, tx, qtx, in.pid, old, livePoolQ, lockedPapers, errataState,
			baseKind, baseParts, nextNo, nextKind, nextSlotMax, nextPoolDefMax, nextSlotOver, nextPoolParts,
		); err != nil {
			return editWriteArgs{}, err
		}
	}
	if in.req.StemLatex != nil {
		nextStemRaw = *in.req.StemLatex
	}
	nextAns, nextAna, nextAnsSrc := baseAns, baseAna, baseAnsSrc
	if in.req.AnswerLatex != nil {
		nextAns = *in.req.AnswerLatex
	}
	if in.req.AnalysisLatex != nil {
		nextAna = *in.req.AnalysisLatex
	}
	if in.req.AnswerSource != nil {
		nextAnsSrc = *in.req.AnswerSource
	}
	nextFigKind, nextFigMode, nextDiagram := baseFigKind, baseFigMode, baseDiagram
	if in.req.FigureKind != nil {
		nextFigKind = *in.req.FigureKind
		if figurepolicy.VectorOnly(baseFigKind) && !figurepolicy.VectorOnly(nextFigKind) && len(collectFigureKeys(baseFigKey, baseStruct, baseParts)) > 0 {
			return editWriteArgs{}, errBadRequest("请先清除原卷裁片")
		}
	}
	if in.req.FigureMode != nil {
		nextFigMode = *in.req.FigureMode
	}
	if in.setDiagram {
		nextDiagram = in.normDiagram
	}
	nextSvg, nextTikz, nextCap := baseSvg, baseTikz, baseCap
	if in.setSvg {
		nextSvg = in.valSvg
	}
	if in.setTikz {
		nextTikz = in.valTikz
	}
	if in.setCap {
		nextCap = in.valCap
	}
	nextKP := nonNilStrings(baseKP)
	if in.req.KnowledgePoints != nil {
		nextKP = in.normKP
	}

	// Align with apps/api/src/papers.ts:1656-1664 rubricOverride isolation on shared pool questions
	nextPoolRubric := nonNilRubric(baseRubric)
	var nextSlotRubricOver []byte
	nextSlotRubric := nextPoolRubric
	existingHasRubricOver := existingItem != nil && hasNonNullJSON(existingItem.RubricOverride)
	if existingHasRubricOver {
		nextSlotRubricOver = existingItem.RubricOverride
		nextSlotRubric = parseRubricItems(existingItem.RubricOverride)
	}
	if in.req.Rubric != nil {
		if livePoolQ != nil && livePoolQ.UsageCount > 1 && existingHasRubricOver {
			nextSlotRubricOver = mustJSON(in.normRubric)
			nextSlotRubric = in.normRubric
		} else {
			nextPoolRubric = in.normRubric
			nextSlotRubricOver = nil
			nextSlotRubric = in.normRubric
		}
	}

	cleanSvg := SanitizeSVG(nextSvg)
	hasFig := derefStr(baseFigKey) != "" || cleanSvg != nil || derefStr(nextTikz) != "" || (nextFigKind != "" && nextFigKind != "none")
	rStruct, rJSON, rLayout, err := resolvePatchOptionsInput(nextKind, in.req.StructuredOptions, in.req.OptionsJson, in.req.OptionLayout, baseStruct, baseJSON, baseLayout, hasFig)
	if err != nil {
		return editWriteArgs{}, err
	}
	if figurepolicy.ExposesPartCrop(partMedia(baseParts), partMedia(nextPoolParts), collectFigureKeys(nil, rStruct, nil)) {
		return editWriteArgs{}, errBadRequest("请先清除原卷裁片")
	}
	normStem, normJSON, normStruct, normLayout := NormalizeChoiceOptions(nextKind, nextStemRaw, rJSON, rStruct, rLayout, hasFig)
	normText := buildNormalizedSearchText(normStem, normJSON, normStruct, nextPoolParts, nextKP)
	fp := ComputeQuestionFingerprint(nextKind, normStem, normStruct, normJSON, nextPoolParts)
	textUnchanged := baseNormText == normText
	embVec, embSpace := "", ""
	if !textUnchanged && in.autoEmbed {
		embVec = LocalTextEmbeddingVectorLiteral(normText)
		embSpace = LocalEmbeddingSpace
	}

	trust := resolveEditedTrustFields(in, old, livePoolQ, normStem, nextNo, nextAna, nextAnsSrc, cleanSvg, nextPoolParts)

	stamp := nextUpdatedAt(in.now, livePaper.UpdatedAt, old.UpdatedAt)
	if livePoolQ != nil {
		stamp = nextUpdatedAt(stamp, livePoolQ.UpdatedAt)
	}
	return editWriteArgs{
		mode: in.mode, pid: in.pid, livePaper: livePaper, lockedPapers: lockedPapers,
		old: old, existingItem: existingItem, livePoolQ: livePoolQ,
		lockedItemByID: lockedItemByID, lockedPQs: lockedPQs,
		nextNo: nextNo, nextKind: nextKind, nextSlotMax: nextSlotMax,
		nextPoolDefMax: nextPoolDefMax, nextSlotOver: nextSlotOver,
		normStem: normStem, normJSON: normJSON, normStruct: normStruct, normLayout: normLayout,
		nextPoolParts: nextPoolParts, nextAns: nextAns, nextAna: nextAna, nextAnsSrc: nextAnsSrc,
		nextFigKind: nextFigKind, nextDiagram: nextDiagram, cleanSvg: cleanSvg,
		nextTikz: nextTikz, nextCap: nextCap, baseFigKey: baseFigKey, nextFigMode: nextFigMode,
		nextKP: nextKP, nextPoolRubric: nextPoolRubric, nextSlotRubricOver: nextSlotRubricOver,
		nextSlotRubric: nextSlotRubric, fp: fp, normText: normText,
		textUnchanged: textUnchanged, embVec: embVec, embSpace: embSpace,
		trust: trust, stamp: stamp, autoEmbed: in.autoEmbed, retired: make(map[string]struct{}),
	}, nil
}

func partMedia(parts []QuestionPart) []figurepolicy.PartMedia {
	media := make([]figurepolicy.PartMedia, len(parts))
	for i, part := range parts {
		media[i] = figurepolicy.PartMedia{
			ID: part.ID, Kind: part.FigureKind,
			Keys: collectFigureKeys(part.FigureImageKey, part.StructuredOptions, nil),
		}
	}
	return media
}
