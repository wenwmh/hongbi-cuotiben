package pool

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

func (s *Service) deleteQuestionDetachTx(ctx context.Context, actor Actor, qid, expectedUpdatedAt string) ([]string, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	qtx := s.q.WithTx(tx)

	// Strict global lock order: batches -> papers -> questions -> assignments -> submissions -> paper_items -> paper_questions
	candPaperIDs, err := qtx.ListLinkedPaperIDsForQuestion(ctx, qid)
	if err != nil {
		return nil, err
	}
	candPaperIDs = sortedUnique(candPaperIDs)

	var candBatchIDs []string
	if len(candPaperIDs) > 0 {
		preBatches, err := qtx.BatchBatchesByPaperIDs(ctx, candPaperIDs)
		if err != nil {
			return nil, err
		}
		for _, b := range preBatches {
			candBatchIDs = append(candBatchIDs, b.ID)
		}
		candBatchIDs = sortedUnique(candBatchIDs)
	}

	lockedBatchIDs := make(map[string]struct{}, len(candBatchIDs))
	if len(candBatchIDs) > 0 {
		lockedBatches, err := qtx.LockBatchesByIDs(ctx, candBatchIDs)
		if err != nil {
			return nil, err
		}
		for _, b := range lockedBatches {
			lockedBatchIDs[b.ID] = struct{}{}
		}
	}

	lockedPapers := make(map[string]sqlcgen.LockPapersByIDsRow, len(candPaperIDs))
	if len(candPaperIDs) > 0 {
		pRows, err := qtx.LockPapersByIDs(ctx, candPaperIDs)
		if err != nil {
			return nil, err
		}
		for _, p := range pRows {
			lockedPapers[p.ID] = p
		}
	}

	live, err := lockQuestionWithVariantsForDeleteTx(ctx, qtx, qid)
	if err != nil {
		return nil, err
	}
	if err := requireOwnerOrAdmin(actor, live.OwnerID); err != nil {
		return nil, err
	}
	if err := assertExpectedUpdatedAt(expectedUpdatedAt, live.UpdatedAt, "题库题目"); err != nil {
		return nil, err
	}

	livePaperIDs, err := qtx.ListLinkedPaperIDsForQuestion(ctx, live.ID)
	if err != nil {
		return nil, err
	}
	livePaperIDs = sortedUnique(livePaperIDs)
	for _, pid := range livePaperIDs {
		if _, ok := lockedPapers[pid]; !ok {
			return nil, errLockOrderRetry
		}
	}

	var liveBatches []sqlcgen.BatchBatchesByPaperIDsRow
	if len(livePaperIDs) > 0 {
		liveBatches, err = qtx.BatchBatchesByPaperIDs(ctx, livePaperIDs)
		if err != nil {
			return nil, err
		}
		for _, b := range liveBatches {
			if _, ok := lockedBatchIDs[b.ID]; !ok {
				return nil, errLockOrderRetry
			}
		}
	}

	for _, pid := range livePaperIDs {
		paper, ok := lockedPapers[pid]
		if !ok {
			return nil, errConflict("关联试卷状态异常，请刷新后重试")
		}
		if err := requireOwnerOrAdmin(actor, paper.OwnerID); err != nil {
			return nil, err
		}
		if paper.Status == "queued" || paper.Status == "extracting" {
			return nil, errConflict("试卷《" + paper.Title + "》正在解析中，暂无法移出题目")
		}
	}
	liveBatchIDs := make([]string, 0, len(liveBatches))
	for _, b := range liveBatches {
		if b.Published {
			return nil, errConflict("该题目关联已发布批次《" + b.Title + "》，无法删除")
		}
		liveBatchIDs = append(liveBatchIDs, b.ID)
	}

	if len(liveBatchIDs) > 0 {
		if err := guardDetachBatchesTx(ctx, qtx, liveBatchIDs); err != nil {
			return nil, err
		}
	}

	var lockedItemIDsForQ, lockedPQIDsForQ []string
	retired := collectQuestionFigureKeys(live.FigureImageKey, parseStructuredOptionsJSON(live.StructuredOptions), parsePartsJSON(live.Parts))

	if len(livePaperIDs) > 0 {
		allItems, err := qtx.LockPaperItemsByPaperIDs(ctx, livePaperIDs)
		if err != nil {
			return nil, err
		}
		allPQs, err := qtx.LockPaperQuestionsByPaperIDs(ctx, livePaperIDs)
		if err != nil {
			return nil, err
		}
		for _, it := range allItems {
			if it.QuestionID == live.ID {
				lockedItemIDsForQ = append(lockedItemIDsForQ, it.ID)
			}
		}
		for _, pq := range allPQs {
			if pq.QuestionID != nil && *pq.QuestionID == live.ID {
				lockedPQIDsForQ = append(lockedPQIDsForQ, pq.ID)
				retired = append(retired, collectQuestionFigureKeys(pq.FigureImageKey, parseStructuredOptionsJSON(pq.StructuredOptions), parsePartsJSON(pq.Parts))...)
			}
		}
	}

	postPaperIDs, err := qtx.ListLinkedPaperIDsForQuestion(ctx, live.ID)
	if err != nil {
		return nil, err
	}
	for _, pid := range postPaperIDs {
		if _, ok := lockedPapers[pid]; !ok {
			return nil, errLockOrderRetry
		}
	}

	directHist, err := qtx.HasQuestionDirectHistory(ctx, live.ID)
	if err != nil {
		return nil, err
	}
	if directHist.HasResults {
		return nil, errConflict("该题目仍关联批改结果，删除会影响历史答卷")
	}
	if directHist.HasMistakes {
		return nil, errConflict("该题目仍关联错题记录，删除会影响历史记录")
	}
	if len(lockedItemIDsForQ) > 0 || len(lockedPQIDsForQ) > 0 {
		posHist, err := qtx.HasPositionHistory(ctx, sqlcgen.HasPositionHistoryParams{
			ItemIds: lockedItemIDsForQ,
			PqIds:   lockedPQIDsForQ,
		})
		if err != nil {
			return nil, err
		}
		if posHist.HasResults {
			return nil, errConflict("该题目在试卷中已有批改结果，删除会影响历史答卷")
		}
		if posHist.HasMistakes {
			return nil, errConflict("该题目在试卷中仍关联错题记录，删除会影响历史记录")
		}
	}

	if len(lockedItemIDsForQ) > 0 {
		if err := qtx.DeletePaperItemsByIDs(ctx, sortedUnique(lockedItemIDsForQ)); err != nil {
			return nil, err
		}
	}
	if len(lockedPQIDsForQ) > 0 {
		if err := qtx.DeletePaperQuestionsByIDs(ctx, sortedUnique(lockedPQIDsForQ)); err != nil {
			return nil, err
		}
	}

	allTimes := []time.Time{live.UpdatedAt}
	for _, pid := range livePaperIDs {
		if p, ok := lockedPapers[pid]; ok {
			allTimes = append(allTimes, p.UpdatedAt)
		}
	}
	stamp := nextUpdatedAt(s.nowFn, allTimes...)

	for _, pid := range livePaperIDs {
		p, ok := lockedPapers[pid]
		if !ok {
			continue
		}
		if err := s.reindexAndRefreshPaperTx(ctx, qtx, p, stamp); err != nil {
			return nil, err
		}
	}

	spatialTargets := append([]string{live.ID}, lockedPQIDsForQ...)
	if err := qtx.DeleteSpatialRegionsByTargetIDs(ctx, sortedUnique(spatialTargets)); err != nil {
		return nil, err
	}
	// Explicitly clear child variant references while holding COLLATE "C" locks so RI_FKey_setnull_del hits 0 rows.
	if err := qtx.ClearVariantOfIDByParent(ctx, &live.ID); err != nil {
		return nil, err
	}
	if err := qtx.DeleteQuestionByID(ctx, live.ID); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return sortedUnique(retired), nil
}

