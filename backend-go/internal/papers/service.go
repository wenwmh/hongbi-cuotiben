package papers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const (
	maxLockOrderRetries       = 5
	legacyUploadJSONBodyLimit = 48 * 1024 * 1024
)

var (
	errLockOrderRetry = errors.New("lock order retry")
	validIDRe         = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
)

// ExtractPaperJobArgs matches the shared River job contract (Kind == "extract_paper").
type ExtractPaperJobArgs struct {
	PaperID string `json:"paperId"`
	OwnerID string `json:"ownerId"`
	RunID   string `json:"runId,omitempty"`
}

func (ExtractPaperJobArgs) Kind() string { return "extract_paper" }

func (ExtractPaperJobArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       river.QueueDefault,
		MaxAttempts: 3,
	}
}

// IndexVectorsJobArgs matches the shared River job contract (Kind == "index_vectors").
type IndexVectorsJobArgs struct {
	QuestionIDs []string `json:"questionIds"`
	PaperID     string   `json:"paperId"`
	OwnerID     string   `json:"ownerId"`
	All         bool     `json:"all,omitempty"`
	Force       bool     `json:"force,omitempty"`
}

func (IndexVectorsJobArgs) Kind() string { return "index_vectors" }

func (IndexVectorsJobArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       river.QueueDefault,
		MaxAttempts: 3,
	}
}

// Deps groups dependencies for the papers HTTP module.
type Deps struct {
	Box     *crypto.SecretBox
	Pool    *pgxpool.Pool
	Store   storage.Store
	Bridge  Bridge
	Logger  *slog.Logger
	NowFunc func() time.Time
	Hub     *PaperEventHub
}

// Service implements M2-C paper assembly, editing, split/merge, deletion guard, and SSE endpoints.
type Service struct {
	box            *crypto.SecretBox
	pool           *pgxpool.Pool
	q              *sqlcgen.Queries
	store          storage.Store
	bridge         Bridge
	logger         *slog.Logger
	nowFn          func() time.Time
	riverClient    *river.Client[pgx.Tx]
	hub            *PaperEventHub
	sseMaxDuration time.Duration
	sseMaxPerUser  int
	sseConnMu      sync.Mutex
	sseConnsByUser map[string]int
}

// NewService constructs a configured papers Service.
func NewService(deps Deps) (*Service, error) {
	if deps.Pool == nil || deps.Bridge == nil {
		return nil, errors.New("papers: Pool and Bridge are required")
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
		return nil, fmt.Errorf("papers: init insert-only river client: %w", err)
	}
	hub := deps.Hub
	if hub == nil {
		hub = NewPaperEventHub(deps.Pool, logger)
	}
	return &Service{box: deps.Box,
		pool:           deps.Pool,
		q:              sqlcgen.New(deps.Pool),
		store:          deps.Store,
		bridge:         deps.Bridge,
		logger:         logger,
		nowFn:          nowFn,
		riverClient:    rc,
		hub:            hub,
		sseMaxDuration: defaultSSEMaxDuration,
		sseMaxPerUser:  defaultSSEMaxPerUser,
		sseConnsByUser: make(map[string]int),
	}, nil
}

// Hub exposes the multiplexed PostgreSQL LISTEN/NOTIFY paper event hub.
func (s *Service) Hub() *PaperEventHub { return s.hub }

