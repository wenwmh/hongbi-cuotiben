package papers

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type prepSplitPart struct {
	no, kind, stem, ans, ana string
	maxScore                 float64
	optsJSON                 []string
	structOpts               []StructuredOption
	optLayout                string
	figSvg, figTikz, figCap  *string
	figImg                   *string
	figMode                  string
	kp                       []string
	fp, normText             string
	isFirst                  bool
}

func prepareSplitParts(initLive *sqlcgen.ListPaperQuestionsByPaperIDRow, otherNos map[string]bool, parts []splitPartInput) ([]prepSplitPart, []string, error) {
	initKP := parseStringSlice(initLive.KnowledgePoints)
	seenNew := make(map[string]bool, len(parts))
	prepared := make([]prepSplitPart, 0, len(parts))
	var fps []string
	for idx, part := range parts {
		no := strings.TrimSpace(part.No)
		normNo := NormalizeQuestionNo(no)
		if otherNos[normNo] || seenNew[normNo] {
			return nil, nil, errBadRequest("题号「" + no + "」重复")
		}
		seenNew[normNo] = true
		kind := initLive.Kind
		if part.Kind != nil && *part.Kind != "" {
			kind = *part.Kind
		}
		isFirst := idx == 0
		var fSvg, fTikz, fCap, fImg *string
		fMode := "auto"
		if isFirst {
			fSvg, fTikz, fCap, fImg, fMode = initLive.FigureSvg, initLive.FigureTikz, initLive.FigureCaption, initLive.FigureImageKey, initLive.FigureMode
		}
		cleanSvg := SanitizeSVG(fSvg)
		hasFig := derefStr(fImg) != "" || cleanSvg != nil || derefStr(fTikz) != ""
		nStem, nJSON, nStruct, nLayout := NormalizeChoiceOptions(kind, part.StemLatex, part.OptionsJson, nil, "auto", hasFig)
		nText := buildNormalizedSearchText(nStem, nJSON, nStruct, nil, initKP)
		fp := ComputeQuestionFingerprint(kind, nStem, nStruct, nJSON, nil)
		if fp != "" {
			fps = append(fps, fp)
		}
		prepared = append(prepared, prepSplitPart{
			no: no, kind: kind, stem: nStem, ans: part.AnswerLatex, ana: part.AnalysisLatex,
			maxScore: part.MaxScore, optsJSON: nJSON, structOpts: nStruct, optLayout: nLayout,
			figSvg: cleanSvg, figTikz: fTikz, figCap: fCap, figImg: fImg, figMode: fMode,
			kp: initKP, fp: fp, normText: nText, isFirst: isFirst,
		})
	}
	return prepared, fps, nil
}

