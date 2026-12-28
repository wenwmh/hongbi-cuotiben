package grader

import (
	"context"
	"log/slog"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// VectorIndexWorker uses the same indexing protocol for both corpora.
type VectorIndexWorker struct {
	river.WorkerDefaults[queue.IndexVectorsArgs]
	ExtractWorker *extract.IndexVectorsWorker
	Pool          *pgxpool.Pool
	Box           *crypto.SecretBox
	PyTools       *pytools.Client
	Gateway       *agent.ModelGateway
	Logger        *slog.Logger
}

func (w *VectorIndexWorker) Work(ctx context.Context, job *river.Job[queue.IndexVectorsArgs]) error {
	worker := w.ExtractWorker
	if worker == nil {
		worker = &extract.IndexVectorsWorker{Pool: w.Pool, Box: w.Box, PyTools: w.PyTools, Gateway: w.Gateway, Logger: w.Logger}
	}
	return worker.Work(ctx, job)
}
