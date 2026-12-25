package papers

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

type editWriteArgs struct {
	mode               string
	pid                string
	livePaper          sqlcgen.Paper
	lockedPapers       map[string]sqlcgen.Paper
	old                sqlcgen.LockPaperQuestionsByIDsRow
	existingItem       *sqlcgen.PaperItem
	livePoolQ          *sqlcgen.LockQuestionsByIDsRow
	lockedItemByID     map[string]sqlcgen.PaperItem
	lockedPQs          []sqlcgen.LockPaperQuestionsByIDsRow
	nextNo             string
	nextKind           string
	nextSlotMax        float64
	nextPoolDefMax     float64
	nextSlotOver       map[string]float64
	normStem           string
	normJSON           []string
	normStruct         []StructuredOption
	normLayout         string
	nextPoolParts      []QuestionPart
	nextAns            string
	nextAna            string
	nextAnsSrc         string
	nextFigKind        string
	nextDiagram        []byte
	cleanSvg           *string
	nextTikz           *string
	nextCap            *string
	baseFigKey         *string
	nextFigMode        string
	nextKP             []string
	nextPoolRubric     []RubricItem
	nextSlotRubricOver []byte
	nextSlotRubric     []RubricItem
	fp                 string
	normText           string
	textUnchanged      bool
	embVec             string
	embSpace           string
	stamp              time.Time
	autoEmbed          bool
	retired            map[string]struct{}
}

