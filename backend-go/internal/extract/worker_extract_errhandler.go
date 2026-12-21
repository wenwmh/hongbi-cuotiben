package extract

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// ExtractErrorHandler is a River ErrorHandler that catches panics and final job failures
// for extract_paper jobs, transitioning stuck papers to 'failed' with a fresh timeout context.
type ExtractErrorHandler struct {
	pool   *pgxpool.Pool
	logger *slog.Logger
}

// NewExtractErrorHandler constructs a River ErrorHandler backed by pool.
func NewExtractErrorHandler(pool *pgxpool.Pool, logger *slog.Logger) river.ErrorHandler {
	if logger == nil {
		logger = slog.Default()
	}
	return &ExtractErrorHandler{pool: pool, logger: logger}
}

func (h *ExtractErrorHandler) HandleError(_ context.Context, job *rivertype.JobRow, err error) *river.ErrorHandlerResult {
	if job == nil || job.Kind != (queue.ExtractPaperArgs{}).Kind() {
		return nil
	}
	if job.Attempt >= job.MaxAttempts {
		msg := "试卷提取失败，请重试"
		if err != nil && err.Error() != "" {
			msg = truncateErrMsg(err.Error(), 500)
		}
		h.markExtractPaperFailed(job, msg)
	}
	return nil
}

func (h *ExtractErrorHandler) HandlePanic(_ context.Context, job *rivertype.JobRow, panicVal any, trace string) *river.ErrorHandlerResult {
	if h.logger != nil {
		h.logger.Error("river worker panic",
			"kind", jobKindSafe(job),
			"jobId", jobIDSafe(job),
			"panic", fmt.Sprint(panicVal),
			"trace", truncateErrMsg(trace, 2000),
		)
	}
	if job != nil && job.Kind == (queue.ExtractPaperArgs{}).Kind() {
		h.markExtractPaperFailed(job, "试卷提取任务发生内部异常，请重新提取")
		return &river.ErrorHandlerResult{SetCancelled: true}
	}
	return nil
}

func (h *ExtractErrorHandler) markExtractPaperFailed(job *rivertype.JobRow, errMsg string) {
	if h.pool == nil || job == nil {
		return
	}
	var args queue.ExtractPaperArgs
	if err := json.Unmarshal(job.EncodedArgs, &args); err != nil || args.PaperID == "" {
		return
	}
	cleanupCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	q := sqlcgen.New(h.pool)
	failed, err := q.FailPaperIfExtracting(cleanupCtx, sqlcgen.FailPaperIfExtractingParams{
		ID:        args.PaperID,
		Error:     &errMsg,
		UpdatedAt: nextMonotonicTime(),
	})
	if err != nil {
		return
	}
	if perr := PublishPaperEvent(cleanupCtx, h.pool, PaperEventPayload{
		PaperID:   failed.ID,
		Status:    "failed",
		Progress:  0,
		Stage:     "failed",
		Error:     &errMsg,
		PageCount: failed.PageCount,
		UpdatedAt: assets.FormatTime(failed.UpdatedAt),
	}); perr != nil && h.logger != nil {
		h.logger.Error("publish failed paper event in error handler", "paperId", failed.ID, "err", perr)
	}
}

func jobKindSafe(job *rivertype.JobRow) string {
	if job == nil {
		return ""
	}
	return job.Kind
}

func jobIDSafe(job *rivertype.JobRow) int64 {
	if job == nil {
		return 0
	}
	return job.ID
}
