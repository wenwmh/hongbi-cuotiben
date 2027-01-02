package papers

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

const runHistoryBlockedMsg = "该试卷已产生批改或错题记录（或存在进行中的发布/作业批次），无法重新提取。请另行导入新试卷或通过单题修订维护"

func guardPaperRerunTx(
	ctx context.Context,
	tx pgx.Tx,
	qtx *sqlcgen.Queries,
	live sqlcgen.Paper,
	batches []sqlcgen.ListBatchesByPaperIDRow,
	lockedQs []sqlcgen.LockPaperReferencedQuestionsRow,
) error {
	if err := assertPaperIdleTx(ctx, qtx, live, batches, runHistoryBlockedMsg); err != nil {
		return err
	}
	if len(batches) > 0 {
		batchIDs := make([]string, len(batches))
		for i, b := range batches {
			batchIDs[i] = b.ID
		}
		var hasBatchHistory bool
		if err := tx.QueryRow(ctx, `
			SELECT (
				EXISTS (
					SELECT 1 FROM submissions s
					WHERE s.batch_id = ANY($1::text[]) AND s.status = 'done'
				)
				OR EXISTS (
					SELECT 1 FROM assignment_submissions asub
					JOIN assignments a ON a.id = asub.assignment_id
					WHERE a.batch_id = ANY($1::text[])
				)
			)::boolean`, batchIDs).Scan(&hasBatchHistory); err != nil {
			return err
		}
		if hasBatchHistory {
			return errConflict(runHistoryBlockedMsg)
		}
	}
	items, err := qtx.LockPaperItemsByPaper(ctx, sqlcgen.LockPaperItemsByPaperParams{
		PaperID: live.ID,
		Column2: "",
	})
	if err != nil {
		return err
	}
	if len(items) > 0 {
		itemIDs := make([]string, len(items))
		for i, it := range items {
			itemIDs[i] = it.ID
		}
		hist, err := qtx.CheckPaperPositionHistory(ctx, sqlcgen.CheckPaperPositionHistoryParams{
			Column1: itemIDs,
			Column2: itemIDs,
		})
		if err != nil {
			return err
		}
		if hist.HasResults || hist.HasMistakes {
			return errConflict(runHistoryBlockedMsg)
		}
	}
	var exclusiveQIDs []string
	for _, q := range lockedQs {
		if q.UsageCount <= 1 {
			exclusiveQIDs = append(exclusiveQIDs, q.ID)
		}
	}
	if len(exclusiveQIDs) > 0 {
		var hasExclusiveHistory bool
		if err := tx.QueryRow(ctx, `
			SELECT (
				EXISTS (SELECT 1 FROM question_results qr WHERE qr.question_id = ANY($1::text[]))
				OR EXISTS (SELECT 1 FROM mistakes m WHERE m.question_id = ANY($1::text[]))
			)::boolean`, exclusiveQIDs).Scan(&hasExclusiveHistory); err != nil {
			return err
		}
		if hasExclusiveHistory {
			return errConflict(runHistoryBlockedMsg)
		}
	}
	return nil
}