func writeSplitSlotsTx(
	ctx context.Context, qtx *sqlcgen.Queries, livePaper sqlcgen.Paper,
	live sqlcgen.LockPaperQuestionsByPaperRow, targetIdx int,
	itemByID map[string]sqlcgen.PaperItem, prepared []prepSplitPart,
	lockedQsMap map[string]sqlcgen.LockQuestionsByIDsRow,
	retired map[string]struct{}, stamp time.Time,
) ([]PaperQuestionView, *sqlcgen.UpsertQuestionRow, []string, []string, error) {
	inserted := make([]PaperQuestionView, 0, len(prepared))
	var firstInPlacePool *sqlcgen.UpsertQuestionRow
	var indexQIDs, affectedQIDs []string
	if live.QuestionID != nil && *live.QuestionID != "" {
		affectedQIDs = append(affectedQIDs, *live.QuestionID)
	}
	for i, pp := range prepared {
		slotID := uuid.NewString()
		slotCreated := stamp
		if pp.isFirst {
			slotID = live.ID
			slotCreated = live.CreatedAt
		}
		var syncedPool sqlcgen.LockQuestionsByIDsRow
		var reused bool
		if pp.isFirst && live.QuestionID != nil && *live.QuestionID != "" {
			if oldPool, ok := lockedQsMap[*live.QuestionID]; ok && oldPool.UsageCount <= 1 {
				for _, k := range collectFigureKeys(oldPool.FigureImageKey, parseStructuredOptions(oldPool.StructuredOptions), parseQuestionParts(oldPool.Parts)) {
					retired[k] = struct{}{}
				}
				up, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
					ID: oldPool.ID, OwnerID: oldPool.OwnerID, PoolStatus: oldPool.PoolStatus, Subject: oldPool.Subject,
					Kind: pp.kind, DefaultMaxScore: pp.maxScore, StemLatex: pp.stem,
					OptionsJson: mustJSON(pp.optsJSON), StructuredOptions: mustJSON(pp.structOpts), OptionLayout: pp.optLayout,
					Parts: json.RawMessage("[]"), AnswerLatex: pp.ans, AnalysisLatex: pp.ana,
					AnswerSource: "none", FigureKind: "none", DiagramSpec: nil,
					FigureSvg: pp.figSvg, FigureTikz: pp.figTikz, FigureCaption: pp.figCap,
					FigureImageKey: pp.figImg, FigureMode: pp.figMode, KnowledgePoints: mustJSON(nonNilStrings(pp.kp)),
					Rubric: json.RawMessage("[]"), ContentFingerprint: pp.fp, VariantOfID: oldPool.VariantOfID,
					UsageCount: oldPool.UsageCount, NormalizedText: pp.normText, Column28: "", EmbeddingSpace: "",
					CreatedAt: oldPool.CreatedAt, UpdatedAt: stamp, Column32: false,
				})
				if err != nil {
					return nil, nil, nil, nil, err
				}
				syncedPool = upsertedQuestionToLockRow(up)
				lockedQsMap[syncedPool.ID] = syncedPool
				firstInPlacePool = &up
			} else {
				var err error
				syncedPool, reused, err = findOrCreatePoolQuestionPrelockedTx(
					ctx, qtx, livePaper.OwnerID, livePaper.Subject, livePaper.SourceKind,
					pp.kind, pp.maxScore, pp.stem, pp.optsJSON, pp.structOpts, pp.optLayout, []QuestionPart{},
					pp.ans, pp.ana, "none", "none", nil, pp.figSvg, pp.figTikz, pp.figCap, pp.figImg, pp.figMode,
					pp.kp, []RubricItem{}, pp.fp, pp.normText, "", "", stamp, lockedQsMap,
				)
				if err != nil {
					return nil, nil, nil, nil, err
				}
			}
		} else {
			var err error
			syncedPool, reused, err = findOrCreatePoolQuestionPrelockedTx(
				ctx, qtx, livePaper.OwnerID, livePaper.Subject, livePaper.SourceKind,
				pp.kind, pp.maxScore, pp.stem, pp.optsJSON, pp.structOpts, pp.optLayout, []QuestionPart{},
				pp.ans, pp.ana, "none", "none", nil, pp.figSvg, pp.figTikz, pp.figCap, pp.figImg, pp.figMode,
				pp.kp, []RubricItem{}, pp.fp, pp.normText, "", "", stamp, lockedQsMap,
			)
			if err != nil {
				return nil, nil, nil, nil, err
			}
		}
		affectedQIDs = append(affectedQIDs, syncedPool.ID)
		if !reused {
			indexQIDs = append(indexQIDs, syncedPool.ID)
		}
		slotMax, slotOver, err := resolveCompositeSlotScores(parseQuestionParts(syncedPool.Parts), syncedPool.DefaultMaxScore, &pp.maxScore, nil)
		if err != nil {
			return nil, nil, nil, nil, err
		}
		var overJSON []byte
		if slotOver != nil {
			overJSON = mustJSON(slotOver)
		}
		itemCreated := stamp
		if pp.isFirst {
			if li, ok := itemByID[live.ID]; ok {
				itemCreated = li.CreatedAt
			}
		}
		if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
			ID: slotID, PaperID: livePaper.ID, QuestionID: syncedPool.ID, OwnerID: livePaper.OwnerID,
			OrderIndex: int32(targetIdx + i), No: pp.no, MaxScore: slotMax,
			PartScoresOverride: overJSON, RubricOverride: nil, CreatedAt: itemCreated, UpdatedAt: stamp,
		}); err != nil {
			return nil, nil, nil, nil, err
		}
		pqRow, err := qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
			ID: slotID, PaperID: livePaper.ID, OwnerID: livePaper.OwnerID, QuestionID: &syncedPool.ID,
			OrderIndex: int32(targetIdx + i), No: pp.no, Kind: syncedPool.Kind, MaxScore: slotMax,
			StemLatex: syncedPool.StemLatex, OptionsJson: syncedPool.OptionsJson, StructuredOptions: syncedPool.StructuredOptions,
			OptionLayout: syncedPool.OptionLayout, Parts: mustJSON(applyPartScoresOverride(parseQuestionParts(syncedPool.Parts), slotOver)),
			AnswerLatex: syncedPool.AnswerLatex, AnalysisLatex: syncedPool.AnalysisLatex, AnswerSource: syncedPool.AnswerSource,
			FigureKind: syncedPool.FigureKind, DiagramSpec: syncedPool.DiagramSpec, FigureSvg: syncedPool.FigureSvg,
			FigureTikz: syncedPool.FigureTikz, FigureCaption: syncedPool.FigureCaption, FigureImageKey: syncedPool.FigureImageKey,
			FigureMode: syncedPool.FigureMode, KnowledgePoints: syncedPool.KnowledgePoints, Rubric: syncedPool.Rubric,
			NormalizedText: syncedPool.NormalizedText, Column27: "", EmbeddingSpace: syncedPool.EmbeddingSpace,
			CreatedAt: slotCreated, UpdatedAt: stamp, Column31: false,
		})
		if err != nil {
			return nil, nil, nil, nil, err
		}
		for _, k := range collectFigureKeys(pqRow.FigureImageKey, parseStructuredOptions(pqRow.StructuredOptions), parseQuestionParts(pqRow.Parts)) {
			delete(retired, k)
		}
		inserted = append(inserted, toPaperQuestionView(
			pqRow.ID, pqRow.PaperID, pqRow.OwnerID, pqRow.QuestionID, pqRow.OrderIndex, pqRow.No, pqRow.Kind, pqRow.MaxScore,
			pqRow.StemLatex, pqRow.OptionsJson, pqRow.StructuredOptions, pqRow.OptionLayout, pqRow.Parts,
			pqRow.AnswerLatex, pqRow.AnalysisLatex, pqRow.AnswerSource, pqRow.FigureKind, pqRow.DiagramSpec,
			pqRow.FigureSvg, pqRow.FigureTikz, pqRow.FigureCaption, pqRow.FigureImageKey, pqRow.FigureMode,
			pqRow.KnowledgePoints, pqRow.Rubric, pqRow.NormalizedText, pqRow.HasEmbedding, pqRow.EmbeddingSpace,
			pqRow.CreatedAt, pqRow.UpdatedAt,
		))
	}
	return inserted, firstInPlacePool, indexQIDs, affectedQIDs, nil
}

func refreshUsageFromLockMapTx(ctx context.Context, qtx *sqlcgen.Queries, qids []string, stamp time.Time, locked map[string]sqlcgen.LockQuestionsByIDsRow) error {
	uniq := uniqueNonEmptySorted(qids)
	if len(uniq) == 0 {
		return nil
	}
	rows, err := qtx.QuestionUsageCounts(ctx, uniq)
	if err != nil {
		return err
	}
	counts := make(map[string]int32, len(rows))
	for _, r := range rows {
		counts[r.QuestionID] = r.Uses
	}
	for _, qid := range uniq {
		q, ok := locked[qid]
		if !ok {
			continue
		}
		if counts[qid] != q.UsageCount {
			if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: qid, UsageCount: counts[qid], UpdatedAt: nextUpdatedAt(stamp, q.UpdatedAt),
			}); err != nil {
				return err
			}
		}
	}
	return nil
}
