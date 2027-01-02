package grader

import (
	"context"
	"errors"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func renewSolveLease(ctx context.Context, pool *pgxpool.Pool, batchID, token string) bool {
	renewCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	tx, err := pool.Begin(renewCtx)
	if err != nil {
		return true
	}
	defer func() { _ = tx.Rollback(renewCtx) }()
	q := sqlcgen.New(tx)
	live, err := q.LockBatchByID(renewCtx, batchID)
	if err != nil {
		// Only terminate heartbeat if batch was deleted; tolerate transient lock/network blips.
		return !db.IsNotFound(err)
	}
	if formalPaperSupersedesSolveAnchor(renewCtx, q, live.PaperID) {
		return false
	}
	if terminal, terr := isBatchInTerminalReleaseStateTx(renewCtx, tx, live); terr != nil {
		return true
	} else if terminal {
		return false
	}
	ds := ParseDraftStandard(live.DraftStandard)
	if ds == nil || ds.Status != "solving" || derefStr(ds.SolvingToken) != token {
		return false
	}
	ts := NextUpdatedAtISO(ds.UpdatedAt)
	ds.SolvingStartedAt = &ts
	ds.UpdatedAt = ts
	if err := q.UpdateBatchDraftStandard(renewCtx, sqlcgen.UpdateBatchDraftStandardParams{
		ID: batchID, DraftStandard: mustMarshalNoEscape(ds),
	}); err != nil {
		return true
	}
	_ = tx.Commit(renewCtx)
	return true
}

func finalizeSolveAnchorReady(ctx context.Context, pool *pgxpool.Pool, batchID, subID, token string, qs []DraftStandardQuestion) (bool, string, error) {
	written := false
	finalStatus := ""
	err := runTxWithLockRetry(ctx, pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		written = false
		finalStatus = ""
		live, err := q.LockBatchByID(ctx, batchID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		if terminal, terr := isBatchInTerminalReleaseStateTx(ctx, tx, live); terr != nil {
			return terr
		} else if terminal {
			return nil
		}
		if formalPaperSupersedesSolveAnchor(ctx, q, live.PaperID) {
			return nil
		}
		ds := ParseDraftStandard(live.DraftStandard)
		if ds == nil || derefStr(ds.SolvingToken) != token {
			return nil
		}
		finalQs := assignDraftSlotIDs(ctx, q, live.PaperID, ds, qs)
		blockers := collectDraftAnchorBlockers(finalQs)
		nextStatus := "ready"
		if len(blockers) > 0 && ds.RequireConfirmation {
			nextStatus = "needs_confirmation"
		}
		ts := NextUpdatedAtISO(ds.UpdatedAt)
		nextDS := DraftStandard{
			Status:              nextStatus,
			SourceSubmissionID:  &subID,
			SolvingToken:        nil,
			SolvingOwner:        nil,
			SolvingStartedAt:    nil,
			GeneratedAt:         &ts,
			UpdatedAt:           ts,
			Error:               nil,
			RequireConfirmation: ds.RequireConfirmation,
			NeedsConfirmation:   len(blockers) > 0,
			AnchorBlockers:      blockers,
			Questions:           finalQs,
		}
		if err := q.UpdateBatchDraftStandard(ctx, sqlcgen.UpdateBatchDraftStandardParams{
			ID: batchID, DraftStandard: mustMarshalNoEscape(nextDS),
		}); err != nil {
			return err
		}
		written = true
		finalStatus = nextStatus
		return nil
	})
	return written, finalStatus, err
}

func handleSolveAnchorErr(parentCtx context.Context, leaseLost *atomic.Bool, pool *pgxpool.Pool, batchID, token string, runErr error, hasRiverQueue bool) (string, error) {
	if leaseLost != nil && leaseLost.Load() {
		return "superseded", nil
	}
	if parentCtx != nil && parentCtx.Err() != nil {
		return "", parentCtx.Err()
	}
	if pgTransientLockCode(runErr) != "" {
		return "", runErr
	}
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if hasRiverQueue && agent.IsTransientError(runErr) {
		_ = renewSolveLease(cleanupCtx, pool, batchID, token)
		return "", runErr
	}
	safeErr := TruncateRunes(SanitizeDiagnosticText(runErr.Error()), 4000)
	if err := FailSolveAnchorTx(cleanupCtx, pool, batchID, token, safeErr); err == nil {
		return "", wrapTerminalHandled(errors.New(safeErr))
	}
	return "superseded", nil
}

// FailSolveAnchorTx marks an active solving draft_standard as failed and notifies waiting workers.
// If the batch is already published offline or has any returned online submission, it safely
// abandons overwriting draft_standard.
func FailSolveAnchorTx(ctx context.Context, pool *pgxpool.Pool, batchID, expectedToken, reason string) error {
	var updated bool
	err := runTxWithLockRetry(ctx, pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		updated = false
		live, err := q.LockBatchByID(ctx, batchID)
		if err != nil {
			return err
		}
		if terminal, terr := isBatchInTerminalReleaseStateTx(ctx, tx, live); terr != nil {
			return terr
		} else if terminal {
			return nil
		}
		ds := ParseDraftStandard(live.DraftStandard)
		if ds == nil || ds.Status != "solving" || derefStr(ds.SolvingToken) != expectedToken {
			return errors.New("solving token superseded")
		}
		safeReason := TruncateRunes(SanitizeDiagnosticText(reason), 4000)
		ts := NextUpdatedAtISO(ds.UpdatedAt)
		ds.Status = "failed"
		ds.SolvingToken = nil
		ds.SolvingOwner = nil
		ds.SolvingStartedAt = nil
		ds.UpdatedAt = ts
		ds.Error = &safeReason
		if err := q.UpdateBatchDraftStandard(ctx, sqlcgen.UpdateBatchDraftStandardParams{
			ID: batchID, DraftStandard: mustMarshalNoEscape(ds),
		}); err != nil {
			return err
		}
		updated = true
		return nil
	})
	if err != nil {
		return err
	}
	if updated {
		_ = PublishBatchEvent(ctx, pool, BatchEventPayload{
			Type: "batch_draft", BatchID: batchID, Status: "failed", ProgressText: "批次共享标准定锚失败",
		})
	}
	return nil
}
