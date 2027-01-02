package grader

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// FailRegradeTx reverts a stuck 'regrading' question_result to 'needs_review' and emits NOTIFY.
func FailRegradeTx(ctx context.Context, pool *pgxpool.Pool, store storage.Store, resultID, expectedReqID, reason string) error {
	return failRegradeTxWithDeps(ctx, &WorkerDeps{Pool: pool, Store: store}, resultID, expectedReqID, reason)
}

func failRegradeTxWithDeps(ctx context.Context, deps *WorkerDeps, resultID, expectedReqID, reason string) error {
	if deps == nil || deps.Pool == nil {
		return nil
	}
	pool, store := deps.Pool, deps.Store
	row, err := sqlcgen.New(pool).GetQuestionResultByID(ctx, resultID)
	if err != nil {
		if db.IsNotFound(err) {
			return nil
		}
		return err
	}
	var committed bool
	var failedRow sqlcgen.FailQuestionResultRegradeRow
	var subSaved sqlcgen.UpdateSubmissionTotalsRow
	var oldExp, oldExpDet *string

	err = runTxWithLockRetry(ctx, pool, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		committed = false
		sub, err := lockSubmissionForWrite(ctx, q, row.SubmissionID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		live, err := q.LockQuestionResultByID(ctx, resultID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		if live.SubmissionID != sub.ID || live.Status != "regrading" {
			return nil
		}
		var opts RegradeOptions
		if len(live.RegradeOptions) > 0 && string(live.RegradeOptions) != "null" {
			_ = json.Unmarshal(live.RegradeOptions, &opts)
		}
		if derefStr(opts.RequestID) != expectedReqID {
			return nil
		}
		comment := live.Comment
		if opts.RecheckOnly {
			code := SanitizeRecheckErrorReason(errors.New(reason))
			if _, err := tx.Exec(ctx, `UPDATE question_results SET recheck_status='failed', recheck_reason=$2 WHERE id=$1`, live.ID, code); err != nil {
				return err
			}
		} else if r := strings.TrimSpace(SanitizeDiagnosticText(reason)); r != "" {
			comment = TruncateRunes(joinNonEmptyLines(comment, "重批失败："+r), 6000)
		}
		failedRow, err = q.FailQuestionResultRegrade(ctx, sqlcgen.FailQuestionResultRegradeParams{
			ID: live.ID, Comment: comment, UpdatedAt: NextMonotonicTime(live.UpdatedAt),
		})
		if err != nil {
			return err
		}
		subSaved, oldExp, oldExpDet, err = RecomputeSubmissionTx(ctx, q, sub, sub.Status, sub.ProgressText, sub.Error, sub.AnswerSheetWarning)
		if err != nil {
			return err
		}
		committed = true
		return nil
	})
	if err != nil || !committed {
		return err
	}
	_ = PublishBatchEvent(ctx, pool, BatchEventPayload{
		Type: "result", BatchID: subSaved.BatchID, SubmissionID: subSaved.ID, ResultID: failedRow.ID, Status: failedRow.Status,
	})
	_ = PublishBatchEvent(ctx, pool, BatchEventPayload{
		Type: "submission", BatchID: subSaved.BatchID, SubmissionID: subSaved.ID, Status: subSaved.Status,
		ProgressText: subSaved.ProgressText, PageCount: subSaved.PageCount,
	})
	if store != nil {
		if oldExp != nil {
			_ = store.Delete(ctx, *oldExp)
		}
		if oldExpDet != nil {
			_ = store.Delete(ctx, *oldExpDet)
		}
	}
	if rerr := ReconcileBatchConsensus(ctx, deps, subSaved.BatchID); rerr != nil && deps.Logger != nil {
		deps.Logger.Warn("fail regrade batch consensus reconcile failed", "batchId", subSaved.BatchID, "resultId", failedRow.ID, "err", rerr)
	}
	return nil
}

func canRegradeRow(ctx context.Context, q *sqlcgen.Queries, paperID *string, row sqlcgen.QuestionResult) bool {
	effQID := derefStr(row.QuestionID)
	if effQID == "" {
		if hist, err := q.ListHistoricalMistakeQIDsByResultIDs(ctx, sqlcgen.ListHistoricalMistakeQIDsByResultIDsParams{
			Column1: []string{row.ID}, Column2: "",
		}); err == nil {
			for _, h := range hist {
				if h.QuestionID != nil && *h.QuestionID != "" {
					effQID = *h.QuestionID
					break
				}
			}
		}
	}
	if effQID == "" {
		return true
	}
	if paperID == nil || *paperID == "" {
		return false
	}
	slots, err := q.ListPaperQuestionsByPaperID(ctx, *paperID)
	if err != nil {
		return false
	}
	slotID := firstNonEmpty(derefStr(row.PaperItemID), derefStr(row.PaperQuestionID))
	if slotID != "" {
		for _, s := range slots {
			if s.ID == slotID {
				return s.QuestionID == effQID
			}
		}
		return false
	}
	targetNorm := NormalizeQuestionNo(row.QuestionNo)
	var hits []sqlcgen.ListPaperQuestionsByPaperIDRow
	for _, s := range slots {
		if NormalizeQuestionNo(s.No) == targetNorm {
			hits = append(hits, s)
		}
	}
	return len(hits) == 1 && hits[0].QuestionID == effQID
}

func stripRegionWarnings(regs []AnswerRegion) []AnswerRegion {
	out := make([]AnswerRegion, len(regs))
	for i, r := range regs {
		r.Warning = ""
		out[i] = r
	}
	return out
}

func applyWarningToRegions(regs []AnswerRegion, warning string) []AnswerRegion {
	out := stripRegionWarnings(regs)
	if warning == "" {
		return out
	}
	for i := range out {
		if i == 0 || out[i].Kind == "work" {
			out[i].Warning = warning
		}
	}
	return out
}

func applyWarningToMeta(m *AIMeta, warning string) *AIMeta {
	if m == nil {
		return nil
	}
	cp := *m
	cp.PositionWarning = warning
	return &cp
}
