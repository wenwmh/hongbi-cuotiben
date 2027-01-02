package grading

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const maxTransientRetries = 5

// Deps groups dependencies required to construct the M3-B grading Service.
type Deps struct {
	Pool       *pgxpool.Pool
	Store      storage.Store
	PyTools    *pytools.Client
	PyToolsURL string
	PyToolsUDS string
	WorkDir    string
	Bridge     Bridge
	Logger     *slog.Logger
	NowFunc    func() time.Time
	Hub        *BatchEventHub
	PDFClient  *PDFClient
}

// Service implements Milestone 3-B: 35 teacher grading workbench routes + BatchEventHub SSE + PDF/ZIP export.
type Service struct {
	pool        *pgxpool.Pool
	q           *sqlcgen.Queries
	store       storage.Store
	pyTools     *pytools.Client
	pdfClient   *PDFClient
	workDir     string
	bridge      Bridge
	logger      *slog.Logger
	nowFn       func() time.Time
	riverClient *river.Client[pgx.Tx]
	hub         *BatchEventHub
	undo        *UndoStore

	sseMaxDuration time.Duration
	sseMaxPerUser  int
	sseConnMu      sync.Mutex
	sseConnsByUser map[string]int
	exportSem      chan struct{}
}

// NewService constructs a configured grading Service.
func NewService(deps Deps) (*Service, error) {
	if deps.Pool == nil || deps.Bridge == nil {
		return nil, errors.New("grading: Pool and Bridge are required")
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := deps.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	rc, err := river.NewClient(riverpgxv5.New(nil), &river.Config{})
	if err != nil {
		return nil, fmt.Errorf("grading: init insert-only river client: %w", err)
	}
	hub := deps.Hub
	if hub == nil {
		hub = NewBatchEventHub(deps.Pool, logger)
	}
	pdfCli := deps.PDFClient
	if pdfCli == nil && (deps.PyToolsURL != "" || deps.PyToolsUDS != "") {
		c, cErr := NewPDFClient(deps.PyToolsURL, deps.PyToolsUDS)
		if cErr != nil {
			logger.Warn("grading: init pdf client failed", "err", cErr)
		} else {
			pdfCli = c
		}
	}
	return &Service{
		pool:           deps.Pool,
		q:              sqlcgen.New(deps.Pool),
		store:          deps.Store,
		pyTools:        deps.PyTools,
		pdfClient:      pdfCli,
		workDir:        deps.WorkDir,
		bridge:         deps.Bridge,
		logger:         logger,
		nowFn:          nowFn,
		riverClient:    rc,
		hub:            hub,
		undo:           newUndoStore(nowFn),
		sseMaxDuration: defaultSSEMaxDuration,
		sseMaxPerUser:  defaultSSEMaxPerUser,
		sseConnsByUser: make(map[string]int),
		exportSem:      make(chan struct{}, 2),
	}, nil
}

// Hub exposes the multiplexed PostgreSQL LISTEN/NOTIFY batch event hub.
func (s *Service) Hub() *BatchEventHub { return s.hub }

// InvalidateUndoResults immediately evicts cached undo snapshots for resultIDs
// and releases any unreferenced storage assets pinned solely by those snapshots.
func (s *Service) InvalidateUndoResults(resultIDs []string) {
	var rel releasedUndoAssets
	for _, rid := range resultIDs {
		if rid == "" {
			continue
		}
		mergeReleased(&rel, s.undo.InvalidateResult(rid))
	}
	if len(rel.Figures) > 0 || len(rel.Corrections) > 0 || len(rel.Slices) > 0 {
		s.cleanupRetiredAssets(context.Background(), rel.Figures, rel.Corrections, rel.Slices, nil)
	}
}

// RegisterRoutes mounts all 34 Milestone 3-B grading routes (plus HEAD for media endpoints) onto /api.
func (s *Service) RegisterRoutes(api chi.Router) {
	// 1. Batches (18 routes, blueprint #11-#28)
	api.Get("/batches/summary", s.bridge.Wrap(s.handleListBatchSummariesFeed))
	api.Get("/batches", s.bridge.Wrap(s.handleListBatches))
	api.Post("/batches", s.bridge.Wrap(s.handleCreateBatch))
	api.Patch("/batches/{id}", s.bridge.Wrap(s.handlePatchBatch))
	api.Post("/submissions/{id}/recheck", s.bridge.Wrap(s.handleRecheckIncomplete))
	api.Get("/batches/{id}/report", s.bridge.Wrap(s.handleReport))
	api.Get("/batches/{id}", s.bridge.Wrap(s.handleGetBatch))
	api.Delete("/batches/{id}", s.bridge.Wrap(s.handleDeleteBatch))
	api.Patch("/batches/{id}/publish", s.bridge.Wrap(s.handlePublishBatch))
	api.Post("/batches/{id}/link-paper", s.bridge.Wrap(s.handleLinkPaper))
	api.Post("/batches/{id}/submissions", s.bridge.Wrap(s.handleCreateSubmission))
	api.Post("/batches/{id}/run", s.bridge.Wrap(s.handleRunBatchFailed))
	api.Get("/batches/{id}/events", s.handleBatchEvents)
	api.Get("/batches/{id}/stats", s.bridge.Wrap(s.handleBatchStats))
	api.Post("/batches/{id}/solve-anchor", s.bridge.Wrap(s.handleSolveAnchor))
	api.Patch("/batches/{id}/draft-standard", s.bridge.Wrap(s.handlePatchDraftStandard))
	api.Post("/batches/{id}/confirm-draft-standard", s.bridge.Wrap(s.handleConfirmDraftStandard))
	api.Delete("/batches/{id}/draft-standard", s.bridge.Wrap(s.handleDeleteDraftStandard))
	api.Post("/batches/{id}/calibrate-question", s.bridge.Wrap(s.handleCalibrateQuestion))
	api.Post("/batches/{id}/resolve-consensus-group", s.bridge.Wrap(s.handleResolveConsensusGroup))
	api.Post("/batches/{id}/auto-claim-students", s.bridge.Wrap(s.handleAutoClaimStudents))
	api.Post("/batches/{id}/promote-paper", s.bridge.Wrap(s.handlePromotePaper))
	api.Get("/batches/{id}/export/{format}", s.bridge.Wrap(s.handleExportBatch))

	// 2. Submissions (6 routes + HEAD on pages, blueprint #29-#33)
	api.Patch("/submissions/{id}", s.bridge.Wrap(s.handlePatchSubmission))
	api.Get("/submissions/{id}", s.bridge.Wrap(s.handleGetSubmission))
	api.Post("/submissions/{id}/run", s.bridge.Wrap(s.handleRunSubmission))
	api.Delete("/submissions/{id}", s.bridge.Wrap(s.handleDeleteSubmission))
	api.Get("/submissions/{id}/pages/{page}", s.bridge.Wrap(s.handleGetSubmissionPage))
	api.Head("/submissions/{id}/pages/{page}", s.bridge.Wrap(s.handleGetSubmissionPage))
	api.Get("/submissions/{id}/export.pdf", s.bridge.Wrap(s.handleExportSubmissionPDF))

	// 3. Question Results (11 routes + HEAD on slice, blueprint #34-#44)
	api.Get("/results/{resultId}/slice", s.bridge.Wrap(s.handleGetResultSlice))
	api.Head("/results/{resultId}/slice", s.bridge.Wrap(s.handleGetResultSlice))
	api.Post("/results/{resultId}/recrop-slice", s.bridge.Wrap(s.handleRecropSlice))
	api.Delete("/results/{resultId}/answer-regions/{regionIndex}", s.bridge.Wrap(s.handleDeleteAnswerRegion))
	api.Patch("/results/{resultId}", s.bridge.Wrap(s.handlePatchResult))
	api.Post("/results/{resultId}/undo", s.bridge.Wrap(s.handleUndoResult))
	api.Post("/results/{resultId}/resolve-recheck", s.bridge.Wrap(s.handleResolveRecheck))
	api.Post("/results/{resultId}/regrade", s.bridge.Wrap(s.handleRegradeResult))
	api.Post("/submissions/{id}/results", s.bridge.Wrap(s.handleCreateResult))
	api.Post("/results/{resultId}/split", s.bridge.Wrap(s.handleSplitResult))
	api.Post("/submissions/{id}/results/merge", s.bridge.Wrap(s.handleMergeResults))
	api.Delete("/results/{resultId}", s.bridge.Wrap(s.handleDeleteResult))
}

func (s *Service) now() time.Time {
	return s.nowFn().UTC().Truncate(time.Millisecond)
}

func (s *Service) readBatch(ctx context.Context, actor Actor, id string) (sqlcgen.Batch, error) {
	b, err := s.q.GetBatchByID(ctx, id)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Batch{}, errNotFound("记录不存在")
		}
		return sqlcgen.Batch{}, err
	}
	if err := checkOwner(actor, b.OwnerID); err != nil {
		return sqlcgen.Batch{}, err
	}
	return b, nil
}