// RegisterRoutes mounts all M2-C paper & paper-question routes onto /api.
// Strictly avoids colliding with M1-B, M1-C, and M2-A routes.
func (s *Service) RegisterRoutes(api chi.Router) {
	api.Get("/papers/summary", s.bridge.Wrap(s.handleListSummaries))
	api.Get("/papers", s.bridge.Wrap(s.handleListPapers))
	api.Post("/papers", s.bridge.Wrap(s.handleCreatePaper))
	api.Post("/papers/assemble", s.bridge.Wrap(s.handleAssemblePaper))

	api.Get("/papers/{id}", s.bridge.Wrap(s.handleGetPaper))
	api.Patch("/papers/{id}", s.bridge.Wrap(s.handlePatchPaper))
	api.Delete("/papers/{id}", s.bridge.Wrap(s.handleDeletePaper))
	api.Post("/papers/{id}/promote", s.bridge.Wrap(s.handlePromotePaper))
	api.Post("/papers/{id}/run", s.bridge.Wrap(s.handleRunPaper))
	api.Post("/papers/{id}/index", s.bridge.Wrap(s.handleIndexPaper))
	api.Get("/papers/{id}/events", s.handlePaperEvents)

	api.Post("/papers/{id}/questions", s.bridge.Wrap(s.handleCreatePaperQuestion))
	api.Patch("/papers/{id}/questions/{qid}", s.bridge.Wrap(s.handlePatchPaperQuestionByPaper))
	api.Delete("/papers/{id}/questions/{qid}", s.bridge.Wrap(s.handleDeletePaperQuestionByPaper))
	api.Post("/papers/{id}/questions/{qid}/replace", s.bridge.Wrap(s.handleReplaceQuestion))
	api.Post("/papers/{id}/questions/{qid}/split", s.bridge.Wrap(s.handleSplitPaperQuestionByPaper))
	api.Post("/papers/{id}/questions/merge", s.bridge.Wrap(s.handleMergePaperQuestions))
	api.Post("/papers/{id}/questions/sort", s.bridge.Wrap(s.handleSortPaperQuestions))

	api.Patch("/paper-questions/{qid}", s.bridge.Wrap(s.handlePatchPaperQuestion))
	api.Delete("/paper-questions/{qid}", s.bridge.Wrap(s.handleDeletePaperQuestion))
	api.Post("/paper-questions/{qid}/split", s.bridge.Wrap(s.handleSplitPaperQuestion))
}

func (s *Service) now() time.Time {
	return s.nowFn().UTC().Truncate(time.Millisecond)
}

func (s *Service) enqueueExtractPaperTx(ctx context.Context, tx pgx.Tx, paperID, ownerID, runID string) error {
	if _, err := s.riverClient.InsertTx(ctx, tx, ExtractPaperJobArgs{
		PaperID: paperID,
		OwnerID: ownerID,
		RunID:   runID,
	}, nil); err != nil {
		return fmt.Errorf("enqueue extract_paper: %w", err)
	}
	return nil
}

func (s *Service) enqueueIndexVectorsTx(ctx context.Context, tx pgx.Tx, questionIDs []string, paperID, ownerID string) error {
	return s.enqueueIndexVectorsWithOptsTx(ctx, tx, questionIDs, paperID, ownerID, false)
}

func (s *Service) enqueueIndexVectorsWithOptsTx(ctx context.Context, tx pgx.Tx, questionIDs []string, paperID, ownerID string, all bool) error {
	if len(questionIDs) == 0 && paperID == "" {
		return nil
	}
	if questionIDs == nil {
		questionIDs = []string{}
	}
	if _, err := s.riverClient.InsertTx(ctx, tx, IndexVectorsJobArgs{
		QuestionIDs: questionIDs,
		PaperID:     paperID,
		OwnerID:     ownerID,
		All:         all,
		Force:       all,
	}, nil); err != nil {
		return fmt.Errorf("enqueue index_vectors: %w", err)
	}
	return nil
}

func publishPaperEventTx(ctx context.Context, tx pgx.Tx, p sqlcgen.Paper) error {
	pc := p.PageCount
	ev := PaperProgressEvent{
		Type:         "paper",
		PaperID:      p.ID,
		Status:       p.Status,
		ProgressText: p.ProgressText,
		PageCount:    &pc,
	}
	raw, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "SELECT pg_notify($1, $2)", PaperNotifyChannel, string(raw))
	return err
}

func checkOwner(actor Actor, ownerID string) error {
	if actor.Role != "admin" && actor.ID != ownerID {
		return errForbidden("没有权限")
	}
	return nil
}

func validateID(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if !validIDRe.MatchString(trimmed) {
		return "", errBadRequest("数据校验失败")
	}
	return trimmed, nil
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

func withLockOrderRetry[T any](ctx context.Context, fn func() (T, error)) (T, error) {
	var zero T
	for attempt := 0; attempt < maxLockOrderRetries; attempt++ {
		res, err := fn()
		if errors.Is(err, errLockOrderRetry) {
			continue
		}
		if code := pgTransientCode(err); code != "" {
			if attempt+1 < maxLockOrderRetries {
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
	return zero, errConflict("题目关联试卷发生并发变更，请重试")
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

func parseExpectedUpdatedAt(raw string) (time.Time, bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, false, nil
	}
	t, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return time.Time{}, false, errBadRequest("数据校验失败")
	}
	return t.UTC().Truncate(time.Millisecond), true, nil
}

func updatedAtMatches(expected, actual time.Time) bool {
	return expected.UTC().Truncate(time.Millisecond).Equal(actual.UTC().Truncate(time.Millisecond))
}