func guardDetachBatchesTx(ctx context.Context, qtx *sqlcgen.Queries, liveBatchIDs []string) error {
	asgns, err := qtx.BatchAssignmentsByBatchIDs(ctx, liveBatchIDs)
	if err != nil {
		return err
	}
	asgnIDs := make([]string, len(asgns))
	for i, a := range asgns {
		asgnIDs[i] = a.ID
	}
	var lockedAsgns []sqlcgen.LockAssignmentsByIDsRow
	if len(asgnIDs) > 0 {
		lockedAsgns, err = qtx.LockAssignmentsByIDs(ctx, sortedUnique(asgnIDs))
		if err != nil {
			return err
		}
		for _, a := range lockedAsgns {
			if a.Status == "open" {
				return errConflict("该题目关联开放中作业《" + a.Title + "》，无法删除")
			}
		}
	}

	subIDs, err := qtx.ListSubmissionIDsByBatchIDs(ctx, liveBatchIDs)
	if err != nil {
		return err
	}
	if len(subIDs) > 0 {
		lockedSubs, err := qtx.LockSubmissionsByIDs(ctx, sortedUnique(subIDs))
		if err != nil {
			return err
		}
		for _, sub := range lockedSubs {
			if sub.Status == "queued" || sub.Status == "grading" {
				return errConflict("关联试卷仍有排队或正在批改的答卷，无法删除")
			}
			if sub.Status == "done" {
				return errConflict("关联试卷已有历史批改结果，无法删除")
			}
		}
	}

	for _, a := range lockedAsgns {
		st, err := qtx.HasAssignmentSubStates(ctx, a.ID)
		if err != nil {
			return err
		}
		if st.HasActive {
			return errConflict("该题目关联待批或批改中作业《" + a.Title + "》，无法删除")
		}
		if st.HasAny {
			return errConflict("该题目关联历史作业记录《" + a.Title + "》，无法删除")
		}
	}
	return nil
}

