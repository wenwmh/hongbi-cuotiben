package httpx

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const maxSeenAuxCalls = 10000

// AuxCall describes one runtime auxiliary AI call (or extraCall) to record with callId dedup.
type AuxCall struct {
	CallID       string
	InputTokens  int64
	OutputTokens int64
	CostUsd      float64
}

// AuxUsageTracker records runtime auxiliary AI usage (e.g. mistake hints) with callId dedup,
// matching auxAiUsageByUser in apps/api/src/index.ts & apps/api/src/admin.ts.
type AuxUsageTracker struct {
	mu        sync.RWMutex
	byUser    map[string]AiUsageTotals
	seen      map[string]struct{}
	seenRing  []string
	ringHead  int
	ringCount int
}

func NewAuxUsageTracker() *AuxUsageTracker {
	return &AuxUsageTracker{
		byUser:   make(map[string]AiUsageTotals),
		seen:     make(map[string]struct{}),
		seenRing: make([]string, maxSeenAuxCalls),
	}
}

// Record adds a single runtime AI call's token and cost metrics for ownerID, deduplicating by callID.
func (t *AuxUsageTracker) Record(ownerID, callID string, inputTokens, outputTokens int64, costUsd float64) {
	t.RecordCalls(ownerID, AuxCall{
		CallID:       callID,
		InputTokens:  inputTokens,
		OutputTokens: outputTokens,
		CostUsd:      costUsd,
	})
}

// RecordCalls records a primary AI call and any extraCalls for ownerID with bounded FIFO callId dedup.
func (t *AuxUsageTracker) RecordCalls(ownerID string, primary AuxCall, extraCalls ...AuxCall) {
	if ownerID == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.recordOneLocked(ownerID, primary)
	for _, ex := range extraCalls {
		t.recordOneLocked(ownerID, ex)
	}
}

func (t *AuxUsageTracker) recordOneLocked(ownerID string, call AuxCall) {
	if call.CallID != "" {
		key := "id:" + call.CallID
		if _, dup := t.seen[key]; dup {
			return
		}
		if t.ringCount >= maxSeenAuxCalls {
			oldest := t.seenRing[t.ringHead]
			t.seenRing[t.ringHead] = ""
			delete(t.seen, oldest)
			t.seenRing[t.ringHead] = key
			t.ringHead = (t.ringHead + 1) % maxSeenAuxCalls
		} else {
			idx := (t.ringHead + t.ringCount) % maxSeenAuxCalls
			t.seenRing[idx] = key
			t.ringCount++
		}
		t.seen[key] = struct{}{}
	}
	cur := t.byUser[ownerID]
	cur.TotalTokens += call.InputTokens + call.OutputTokens
	cur.EstimatedCostUsd += call.CostUsd
	t.byUser[ownerID] = cur
}

// Snapshot returns a copy of accumulated runtime auxiliary usage keyed by user ID.
func (t *AuxUsageTracker) Snapshot() map[string]AiUsageTotals {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make(map[string]AiUsageTotals, len(t.byUser))
	for k, v := range t.byUser {
		out[k] = v
	}
	return out
}

// ServerDeps groups dependencies required to construct the HTTP Server.
type ServerDeps struct {
	VNext                  *VNext
	Config                 *config.Config
	Pool                   *pgxpool.Pool
	Box                    *crypto.SecretBox
	Storage                storage.Store
	PyTools                *pytools.Client
	Logger                 *slog.Logger
	BrandResolver          func() config.BrandConfig
	NowFunc                func() time.Time
	ReadyTimeout           time.Duration
	RiverReadyCheck        func(ctx context.Context) error
	RouteModules           []RouteRegistrar
	SkipGlobalRouteModules bool
}

// Server hosts all HTTP middleware, rate limiters, and Milestone 1 production route handlers.
type Server struct {
	vnext         *VNext
	cfg           *config.Config
	pool          *pgxpool.Pool
	queries       *sqlcgen.Queries
	box           *crypto.SecretBox
	storage       storage.Store
	pyTools       *pytools.Client
	logger        *slog.Logger
	brandResolver func() config.BrandConfig
	nowFn         func() time.Time
	readyTimeout  time.Duration
	riverMu       sync.RWMutex
	riverCheck    func(ctx context.Context) error
	dummyHash     string

	loginPairFailLimiter   *WindowLimiter
	loginIPFailLimiter     *WindowLimiter
	loginIPBurstLimiter    *WindowLimiter
	registerIPBurstLimiter *WindowLimiter
	registerIPFailLimiter  *WindowLimiter
	registerUserLimiter    *WindowLimiter
	activateUserLimiter    *WindowLimiter
	aiLimiter              *WindowLimiter
	uploadLimiter          *WindowLimiter

	auxUsage          *AuxUsageTracker
	router            chi.Router
	apiRouter         chi.Router
	extraModules      []RouteRegistrar
	skipGlobalModules bool
}

