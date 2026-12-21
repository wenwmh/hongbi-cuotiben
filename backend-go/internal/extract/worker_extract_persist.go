package extract

import (
	"context"
	"errors"
	"fmt"
	"sort"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	figsql "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func (w *ExtractPaperWorker) persistExtractedPaperTx(
	ctx context.Context,
	claimed sqlcgen.ClaimPaperForExtractionRow,
	pages []renderedPageAsset,
	rows []ExtractedQuestionRow,
	crops cropBundle,
) (sqlcgen.CompletePaperExtractionRow, int, error) {
	var completed sqlcgen.CompletePaperExtractionRow
	var count int
	err := runTxWithLockRetry(nil, ctx, "试卷提取落库超时", func() error {
		c, n, txErr := w.persistExtractedPaperTxOnce(ctx, claimed, pages, rows, crops)
		if txErr != nil {
			return txErr
		}
		completed = c
		count = n
		return nil
	})
	return completed, count, err
}

func (w *ExtractPaperWorker) persistExtractedPaperTxOnce(
	ctx context.Context,
	claimed sqlcgen.ClaimPaperForExtractionRow,
	pages []renderedPageAsset,
	rows []ExtractedQuestionRow,
	crops cropBundle,
) (sqlcgen.CompletePaperExtractionRow, int, error) {
	tx, err := w.Pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	qtx := sqlcgen.New(tx)

	// Stage 1 lock: papers.
	live, err := qtx.LockPaperByID(ctx, claimed.ID)
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}
	if live.Status != "extracting" {
		return sqlcgen.CompletePaperExtractionRow{}, 0, errors.New("paper is no longer in extracting state")
	}
	stamp := nextMonotonicTime(live.UpdatedAt)

	docPageIDByIndex, err := upsertPaperDocPagesTx(ctx, qtx, live.ID, pages, stamp)
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}

	oldPQs, err := qtx.ListPaperQuestionsByPaperID(ctx, live.ID)
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}
	oldItems, err := qtx.ListPaperItemsByPaperID(ctx, live.ID)
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}

	oldPQByNorm := make(map[string]sqlcgen.ListPaperQuestionsByPaperIDRow, len(oldPQs))
	oldItemByID := make(map[string]sqlcgen.PaperItem, len(oldItems))
	preLockQSet := make(map[string]struct{})
	oldItemIDSet := make(map[string]struct{}, len(oldItems))
	oldPQIDSet := make(map[string]struct{}, len(oldPQs))
	for _, pq := range oldPQs {
		oldPQByNorm[NormalizeQuestionNo(pq.No)] = pq
		oldPQIDSet[pq.ID] = struct{}{}
		if pq.QuestionID != nil && *pq.QuestionID != "" {
			preLockQSet[*pq.QuestionID] = struct{}{}
		}
	}
	for _, it := range oldItems {
		oldItemByID[it.ID] = it
		oldItemIDSet[it.ID] = struct{}{}
		preLockQSet[it.QuestionID] = struct{}{}
	}

	// Stage 2 lock: questions (COLLATE "C" ASC).
	lockedPoolByID := make(map[string]sqlcgen.LockQuestionsByIDsRow, len(preLockQSet))
	if len(preLockQSet) > 0 {
		lockedQs, lerr := qtx.LockQuestionsByIDs(ctx, sortedSetKeys(preLockQSet))
		if lerr != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, lerr
		}
		for _, lq := range lockedQs {
			lockedPoolByID[lq.ID] = lq
		}
	}
	// Stage 3 lock: paper_items (COLLATE "C" ASC).
	if len(oldItemIDSet) > 0 {
		if _, lerr := qtx.LockPaperItemsByIDs(ctx, sortedSetKeys(oldItemIDSet)); lerr != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, lerr
		}
	}
	// Stage 4 lock: paper_questions (COLLATE "C" ASC).
	if len(oldPQIDSet) > 0 {
		if _, lerr := qtx.LockPaperQuestionsByIDs(ctx, sortedSetKeys(oldPQIDSet)); lerr != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, lerr
		}
	}

	poolStatus := "verified"
	if live.SourceKind == "draft" {
		poolStatus = "candidate"
	}
	plans, keptSlots, usageDec, dropSpatialSet := buildPlannedExtractRows(rows, crops, oldPQByNorm, lockedPoolByID, stamp)

	// Collect removed paper_questions & orphan paper_items WITHOUT double-decrementing usage_count.
	removedPQSet := make(map[string]struct{}, len(oldPQByNorm))
	removedItemSet := make(map[string]struct{}, len(oldPQByNorm))
	for _, oldPQ := range oldPQByNorm {
		removedPQSet[oldPQ.ID] = struct{}{}
		removedItemSet[oldPQ.ID] = struct{}{}
		dropSpatialSet[oldPQ.ID] = struct{}{}
		if it, hasItem := oldItemByID[oldPQ.ID]; hasItem {
			usageDec[it.QuestionID]++
			dropSpatialSet[it.QuestionID] = struct{}{}
			delete(oldItemByID, oldPQ.ID)
		} else if oldPQ.QuestionID != nil && *oldPQ.QuestionID != "" {
			usageDec[*oldPQ.QuestionID]++
			dropSpatialSet[*oldPQ.QuestionID] = struct{}{}
		}
	}
	for id, it := range oldItemByID {
		if !keptSlots[id] {
			usageDec[it.QuestionID]++
			removedItemSet[id] = struct{}{}
		}
	}

	// Stage 2 writes: questions in COLLATE "C" ASC order, then usage_count decrements in order.
	plansByQID := make([]*plannedExtractRow, len(plans))
	for i := range plans {
		plansByQID[i] = &plans[i]
	}
	sort.Slice(plansByQID, func(i, j int) bool { return plansByQID[i].resolvedQID < plansByQID[j].resolvedQID })
	savedQuestionIDs := make([]string, 0, len(plansByQID))
	for _, pl := range plansByQID {
		row := pl.row
		savedQ, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: pl.resolvedQID, OwnerID: live.OwnerID, PoolStatus: poolStatus, Subject: live.Subject,
			Kind: row.Kind, DefaultMaxScore: row.MaxScore, StemLatex: row.StemLatex,
			OptionsJson: pl.optsJSONRaw, StructuredOptions: pl.structOptsRaw, OptionLayout: pl.optLayout,
			Parts: pl.partsRaw, AnswerLatex: row.AnswerLatex, AnalysisLatex: row.AnalysisLatex,
			AnswerSource: row.AnswerSource, FigureKind: row.FigureKind, DiagramSpec: pl.diagSpecRaw,
			FigureSvg: row.FigureSvg, FigureTikz: row.FigureTikz, FigureCaption: row.FigureCaption,
			FigureImageKey: pl.stemFigKey, FigureMode: pl.figMode, KnowledgePoints: pl.kpsRaw, Rubric: pl.rubricRaw,
			ContentFingerprint: pl.fp, VariantOfID: nil, UsageCount: 1,
			NormalizedText: row.NormalizedText, EmbeddingSpace: "", CreatedAt: pl.prevCreatedAt, UpdatedAt: stamp,
		})
		if err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, fmt.Errorf("upsert question %s: %w", row.No, err)
		}
		savedQuestionIDs = append(savedQuestionIDs, savedQ.ID)
	}
	for _, qid := range sortedMapKeysInt32(usageDec) {
		if lq, ok := lockedPoolByID[qid]; ok {
			nextUsage := max(int32(0), lq.UsageCount-usageDec[qid])
			if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: qid, UsageCount: nextUsage, UpdatedAt: stamp,
			}); err != nil {
				return sqlcgen.CompletePaperExtractionRow{}, 0, err
			}
		}
	}

	// Stage 3 writes/deletes: paper_items in COLLATE "C" ASC order (BEFORE paper_questions!).
	plansBySlot := make([]*plannedExtractRow, len(plans))
	for i := range plans {
		plansBySlot[i] = &plans[i]
	}
	sort.Slice(plansBySlot, func(i, j int) bool { return plansBySlot[i].slotID < plansBySlot[j].slotID })
	for _, pl := range plansBySlot {
		if err := qtx.UpsertPaperItem(ctx, sqlcgen.UpsertPaperItemParams{
			ID: pl.slotID, PaperID: live.ID, QuestionID: pl.resolvedQID, OwnerID: live.OwnerID,
			OrderIndex: int32(pl.orderIdx), No: pl.row.No, MaxScore: pl.row.MaxScore,
			CreatedAt: pl.prevCreatedAt, UpdatedAt: stamp,
		}); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, fmt.Errorf("upsert paper_item %s: %w", pl.row.No, err)
		}
	}
	for _, id := range sortedSetKeys(removedItemSet) {
		if err := qtx.DeletePaperItemByID(ctx, id); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, err
		}
	}

	// Stage 4 writes/deletes: paper_questions in COLLATE "C" ASC order.
	latexRows := make([]figsql.ListPaperQuestionsByPaperIDRow, len(plans))
	for _, pl := range plansBySlot {
		qidPtr := pl.resolvedQID
		row := pl.row
		savedPQ, err := qtx.UpsertPaperQuestion(ctx, sqlcgen.UpsertPaperQuestionParams{
			ID: pl.slotID, PaperID: live.ID, OwnerID: live.OwnerID, QuestionID: &qidPtr,
			OrderIndex: int32(pl.orderIdx), No: row.No, Kind: row.Kind, MaxScore: row.MaxScore,
			StemLatex: row.StemLatex, OptionsJson: pl.optsJSONRaw, StructuredOptions: pl.structOptsRaw,
			OptionLayout: pl.optLayout, Parts: pl.partsRaw, AnswerLatex: row.AnswerLatex,
			AnalysisLatex: row.AnalysisLatex, AnswerSource: row.AnswerSource, FigureKind: row.FigureKind,
			DiagramSpec: pl.diagSpecRaw, FigureSvg: row.FigureSvg, FigureTikz: row.FigureTikz,
			FigureCaption: row.FigureCaption, FigureImageKey: pl.stemFigKey, FigureMode: pl.figMode,
			KnowledgePoints: pl.kpsRaw, Rubric: pl.rubricRaw, NormalizedText: row.NormalizedText,
			EmbeddingSpace: "", CreatedAt: pl.prevCreatedAt, UpdatedAt: stamp,
		})
		if err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, fmt.Errorf("upsert paper_question %s: %w", row.No, err)
		}
		latexRows[pl.orderIdx] = figsql.ListPaperQuestionsByPaperIDRow{
			ID: savedPQ.ID, OrderIndex: savedPQ.OrderIndex, No: savedPQ.No,
			StemLatex: savedPQ.StemLatex, OptionsJson: savedPQ.OptionsJson,
			StructuredOptions: savedPQ.StructuredOptions, OptionLayout: savedPQ.OptionLayout,
			Parts: savedPQ.Parts, AnswerLatex: savedPQ.AnswerLatex, AnalysisLatex: savedPQ.AnalysisLatex,
			FigureTikz: savedPQ.FigureTikz, FigureCaption: savedPQ.FigureCaption,
		}
	}
	for _, id := range sortedSetKeys(removedPQSet) {
		if err := qtx.DeletePaperQuestionByID(ctx, id); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, err
		}
	}

	// Stage 5: spatial_regions sync + stale cleanup (including resolvedQID != slotID legacy targets).
	for _, pl := range plansBySlot {
		if err := persistQuestionSpatialRegionsTx(ctx, qtx, pl.slotID, pl.row, docPageIDByIndex, pl.stemFigKey, pl.stemAudit, pl.partCrops, pl.optCrops, stamp); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, err
		}
	}
	if len(dropSpatialSet) > 0 {
		if err := qtx.DeleteSpatialRegionsForTargetsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsForTargetsOnPaperParams{
			OwnerID: live.ID, Column2: sortedSetKeys(dropSpatialSet),
		}); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, err
		}
	}

	fullLatex := figures.RenderPaperFullLatex(live.Title, latexRows)
	completed, err := qtx.CompletePaperExtraction(ctx, sqlcgen.CompletePaperExtractionParams{
		ID: live.ID, PageCount: int32(len(pages)), ProgressText: "提取完成", FullLatex: fullLatex, UpdatedAt: stamp,
	})
	if err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}

	if w.RiverClient != nil && len(savedQuestionIDs) > 0 {
		if _, err := w.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
			QuestionIDs: savedQuestionIDs, PaperID: live.ID, OwnerID: live.OwnerID,
		}, nil); err != nil {
			return sqlcgen.CompletePaperExtractionRow{}, 0, fmt.Errorf("enqueue index_vectors tx: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return sqlcgen.CompletePaperExtractionRow{}, 0, err
	}
	return completed, len(savedQuestionIDs), nil
}
