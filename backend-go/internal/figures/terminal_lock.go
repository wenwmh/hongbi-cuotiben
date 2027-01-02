package figures

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
)

const terminalFigureMutationBlockedMsg = "关联批次已发布或已发还，禁止删除或清空原题配图；请另存为独立变式后修改"

func isDestructiveFigureMutation(req figureMutationReq) bool {
	return req.Mode == modeClearStem ||
		req.Mode == modeClearOption ||
		(req.Mode == modeRecropOption && req.ClearStemFigure)
}

// lockBatchesForPapersTx locks all batches referencing paperIDs in global #2 COLLATE "C" ASC order.
func lockBatchesForPapersTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	paperIDs []string,
) ([]string, map[string]struct{}, error) {
	if len(paperIDs) == 0 {
		return nil, map[string]struct{}{}, nil
	}
	ids, err := qtx.ListBatchIDsByPaperIDs(ctx, paperIDs)
	if err != nil {
		return nil, nil, err
	}
	known := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		known[id] = struct{}{}
	}
	if len(ids) > 0 {
		if _, err := qtx.LockBatchesByIDs(ctx, ids); err != nil {
			return nil, nil, err
		}
	}
	return ids, known, nil
}

// recheckBatchesForPapersTx verifies no new batches linked concurrently after locking papers.
func recheckBatchesForPapersTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	paperIDs []string,
	known map[string]struct{},
) error {
	if len(paperIDs) == 0 {
		return nil
	}
	postIDs, err := qtx.ListBatchIDsByPaperIDs(ctx, paperIDs)
	if err != nil {
		return err
	}
	for _, id := range postIDs {
		if _, ok := known[id]; !ok {
			return errLockOrderRetry
		}
	}
	return nil
}

// checkTerminalBatchGuardTx rejects destructive figure mutations when any locked batch
// is already terminal (offline published=true OR online assignment_submissions.state='returned').
func checkTerminalBatchGuardTx(ctx context.Context, tx pgx.Tx, batchIDs []string, req figureMutationReq) error {
	if !isDestructiveFigureMutation(req) || len(batchIDs) == 0 {
		return nil
	}
	var terminal bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM batches b
			WHERE b.id = ANY($1::text[])
			  AND (
				(NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id) AND b.published = true)
				OR EXISTS (
					SELECT 1
					FROM assignments a
					JOIN assignment_submissions asub ON asub.assignment_id = a.id
					WHERE a.batch_id = b.id AND asub.state = 'returned'
				)
			  )
		)::boolean`, batchIDs,
	).Scan(&terminal); err != nil {
		return err
	}
	if terminal {
		return assets.ErrConflict(terminalFigureMutationBlockedMsg)
	}
	return nil
}
