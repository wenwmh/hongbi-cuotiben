package pool

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// HTTPBridge adapts httpx auth, rate-limit, strict JSON decoding, and error writing.
type HTTPBridge interface {
	RequireSearchActor(r *http.Request) (Actor, error)
	RequireTeacher(r *http.Request) (Actor, error)
	TakeAILimit(userID string) error
	TakeUploadLimit(userID string) error
	DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error
	WriteJSON(w http.ResponseWriter, status int, v any)
	Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc
}

// RerankFunc optionally executes LLM candidate reranking when mode == "rerank".
type RerankFunc func(ctx context.Context, ownerID, query string, candidates []RerankCandidate, limit int) ([]string, error)

// RerankCandidate describes a candidate document passed to RerankFunc.
type RerankCandidate struct {
	ID    string
	Title string
	Text  string
}

// Deps groups dependencies required to construct pool.Service.
type Deps struct {
	Pool    *pgxpool.Pool
	Store   storage.Store
	Box     *crypto.SecretBox
	PyTools *pytools.Client
	NetOpts netguard.Options
	NowFunc func() time.Time
	Logger  *slog.Logger
	Bridge  HTTPBridge
	Rerank  RerankFunc
}

// Service implements M2-B question pool CRUD/errata/delete-preview, topics CRUD, and hybrid search.
type Service struct {
	pool    *pgxpool.Pool
	q       *sqlcgen.Queries
	store   storage.Store
	box     *crypto.SecretBox
	py      *pytools.Client
	netOpts netguard.Options
	nowFn   func() time.Time
	logger  *slog.Logger
	bridge  HTTPBridge
	river   *river.Client[pgx.Tx]
	rerank  RerankFunc
}

// NewService constructs a configured pool Service with an insert-only River client.
func NewService(deps Deps) (*Service, error) {
	if deps.Pool == nil || deps.Bridge == nil {
		return nil, errors.New("pool: Pool and Bridge are required")
	}
	nowFn := deps.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	rc, err := river.NewClient(riverpgxv5.New(nil), &river.Config{})
	if err != nil {
		return nil, err
	}
	return &Service{
		pool:    deps.Pool,
		q:       sqlcgen.New(deps.Pool),
		store:   deps.Store,
		box:     deps.Box,
		py:      deps.PyTools,
		netOpts: deps.NetOpts,
		nowFn:   nowFn,
		logger:  logger,
		bridge:  deps.Bridge,
		river:   rc,
		rerank:  deps.Rerank,
	}, nil
}

// MountRoutes attaches all M2-B routes onto /api without overlapping M1-B, M2-A, or M2-C.
func (s *Service) MountRoutes(r chi.Router) {
	r.Post("/admin/search-index/generations", s.bridge.Wrap(s.handleGeneration))
	r.Get("/admin/search-index", s.bridge.Wrap(s.handleIndexHealth))
	r.Post("/admin/search-index/retry", s.bridge.Wrap(s.handleRetryIndex))
	// Question Pool CRUD, progressive listing, verify, delete-preview, detach delete, search
	r.Get("/questions", s.bridge.Wrap(s.handleListQuestions))
	r.Post("/questions", s.bridge.Wrap(s.handleCreateQuestion))
	r.Post("/questions/details", s.bridge.Wrap(s.questionDetails))
	r.Post("/questions/archive/export", s.bridge.Wrap(s.exportArchive))
	r.Post("/questions/archive/import", s.bridge.Wrap(s.importArchive))
	r.Post("/questions/delete-preview", s.bridge.Wrap(s.handleDeletePreview))
	r.Post("/questions/search", s.bridge.Wrap(s.handleSearchPaperQuestions))
	r.Get("/questions/{id}/similar", s.bridge.Wrap(s.handleSimilar))
	r.Get("/questions/{id}", s.bridge.Wrap(s.handleGetQuestion))
	r.Patch("/questions/{id}", s.bridge.Wrap(s.handlePatchQuestion))
	r.Delete("/questions/{id}", s.bridge.Wrap(s.handleDeleteQuestion))
	r.Post("/questions/{id}/verify", s.bridge.Wrap(s.handleVerifyQuestion))

	r.Get("/taxonomy", s.bridge.Wrap(s.listTaxonomy))
	r.Post("/taxonomy", s.bridge.Wrap(s.writeTaxonomy))
	r.Post("/taxonomy/prune", s.bridge.Wrap(s.pruneTaxonomy))
	r.Patch("/taxonomy/{id}", s.bridge.Wrap(s.writeTaxonomy))
	r.Delete("/taxonomy/{id}", s.bridge.Wrap(s.writeTaxonomy))
	r.Post("/questions/batch-taxonomy", s.bridge.Wrap(s.batchTaxonomy))

	// Topics CRUD
	r.Get("/topics", s.bridge.Wrap(s.handleListTopics))
	r.Post("/topics", s.bridge.Wrap(s.handleCreateTopic))
	r.Patch("/topics/{id}", s.bridge.Wrap(s.handlePatchTopic))
	r.Delete("/topics/{id}", s.bridge.Wrap(s.handleDeleteTopic))

	// Top-level hybrid / similar search
	r.Post("/v2/search", s.bridge.Wrap(s.handleSearchV2))
	r.Post("/search", s.bridge.Wrap(s.handleUnifiedSearch))
}

func (s *Service) enqueueIndexVectorsTx(ctx context.Context, tx pgx.Tx, ownerID string, questionIDs []string) error {
	unique := sortedUnique(questionIDs)
	if len(unique) == 0 || s.river == nil {
		return nil
	}
	_, err := s.river.InsertTx(ctx, tx, IndexVectorsArgs{
		QuestionIDs: unique,
		OwnerID:     ownerID,
	}, nil)
	return err
}

func (s *Service) loadLiveUsageCounts(ctx context.Context, ids []string) (map[string]int, error) {
	out := make(map[string]int, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := s.q.QuestionUsageCounts(ctx, ids)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		out[r.QuestionID] = int(r.Uses)
	}
	return out, nil
}
