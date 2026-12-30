package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// CompositeErrorHandler chains multiple river.ErrorHandler implementations (extract + grader).
type CompositeErrorHandler struct {
	handlers []river.ErrorHandler
}

func NewCompositeErrorHandler(handlers ...river.ErrorHandler) river.ErrorHandler {
	var clean []river.ErrorHandler
	for _, h := range handlers {
		if h != nil {
			clean = append(clean, h)
		}
	}
	return &CompositeErrorHandler{handlers: clean}
}

func (c *CompositeErrorHandler) HandleError(ctx context.Context, job *rivertype.JobRow, err error) *river.ErrorHandlerResult {
	for _, h := range c.handlers {
		if res := h.HandleError(ctx, job, err); res != nil {
			return res
		}
	}
	return nil
}

func (c *CompositeErrorHandler) HandlePanic(ctx context.Context, job *rivertype.JobRow, panicVal any, trace string) *river.ErrorHandlerResult {
	for _, h := range c.handlers {
		if res := h.HandlePanic(ctx, job, panicVal, trace); res != nil {
			return res
		}
	}
	return nil
}

// GraderErrorHandler transitions stuck submissions, draft standards, or regrading results to terminal
// failure state on final attempts or panics, waking any waiting workers via hongbi_batch_events NOTIFY.
type GraderErrorHandler struct {
	pool   *pgxpool.Pool
	logger *slog.Logger
}

func NewGraderErrorHandler(pool *pgxpool.Pool, logger *slog.Logger) river.ErrorHandler {
	if logger == nil {
		logger = slog.Default()
	}
	return &GraderErrorHandler{pool: pool, logger: logger}
}

func (h *GraderErrorHandler) HandleError(_ context.Context, job *rivertype.JobRow, err error) *river.ErrorHandlerResult {
	if job == nil || h.pool == nil || job.Attempt < job.MaxAttempts {
		return nil
	}
	msg := "后台任务失败，请重试"
	if err != nil && err.Error() != "" {
		msg = TruncateRunes(SanitizeDiagnosticText(err.Error()), 500)
	}
	h.failTerminal(job, msg)
	return nil
}

func (h *GraderErrorHandler) HandlePanic(_ context.Context, job *rivertype.JobRow, panicVal any, trace string) *river.ErrorHandlerResult {
	if h.logger != nil && job != nil {
		h.logger.Error("grader worker panic", "kind", job.Kind, "jobId", job.ID, "panic", fmt.Sprint(panicVal), "trace", TruncateRunes(trace, 2000))
	}
	if job == nil || h.pool == nil {
		return nil
	}
	switch job.Kind {
	case (queue.GradeSubmissionArgs{}).Kind():
		h.failTerminal(job, "答卷批改任务发生内部异常，请重新批改")
		return &river.ErrorHandlerResult{SetCancelled: true}
	case (queue.SolveAnchorArgs{}).Kind():
		h.failTerminal(job, "独立定锚任务发生内部异常，请重试")
		return &river.ErrorHandlerResult{SetCancelled: true}
	case (queue.RegradeQuestionArgs{}).Kind():
		h.failTerminal(job, "单题重批任务发生内部异常，请重试")
		return &river.ErrorHandlerResult{SetCancelled: true}
	}
	return nil
}

func (h *GraderErrorHandler) failTerminal(job *rivertype.JobRow, errMsg string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	switch job.Kind {
	case (queue.GradeSubmissionArgs{}).Kind():
		var args queue.GradeSubmissionArgs
		if json.Unmarshal(job.EncodedArgs, &args) == nil && args.SubmissionID != "" {
			h.failSubmission(ctx, args, errMsg)
		}
	case (queue.SolveAnchorArgs{}).Kind():
		var args queue.SolveAnchorArgs
		if json.Unmarshal(job.EncodedArgs, &args) == nil && args.BatchID != "" {
			_ = FailSolveAnchorTx(ctx, h.pool, args.BatchID, args.Token, errMsg)
		}
	case (queue.RegradeQuestionArgs{}).Kind():
		var args queue.RegradeQuestionArgs
		if json.Unmarshal(job.EncodedArgs, &args) == nil && args.ResultID != "" {
			_ = FailRegradeTx(ctx, h.pool, nil, args.ResultID, args.RequestID, errMsg)
		}
	}
}

func (h *GraderErrorHandler) failSubmission(ctx context.Context, args queue.GradeSubmissionArgs, errMsg string) {
	var updated sqlcgen.UpdateSubmissionStateRow
	var committed bool
	err := runTxWithLockRetry(ctx, h.pool, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		committed = false
		sub, err := lockSubmissionForWrite(ctx, q, args.SubmissionID)
		if err != nil {
			if db.IsNotFound(err) {
				return nil
			}
			return err
		}
		if derefStr(sub.GradingRunID) != args.RunID {
			return nil
		}
		if sub.Status != "queued" && sub.Status != "grading" {
			return nil
		}
		updated, err = q.UpdateSubmissionState(ctx, sqlcgen.UpdateSubmissionStateParams{
			ID: sub.ID, Status: "failed", ProgressText: "", Error: &errMsg,
			PageCount: sub.PageCount, RenderedPageSetID: sub.RenderedPageSetID,
			ProcessingToken: nil, UpdatedAt: NextMonotonicTime(sub.UpdatedAt),
		})
		if err != nil {
			return err
		}
		committed = true
		return nil
	})
	if err != nil || !committed {
		return
	}
	_ = PublishBatchEvent(ctx, h.pool, BatchEventPayload{
		Type: "submission", BatchID: updated.BatchID, SubmissionID: updated.ID,
		Status: "failed", ProgressText: "", PageCount: updated.PageCount,
	})
}