// NewServer creates and wires the HTTP server with all Milestone 1 production endpoints.
func NewServer(deps ServerDeps) (*Server, error) {
	if deps.Config == nil {
		return nil, errors.New("server config is required")
	}
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := deps.NowFunc
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	brandResolver := deps.BrandResolver
	if brandResolver == nil {
		b := deps.Config.Brand
		brandResolver = func() config.BrandConfig { return b }
	}

	dummyHash, err := crypto.HashPassword(uuid.NewString())
	if err != nil {
		return nil, err
	}

	store := deps.Storage
	if store == nil {
		switch deps.Config.StorageDriver {
		case "", "local":
			if deps.Config.LocalStorageDir != "" {
				localFS, storeErr := storage.NewLocalFS(deps.Config.LocalStorageDir)
				if storeErr != nil {
					return nil, storeErr
				}
				store = localFS
			}
		case "s3":
			return nil, errors.New(`storage driver "s3" requires a configured Storage backend`)
		default:
			return nil, fmt.Errorf("unsupported storage driver %q", deps.Config.StorageDriver)
		}
	}

	s := &Server{
		vnext:                  deps.VNext,
		cfg:                    deps.Config,
		pool:                   deps.Pool,
		queries:                sqlcgen.New(deps.Pool),
		box:                    deps.Box,
		storage:                store,
		pyTools:                deps.PyTools,
		logger:                 logger,
		brandResolver:          brandResolver,
		nowFn:                  nowFn,
		readyTimeout:           deps.ReadyTimeout,
		riverCheck:             deps.RiverReadyCheck,
		dummyHash:              dummyHash,
		loginPairFailLimiter:   NewWindowLimiter(8, time.Minute),
		loginIPFailLimiter:     NewWindowLimiter(60, time.Minute),
		loginIPBurstLimiter:    NewWindowLimiter(120, time.Minute),
		registerIPBurstLimiter: NewWindowLimiter(60, time.Minute),
		registerIPFailLimiter:  NewWindowLimiter(8, time.Minute),
		registerUserLimiter:    NewWindowLimiter(8, time.Minute),
		activateUserLimiter:    NewWindowLimiter(15, time.Minute),
		aiLimiter:              NewWindowLimiter(12, time.Minute),
		uploadLimiter:          NewWindowLimiter(120, time.Minute),
		auxUsage:               NewAuxUsageTracker(),
		extraModules:           append([]RouteRegistrar(nil), deps.RouteModules...),
		skipGlobalModules:      deps.SkipGlobalRouteModules,
	}

	if s.vnext != nil {
		if err := s.syncDefault(context.Background(), s.vnext, ""); err != nil {
			return nil, fmt.Errorf("sync vNext default tenant: %w", err)
		}
	}
	s.router = s.buildRouter()
	return s, nil
}

// AuxUsage exposes the auxiliary AI usage tracker for recording non-DB runtime usage.
func (s *Server) AuxUsage() *AuxUsageTracker {
	return s.auxUsage
}

// SetRiverReadyCheck registers a runtime River queue health callback used by /api/ready and /api/readyz.
func (s *Server) SetRiverReadyCheck(fn func(ctx context.Context) error) {
	s.riverMu.Lock()
	s.riverCheck = fn
	s.riverMu.Unlock()
}

// Handler returns the root http.Handler ready for http.Server or httptest.
func (s *Server) Handler() http.Handler {
	return s.router
}

func (s *Server) buildRouter() chi.Router {
	r := chi.NewRouter()
	r.Use(RecoveryMiddleware(s.logger))
	r.Use(SecurityHeadersMiddleware)
	r.Use(CSRFMiddleware(s.cfg.PublicOrigin, s.cfg.TrustProxy))

	r.NotFound(func(w http.ResponseWriter, _ *http.Request) {
		WriteJSON(w, http.StatusNotFound, errorEnvelope{Error: "接口不存在"})
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
		WriteJSON(w, http.StatusMethodNotAllowed, errorEnvelope{Error: "请求方法不支持"})
	})

	r.Route(apiPrefix, func(api chi.Router) {
		s.apiRouter = api
		if s.vnext != nil {
			api.Handle("/vnext/*", s.vnextHandler(s.vnext))
		}

		// 1. Liveness, Readiness & Brand
		api.Get("/health", s.wrap(s.handleHealth))
		api.Get("/livez", s.wrap(s.handleHealth))
		api.Get("/ready", s.wrap(s.handleReady))
		api.Get("/readyz", s.wrap(s.handleReady))
		api.Get("/brand", s.wrap(s.handleBrand))

		// 2. Auth & Profile (7 routes)
		api.Post("/auth/login", s.wrap(s.handleLogin))
		api.Post("/auth/register", s.wrap(s.handleRegister))
		api.Post("/auth/activate-student", s.wrap(s.handleActivateStudent))
		api.Post("/auth/logout", s.wrap(s.handleLogout))
		api.Get("/me", s.wrap(s.handleGetMe))
		api.Patch("/me/password", s.wrap(s.handlePatchPassword))
		api.Patch("/me/prefs", s.wrap(s.handlePatchPrefs))

		// 3. Admin SQL-aggregated portal (6 routes)
		api.Get("/admin/overview", s.wrap(s.handleAdminOverview))
		api.Get("/admin/users", s.wrap(s.handleAdminListUsers))
		api.Post("/admin/users", s.wrap(s.handleAdminCreateUser))
		api.Patch("/admin/users/{id}", s.wrap(s.handleAdminPatchUser))
		api.Get("/admin/classes", s.wrap(s.handleAdminListClasses))
		api.Get("/admin/engines", s.wrap(s.handleAdminListEngines))

		// 4. Modular route extensions (M1-A / M1-B / M1-C)
		s.mountRouteModules()
	})

	return r
}

func (s *Server) wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			WriteError(w, s.logger, err)
		}
	}
}
