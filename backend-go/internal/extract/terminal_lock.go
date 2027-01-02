package extract

import (
	"context"
	"errors"
	"sort"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/domainpolicy"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
)

var errExtractPaperTerminal = errors.New("paper belongs to a terminal batch; aborting destructive extract overwrite")

type queryRowRunner interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// isPaperSetTerminal reports whether any paper in paperIDs is linked to a terminal batch
// (offline published=true without assignments, or online assignment with any returned submission).
func isPaperSetTerminal(ctx context.Context, qr queryRowRunner, paperIDs []string) (bool, error) {
	if len(paperIDs) == 0 || qr == nil {
		return false, nil
	}
	var terminal bool
	err := qr.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1
			FROM batches b
			WHERE b.paper_id = ANY($1::text[])
			  AND (
				(b.published = true AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.batch_id = b.id))
				OR EXISTS (
					SELECT 1
					FROM assignments a
					JOIN assignment_submissions asub ON asub.assignment_id = a.id
					WHERE a.batch_id = b.id AND asub.state = 'returned'
				)
			  )
		)`,
		paperIDs,
	).Scan(&terminal)
	return terminal, err
}

// lockBatchesAndPapersOrderedTx acquires locks in strict global 12-table order:
// #2 batches (COLLATE "C" ASC) -> #3 papers (COLLATE "C" ASC), retrying if new batches appear concurrently.
func lockBatchesAndPapersOrderedTx(
	ctx context.Context,
	qtx *sqlcgen.Queries,
	paperIDs []string,
	requiredPaperID string,
) (map[string]sqlcgen.Paper, []string, error) {
	sortedPIDs := uniqueSortedStrings(paperIDs)
	lockedBatchSet := make(map[string]struct{})
	if len(sortedPIDs) > 0 {
		batchIDs, err := qtx.ListBatchIDsByPaperIDs(ctx, sortedPIDs)
		if err != nil {
			return nil, nil, err
		}
		if len(batchIDs) > 0 {
			lockedBatches, err := qtx.LockBatchesByIDs(ctx, batchIDs)
			if err != nil {
				return nil, nil, err
			}
			for _, b := range lockedBatches {
				lockedBatchSet[b.ID] = struct{}{}
			}
		}
	}

	lockedPapers := make(map[string]sqlcgen.Paper, len(sortedPIDs))
	for _, pid := range sortedPIDs {
		p, err := qtx.LockPaperByID(ctx, pid)
		if err != nil {
			if db.IsNotFound(err) && pid != requiredPaperID {
				continue
			}
			return nil, nil, err
		}
		lockedPapers[pid] = p
	}

	if len(sortedPIDs) > 0 {
		postBatchIDs, err := qtx.ListBatchIDsByPaperIDs(ctx, sortedPIDs)
		if err != nil {
			return nil, nil, err
		}
		for _, bid := range postBatchIDs {
			if _, ok := lockedBatchSet[bid]; !ok {
				return nil, nil, errLockOrderRetry
			}
		}
	}
	return lockedPapers, sortedPIDs, nil
}

func uniqueSortedStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

// isDestructiveRedraw reports whether redrawing a question would destructively overwrite
// already-verified/teacher-reviewed diagram state or mutate an established figure kind.
func isDestructiveRedraw(poolStatus, curFigKind string, curFigSvg, reviewedSvgHash *string, nextFigKind string) bool {
	if poolStatus == "verified" {
		return true
	}
	if svg := derefTrim(curFigSvg); svg != "" && !domainpolicy.PendingVectorReview(curFigKind, svg, reviewedSvgHash) {
		return true
	}
	if curFigKind != "" && curFigKind != "none" && nextFigKind != "" && nextFigKind != curFigKind {
		return true
	}
	return false
}
