package extract

import (
	"context"
	"fmt"
	"sort"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func (w *ExtractPaperWorker) persistExtractedPaperTx(
	ctx context.Context,
	claimed sqlcgen.Paper,
	runID, procToken string,
	pages []renderedPageAsset,
	rows []ExtractedQuestionRow,
	crops cropBundle,
) (sqlcgen.Paper, int, error) {
	// Lock-free pre-checks and canonical page publishing MUST happen outside the DB transaction
	// so up to hundreds of object-storage calls never hold LockPaperByID / batches locks.
	owned, oerr := checkPaperRunOwnershipPool(ctx, w.Pool, claimed.ID, runID, procToken)
	if oerr != nil {
		return sqlcgen.Paper{}, 0, oerr
	}
	if !owned {
		return sqlcgen.Paper{}, 0, errExtractRunSuperseded
	}
	terminal, terr := isPaperSetTerminal(ctx, w.Pool, []string{claimed.ID})
	if terr != nil {
		return sqlcgen.Paper{}, 0, terr
	}
	if terminal {
		return sqlcgen.Paper{}, 0, errExtractPaperTerminal
	}
	if err := publishCanonicalPagesFromRun(ctx, w.Store, pages); err != nil {
		return sqlcgen.Paper{}, 0, err
	}

	var completed sqlcgen.Paper
	var count int
	err := runTxWithLockRetry(nil, ctx, "试卷提取落库超时", func() error {
		c, n, txErr := w.persistExtractedPaperTxOnce(ctx, claimed, runID, procToken, pages, rows, crops)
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
	claimed sqlcgen.Paper,
	runID, procToken string,
	pages []renderedPageAsset,
	rows []ExtractedQuestionRow,
	crops cropBundle,
) (sqlcgen.Paper, int, error) {
	tx, err := w.Pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return sqlcgen.Paper{}, 0, err
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	qtx := sqlcgen.New(tx)

	// Pre-discover sibling papers linked via current paper_items.question_id so we lock
	// strict global 12-table order: #2 batches -> #3 papers (including siblings, COLLATE "C" ASC) -> #4 questions -> #10 paper_items.
	preItems, err := qtx.ListPaperItemsByPaperID(ctx, claimed.ID)
	if err != nil {
		return sqlcgen.Paper{}, 0, err
	}
	preQIDs := make([]string, 0, len(preItems))
	for _, it := range preItems {
		if it.QuestionID != "" {
			preQIDs = append(preQIDs, it.QuestionID)
		}
	}
	paperIDsToLock := []string{claimed.ID}
	if uniqPreQ := uniqueSortedStrings(preQIDs); len(uniqPreQ) > 0 {
		sibPIDs, serr := qtx.ListSiblingPaperIDsByQuestionIDs(ctx, uniqPreQ)
		if serr != nil {
			return sqlcgen.Paper{}, 0, serr
		}
		paperIDsToLock = append(paperIDsToLock, sibPIDs...)
	}

	lockedPapers, _, err := lockBatchesAndPapersOrderedTx(ctx, qtx, paperIDsToLock, claimed.ID)
	if err != nil {
		return sqlcgen.Paper{}, 0, err
	}
	live, ok := lockedPapers[claimed.ID]
	if !ok {
		return sqlcgen.Paper{}, 0, errExtractRunSuperseded
	}
	owned, oerr := checkPaperRunOwnershipTx(ctx, tx, live.ID, runID, procToken)
	if oerr != nil {
		return sqlcgen.Paper{}, 0, oerr
	}
	if !owned {
		return sqlcgen.Paper{}, 0, errExtractRunSuperseded
	}
	// Terminal batch guard under #2 batches + #3 papers lock: never destructively overwrite published/returned papers.
	terminal, terr := isPaperSetTerminal(ctx, tx, []string{live.ID})
	if terr != nil {
		return sqlcgen.Paper{}, 0, terr
	}
	if terminal {
		return sqlcgen.Paper{}, 0, errExtractPaperTerminal
	}
	stamp := nextMonotonicTime(live.UpdatedAt)

	docPageIDByIndex, err := upsertPaperDocPagesTx(ctx, qtx, live.ID, pages, stamp)
	if err != nil {
		return sqlcgen.Paper{}, 0, err
	}

	oldPQs, err := qtx.ListPaperQuestionsByPaperID(ctx, live.ID)
	if err != nil {
		return sqlcgen.Paper{}, 0, err
	}
	oldItems, err := qtx.ListPaperItemsByPaperID(ctx, live.ID)
	if err != nil {
		return sqlcgen.Paper{}, 0, err
	}

	oldPQsByNorm := make(map[string][]sqlcgen.ListPaperQuestionsByPaperIDRow, len(oldPQs))
	oldItemByID := make(map[string]sqlcgen.PaperItem, len(oldItems))
	preLockQSet := make(map[string]struct{})
	oldItemIDSet := make(map[string]struct{}, len(oldItems))
	for _, pq := range oldPQs {
		nk := NormalizeQuestionNo(pq.No)
		oldPQsByNorm[nk] = append(oldPQsByNorm[nk], pq)
		if pq.QuestionID != "" {
			preLockQSet[pq.QuestionID] = struct{}{}
		}
	}
	for _, it := range oldItems {
		oldItemByID[it.ID] = it
		oldItemIDSet[it.ID] = struct{}{}
		preLockQSet[it.QuestionID] = struct{}{}
	}
	// Verify every sibling paper linked to locked questions was already locked in stage #3.
	if len(preLockQSet) > 0 {
		postSibs, serr := qtx.ListSiblingPaperIDsByQuestionIDs(ctx, sortedSetKeys(preLockQSet))
		if serr != nil {
			return sqlcgen.Paper{}, 0, serr
		}
		for _, pid := range postSibs {
			if _, ok := lockedPapers[pid]; !ok {
				return sqlcgen.Paper{}, 0, errLockOrderRetry
			}
		}
	}

	// Stage 2 lock: questions (COLLATE "C" ASC).
	lockedPoolByID := make(map[string]sqlcgen.LockQuestionsByIDsRow, len(preLockQSet))
	if len(preLockQSet) > 0 {
		lockedQs, lerr := qtx.LockQuestionsByIDs(ctx, sortedSetKeys(preLockQSet))
		if lerr != nil {
			return sqlcgen.Paper{}, 0, lerr
		}
		for _, lq := range lockedQs {
			lockedPoolByID[lq.ID] = lq
		}
	}
	// Stage 3 lock: paper_items (COLLATE "C" ASC).
	if len(oldItemIDSet) > 0 {
		if _, lerr := qtx.LockPaperItemsByIDs(ctx, sortedSetKeys(oldItemIDSet)); lerr != nil {
			return sqlcgen.Paper{}, 0, lerr
		}
	}

	referencedPoolQIDs, err := loadReferencedPoolQuestionIDs(ctx, tx, sortedSetKeys(preLockQSet))
	if err != nil {
		return sqlcgen.Paper{}, 0, err
	}

	plans, keptSlots, usageDec, dropSpatialSet := buildPlannedExtractRows(rows, crops, oldPQsByNorm, lockedPoolByID, referencedPoolQIDs, stamp)

	// Collect removed paper_items WITHOUT double-decrementing usage_count.
	removedItemSet := make(map[string]struct{})
	for _, queue := range oldPQsByNorm {
		for _, oldPQ := range queue {
			removedItemSet[oldPQ.ID] = struct{}{}
			dropSpatialSet[oldPQ.ID] = struct{}{}
			if it, hasItem := oldItemByID[oldPQ.ID]; hasItem {
				usageDec[it.QuestionID]++
				dropSpatialSet[it.QuestionID] = struct{}{}
				delete(oldItemByID, oldPQ.ID)
			} else if oldPQ.QuestionID != "" {
				usageDec[oldPQ.QuestionID]++
				dropSpatialSet[oldPQ.QuestionID] = struct{}{}
			}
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
		var preservedRevHash *string
		if existingQ, ok := lockedPoolByID[pl.resolvedQID]; ok && derefTrim(existingQ.FigureSvg) == derefTrim(row.FigureSvg) {
			preservedRevHash = existingQ.ReviewedSvgHash
		}
		rowPoolStatus := extractRowPoolStatus(live.SourceKind, *pl, row.AnalysisLatex, preservedRevHash)
		isPlaceholder := domainpolicy.HasPlaceholderStem(row.StemLatex, row.No, pl.partsRaw)
		savedQ, err := qtx.UpsertQuestion(ctx, sqlcgen.UpsertQuestionParams{
			ID: pl.resolvedQID, OwnerID: live.OwnerID, PoolStatus: rowPoolStatus, Subject: live.Subject,
			Kind: row.Kind, DefaultMaxScore: row.MaxScore, StemLatex: row.StemLatex,
			OptionsJson: pl.optsJSONRaw, StructuredOptions: pl.structOptsRaw, OptionLayout: pl.optLayout,
			Parts: pl.partsRaw, AnswerLatex: row.AnswerLatex, AnalysisLatex: row.AnalysisLatex,
			AnswerSource: row.AnswerSource, FigureKind: row.FigureKind, DiagramSpec: pl.diagSpecRaw,
			FigureSvg: row.FigureSvg, FigureTikz: row.FigureTikz, FigureCaption: row.FigureCaption,
			FigureImageKey: pl.stemFigKey, FigureMode: pl.figMode, KnowledgePoints: pl.kpsRaw, Rubric: pl.rubricRaw,
			ContentFingerprint: pl.fp, VariantOfID: nil, UsageCount: 1,
			NormalizedText: row.NormalizedText, EmbeddingSpace: "", CreatedAt: pl.prevCreatedAt, UpdatedAt: stamp,
			HasAnswerConflict: row.AnswerConflict,
			Column32:          normalizeMathWitnessStatus(row.MathWitnessStatus),
			IsPlaceholderStem: isPlaceholder,
			Column34:          marshalMergeDiagnostics(row.MergeDiagnostics),
		})
		if err != nil {
			return sqlcgen.Paper{}, 0, fmt.Errorf("upsert question %s: %w", row.No, err)
		}
		savedQuestionIDs = append(savedQuestionIDs, savedQ.ID)
	}
	for _, qid := range sortedMapKeysInt32(usageDec) {
		if lq, ok := lockedPoolByID[qid]; ok {
			nextUsage := max(int32(0), lq.UsageCount-usageDec[qid])
			if err := qtx.UpdateQuestionUsageCount(ctx, sqlcgen.UpdateQuestionUsageCountParams{
				ID: qid, UsageCount: nextUsage, UpdatedAt: stamp,
			}); err != nil {
				return sqlcgen.Paper{}, 0, err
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
			return sqlcgen.Paper{}, 0, fmt.Errorf("upsert paper_item %s: %w", pl.row.No, err)
		}
		srcPage := pl.row.StemPage
		if srcPage == nil {
			srcPage = pl.row.FigurePage
		}
		if srcPage != nil && *srcPage >= 1 {
			if _, err := tx.Exec(ctx, `UPDATE paper_items SET source_page = $2 WHERE id = $1`, pl.slotID, *srcPage); err != nil {
				return sqlcgen.Paper{}, 0, fmt.Errorf("update paper_item source_page %s: %w", pl.row.No, err)
			}
		}
	}
	for _, id := range sortedSetKeys(removedItemSet) {
		if err := qtx.DeletePaperItemByID(ctx, id); err != nil {
			return sqlcgen.Paper{}, 0, err
		}
	}

	// Stage 4: spatial_regions sync + stale cleanup (including resolvedQID != slotID legacy targets).
	for _, pl := range plansBySlot {
		if err := persistQuestionSpatialRegionsTx(ctx, qtx, pl.slotID, pl.row, docPageIDByIndex, pl.stemFigKey, pl.stemAudit, pl.partCrops, pl.optCrops, stamp); err != nil {
			return sqlcgen.Paper{}, 0, err
		}
	}
	if len(dropSpatialSet) > 0 {
		if err := qtx.DeleteSpatialRegionsForTargetsOnPaper(ctx, sqlcgen.DeleteSpatialRegionsForTargetsOnPaperParams{
			OwnerID: live.ID, Column2: sortedSetKeys(dropSpatialSet),
		}); err != nil {
			return sqlcgen.Paper{}, 0, err
		}
	}

	completed, err := completePaperForRunTx(ctx, tx, live.ID, runID, procToken, int32(len(pages)), "提取完成", stamp)
	if err != nil {
		return sqlcgen.Paper{}, 0, err
	}

	if w.RiverClient != nil && len(savedQuestionIDs) > 0 {
		if _, err := w.RiverClient.InsertTx(ctx, tx, queue.IndexVectorsArgs{
			QuestionIDs: savedQuestionIDs, PaperID: live.ID, OwnerID: live.OwnerID,
		}, nil); err != nil {
			return sqlcgen.Paper{}, 0, fmt.Errorf("enqueue index_vectors tx: %w", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return sqlcgen.Paper{}, 0, err
	}
	return completed, len(savedQuestionIDs), nil
}