func applyQuestionEditWriteTx(ctx context.Context, qtx *sqlcgen.Queries, a editWriteArgs) (PaperQuestionView, []string, error) {
	var savedRow sqlcgen.UpsertPaperQuestionRow
	var indexQIDs []string
	if a.mode == "fork_variant" {
		hist, err := qtx.CheckPaperPositionHistory(ctx, sqlcgen.CheckPaperPositionHistoryParams{
			Column1: []string{a.old.ID}, Column2: []string{a.old.ID},
		})
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		if hist.HasResults || hist.HasMistakes {
			return PaperQuestionView{}, nil, errConflict("该位置已关联答卷或错题，无法替换原题。请在题库另存为独立变式，保留原卷，再用变式新建试卷。")
		}
		var variantOf *string
		poolStatus := "verified"
		if a.livePoolQ != nil {
			idCopy := a.livePoolQ.ID
			variantOf = &idCopy
			poolStatus = a.livePoolQ.PoolStatus
		} else if a.livePaper.SourceKind == "draft" {
			poolStatus = "candidate"
		}
		forkedParts := applyPartScoresOverride(a.nextPoolParts, a.nextSlotOver)
		newPool, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: uuid.NewString(), OwnerID: a.livePaper.OwnerID, PoolStatus: poolStatus, Subject: a.livePaper.Subject,
			Kind: a.nextKind, DefaultMaxScore: a.nextSlotMax, StemLatex: a.normStem,
			OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct), OptionLayout: a.normLayout,
			Parts: mustJSON(forkedParts), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
			AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
			FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
			FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextSlotRubric)),
			ContentFingerprint: a.fp, VariantOfID: variantOf, UsageCount: 1, NormalizedText: a.normText,
			Column28: a.embVec, EmbeddingSpace: a.embSpace, CreatedAt: a.stamp, UpdatedAt: a.stamp, Column32: false,
		})
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		indexQIDs = append(indexQIDs, newPool.ID)
		if a.livePoolQ != nil {
			dec := a.livePoolQ.UsageCount - 1
			if dec < 0 {
				dec = 0
			}
			if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: a.livePoolQ.ID, UsageCount: dec, UpdatedAt: a.stamp,
			}); err != nil {
				return PaperQuestionView{}, nil, err
			}
		}
		if a.existingItem != nil {
			if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
				ID: a.existingItem.ID, PaperID: a.existingItem.PaperID, QuestionID: newPool.ID, OwnerID: a.existingItem.OwnerID,
				OrderIndex: a.existingItem.OrderIndex, No: a.nextNo, MaxScore: a.nextSlotMax,
				PartScoresOverride: nil, RubricOverride: nil, CreatedAt: a.existingItem.CreatedAt, UpdatedAt: a.stamp,
			}); err != nil {
				return PaperQuestionView{}, nil, err
			}
		}
		savedRow, err = qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
			ID: a.old.ID, PaperID: a.old.PaperID, OwnerID: a.old.OwnerID, QuestionID: &newPool.ID,
			OrderIndex: a.old.OrderIndex, No: a.nextNo, Kind: a.nextKind, MaxScore: a.nextSlotMax,
			StemLatex: a.normStem, OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct),
			OptionLayout: a.normLayout, Parts: mustJSON(forkedParts), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
			AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
			FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
			FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextSlotRubric)),
			NormalizedText: a.normText, Column27: a.embVec, EmbeddingSpace: a.embSpace,
			CreatedAt: a.old.CreatedAt, UpdatedAt: a.stamp, Column31: false,
		})
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		view := rowToPQView(savedRow)
		if NormalizeQuestionNo(a.old.No) != NormalizeQuestionNo(savedRow.No) {
			if err := reindexNaturalOrderIfApplicableTx(ctx, qtx, a.pid, a.stamp, &view); err != nil {
				return PaperQuestionView{}, nil, err
			}
		}
		finalPQs, err := qtx.ListPaperQuestionsByPaperID(ctx, a.pid)
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		if err := qtx.UpdatePaperFullLatex(ctx, sqlcgen.UpdatePaperFullLatexParams{
			ID: a.pid, FullLatex: renderPaperFullLatex(a.livePaper.Title, finalPQs), UpdatedAt: a.stamp,
		}); err != nil {
			return PaperQuestionView{}, nil, err
		}
		if err := pruneStaleSpatialRegionsTx(ctx, qtx, []string{a.old.ID}, a.pid, a.baseFigKey, a.normStruct, forkedParts); err != nil {
			return PaperQuestionView{}, nil, err
		}
		return view, indexQIDs, nil
	}

	// Strict write order: questions(3) -> ALL paper_items(6) -> ALL paper_questions(7) -> reindex(6->7) -> papers.full_latex -> mistakes(8)
	var updatedPool *sqlcgen.UpsertQuestionRow
	var prevDef float64
	if a.livePoolQ != nil {
		prevDef = a.livePoolQ.DefaultMaxScore
		up, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: a.livePoolQ.ID, OwnerID: a.livePoolQ.OwnerID, PoolStatus: a.livePoolQ.PoolStatus, Subject: a.livePoolQ.Subject,
			Kind: a.nextKind, DefaultMaxScore: a.nextPoolDefMax, StemLatex: a.normStem,
			OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct), OptionLayout: a.normLayout,
			Parts: mustJSON(nonNilParts(a.nextPoolParts)), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
			AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
			FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
			FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextPoolRubric)),
			ContentFingerprint: a.fp, VariantOfID: a.livePoolQ.VariantOfID, UsageCount: a.livePoolQ.UsageCount,
			NormalizedText: a.normText, Column28: a.embVec, EmbeddingSpace: a.embSpace,
			CreatedAt: a.livePoolQ.CreatedAt, UpdatedAt: a.stamp, Column32: a.textUnchanged,
		})
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		updatedPool = &up
		if !a.textUnchanged {
			indexQIDs = append(indexQIDs, up.ID)
		}
	}

	// Write current slot paper_item (table 6)
	if a.existingItem != nil {
		var overJSON []byte
		if a.nextSlotOver != nil {
			overJSON = mustJSON(a.nextSlotOver)
		}
		if _, err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
			ID: a.existingItem.ID, PaperID: a.existingItem.PaperID, QuestionID: a.existingItem.QuestionID, OwnerID: a.existingItem.OwnerID,
			OrderIndex: a.existingItem.OrderIndex, No: a.nextNo, MaxScore: a.nextSlotMax,
			PartScoresOverride: overJSON, RubricOverride: a.nextSlotRubricOver,
			CreatedAt: a.existingItem.CreatedAt, UpdatedAt: a.stamp,
		}); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}

	// Sync all other paper_items (table 6) BEFORE any paper_questions (table 7) writes!
	var syncPlan *poolSyncPlan
	if updatedPool != nil {
		var err error
		syncPlan, err = prepareAndWriteOtherPoolItemsTx(ctx, qtx, *updatedPool, prevDef, a.lockedItemByID, a.lockedPQs, a.stamp, a.retired, a.old.ID)
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
	}

	// Write current slot paper_question (table 7)
	effParts := applyPartScoresOverride(a.nextPoolParts, a.nextSlotOver)
	var err error
	savedRow, err = qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
		ID: a.old.ID, PaperID: a.old.PaperID, OwnerID: a.old.OwnerID, QuestionID: a.old.QuestionID,
		OrderIndex: a.old.OrderIndex, No: a.nextNo, Kind: a.nextKind, MaxScore: a.nextSlotMax,
		StemLatex: a.normStem, OptionsJson: mustJSON(a.normJSON), StructuredOptions: mustJSON(a.normStruct),
		OptionLayout: a.normLayout, Parts: mustJSON(effParts), AnswerLatex: a.nextAns, AnalysisLatex: a.nextAna,
		AnswerSource: a.nextAnsSrc, FigureKind: a.nextFigKind, DiagramSpec: a.nextDiagram,
		FigureSvg: a.cleanSvg, FigureTikz: a.nextTikz, FigureCaption: a.nextCap, FigureImageKey: a.baseFigKey,
		FigureMode: a.nextFigMode, KnowledgePoints: mustJSON(nonNilStrings(a.nextKP)), Rubric: mustJSON(nonNilRubric(a.nextSlotRubric)),
		NormalizedText: a.normText, Column27: a.embVec, EmbeddingSpace: a.embSpace,
		CreatedAt: a.old.CreatedAt, UpdatedAt: a.stamp, Column31: a.textUnchanged,
	})
	if err != nil {
		return PaperQuestionView{}, nil, err
	}
	keptSet := make(map[string]bool)
	for _, k := range collectFigureKeys(a.baseFigKey, a.normStruct, a.nextPoolParts) {
		keptSet[k] = true
	}
	for _, k := range collectFigureKeys(a.old.FigureImageKey, parseStructuredOptions(a.old.StructuredOptions), parseQuestionParts(a.old.Parts)) {
		if !keptSet[k] {
			a.retired[k] = struct{}{}
		}
	}

	// Sync all other paper_questions (table 7)
	if updatedPool != nil && syncPlan != nil {
		if err := writeOtherPoolQuestionsTx(ctx, qtx, *updatedPool, syncPlan, a.stamp, a.autoEmbed); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}

	// Reindex current paper BEFORE touching mistakes (table 8)!
	view := rowToPQView(savedRow)
	if NormalizeQuestionNo(a.old.No) != NormalizeQuestionNo(savedRow.No) {
		if err := reindexNaturalOrderIfApplicableTx(ctx, qtx, a.pid, a.stamp, &view); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}

	// Refresh papers.full_latex for all affected papers
	affectedPIDs := map[string]bool{a.pid: true}
	if syncPlan != nil {
		for pid := range syncPlan.affectedPIDs {
			affectedPIDs[pid] = true
		}
	}
	pids := make([]string, 0, len(affectedPIDs))
	for pid := range affectedPIDs {
		pids = append(pids, pid)
	}
	for _, pid := range uniqueNonEmptySorted(pids) {
		pRow, ok := a.lockedPapers[pid]
		if !ok {
			continue
		}
		pQs, err := qtx.ListPaperQuestionsByPaperID(ctx, pid)
		if err != nil {
			return PaperQuestionView{}, nil, err
		}
		if err := qtx.UpdatePaperFullLatex(ctx, sqlcgen.UpdatePaperFullLatexParams{
			ID: pid, FullLatex: renderPaperFullLatex(pRow.Title, pQs), UpdatedAt: nextUpdatedAt(a.stamp, pRow.UpdatedAt),
		}); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}

	// Table 8 (mistakes) ALWAYS LAST!
	if updatedPool != nil && syncPlan != nil {
		if err := syncLinkedMistakesTx(ctx, qtx, *updatedPool, syncPlan.linkedPQIDs, a.stamp, a.retired, a.autoEmbed); err != nil {
			return PaperQuestionView{}, nil, err
		}
		if err := pruneStaleSpatialRegionsTx(ctx, qtx, append([]string{updatedPool.ID}, syncPlan.linkedPQIDs...), "", updatedPool.FigureImageKey, a.normStruct, a.nextPoolParts); err != nil {
			return PaperQuestionView{}, nil, err
		}
	} else {
		if err := pruneStaleSpatialRegionsTx(ctx, qtx, []string{a.old.ID, derefStr(a.old.QuestionID)}, a.pid, a.baseFigKey, a.normStruct, a.nextPoolParts); err != nil {
			return PaperQuestionView{}, nil, err
		}
	}
	return view, indexQIDs, nil
}

func rowToPQView(r sqlcgen.UpsertPaperQuestionRow) PaperQuestionView {
	return toPaperQuestionView(
		r.ID, r.PaperID, r.OwnerID, r.QuestionID, r.OrderIndex, r.No, r.Kind, r.MaxScore,
		r.StemLatex, r.OptionsJson, r.StructuredOptions, r.OptionLayout, r.Parts,
		r.AnswerLatex, r.AnalysisLatex, r.AnswerSource, r.FigureKind, r.DiagramSpec,
		r.FigureSvg, r.FigureTikz, r.FigureCaption, r.FigureImageKey, r.FigureMode,
		r.KnowledgePoints, r.Rubric, r.NormalizedText, r.HasEmbedding, r.EmbeddingSpace,
		r.CreatedAt, r.UpdatedAt,
	)
}