func (s *Service) readSub(ctx context.Context, actor Actor, id string) (sqlcgen.Submission, sqlcgen.Batch, error) {
	sub, err := s.q.GetSubmissionByID(ctx, id)
	if err != nil {
		if db.IsNotFound(err) {
			return sqlcgen.Submission{}, sqlcgen.Batch{}, errNotFound("记录不存在")
		}
		return sqlcgen.Submission{}, sqlcgen.Batch{}, err
	}
	b, err := s.readBatch(ctx, actor, sub.BatchID)
	if err != nil {
		return sqlcgen.Submission{}, sqlcgen.Batch{}, err
	}
	return sub, b, nil
}

func (s *Service) maskAutoDraftBatch(ctx context.Context, b sqlcgen.Batch) BatchView {
	if b.PaperID == nil {
		return toBatchView(b, false)
	}
	p, err := s.q.GetPaperByID(ctx, *b.PaperID)
	if err == nil && isAutoDraftPaper(&p) {
		return toBatchView(b, true)
	}
	return toBatchView(b, false)
}

func pgTransientCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "40P01", "40001", "55P03":
			return pgErr.Code
		}
	}
	return ""
}

func withTransientRetry[T any](ctx context.Context, fn func() (T, error)) (T, error) {
	var zero T
	for attempt := 0; attempt < maxTransientRetries; attempt++ {
		res, err := fn()
		if code := pgTransientCode(err); code != "" {
			if attempt+1 < maxTransientRetries {
				timer := time.NewTimer(time.Duration(15*(attempt+1)) * time.Millisecond)
				select {
				case <-ctx.Done():
					timer.Stop()
					return zero, ctx.Err()
				case <-timer.C:
					continue
				}
			}
			if code == "55P03" {
				return zero, errConflict("资源锁定超时，请稍后重试")
			}
			return zero, errConflict("并发写入冲突，请稍后重试")
		}
		return res, err
	}
	return zero, errConflict("并发写入冲突，请稍后重试")
}