func (s *Service) reindexAndRefreshPaperTx(
	ctx context.Context, qtx *sqlcgen.Queries, paper sqlcgen.LockPapersByIDsRow, stamp time.Time,
) error {
	remPQs, err := qtx.ListRemainingPaperQuestionsOrder(ctx, paper.ID)
	if err != nil {
		return err
	}
	pqOrderByID := make(map[string]int32, len(remPQs))
	for idx, pq := range remPQs {
		targetIdx := int32(idx)
		pqOrderByID[pq.ID] = targetIdx
		if pq.OrderIndex != targetIdx {
			// Explicit column update preserves sibling embedding 100%.
			if err := qtx.UpdatePaperQuestionOrderIndex(ctx, sqlcgen.UpdatePaperQuestionOrderIndexParams{
				ID:         pq.ID,
				OrderIndex: targetIdx,
				UpdatedAt:  nextUpdatedAt(s.nowFn, pq.UpdatedAt, stamp),
			}); err != nil {
				return err
			}
		}
	}
	remItems, err := qtx.ListRemainingPaperItemsOrder(ctx, paper.ID)
	if err != nil {
		return err
	}
	for _, pi := range remItems {
		if targetIdx, ok := pqOrderByID[pi.ID]; ok && pi.OrderIndex != targetIdx {
			if err := qtx.UpdatePaperItemOrderIndex(ctx, sqlcgen.UpdatePaperItemOrderIndexParams{
				ID:         pi.ID,
				OrderIndex: targetIdx,
				UpdatedAt:  nextUpdatedAt(s.nowFn, pi.UpdatedAt, stamp),
			}); err != nil {
				return err
			}
		}
	}
	latexQs, err := qtx.ListPaperQuestionsForLatex(ctx, paper.ID)
	if err != nil {
		return err
	}
	return qtx.UpdatePaperFullLatex(ctx, sqlcgen.UpdatePaperFullLatexParams{
		ID:        paper.ID,
		FullLatex: renderPaperFullLatex(paper.Title, latexQs),
		UpdatedAt: nextUpdatedAt(s.nowFn, paper.UpdatedAt, stamp),
	})
}
