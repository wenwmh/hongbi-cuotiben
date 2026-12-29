package httpx

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"sort"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

type AuxCall struct {
	CallID, Stage, Model                         string
	InputTokens, CachedInputTokens, OutputTokens int64
	CostUsd                                      float64
}

type AuxUsageTracker struct {
	pool   *pgxpool.Pool
	logger *slog.Logger
}

func (t *AuxUsageTracker) RecordMeta(ownerID, stage string, meta agent.AIMeta) {
	t.RecordCalls(ownerID, AuxCall{
		CallID: meta.CallID, Stage: stage, Model: meta.Model, InputTokens: meta.InputTokens,
		CachedInputTokens: meta.CachedInputTokens, OutputTokens: meta.OutputTokens, CostUsd: meta.CostUsd,
	})
}

func (t *AuxUsageTracker) Record(ownerID, callID string, inputTokens, outputTokens int64, costUsd float64) {
	t.RecordCalls(ownerID, AuxCall{CallID: callID, InputTokens: inputTokens, OutputTokens: outputTokens, CostUsd: costUsd})
}

func (t *AuxUsageTracker) RecordCalls(ownerID string, primary AuxCall, extraCalls ...AuxCall) {
	if ownerID == "" || t.pool == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, call := range append([]AuxCall{primary}, extraCalls...) {
		if call.CallID == "" {
			call.CallID = uuid.NewString()
		}
		if call.Stage == "" {
			call.Stage = "helper"
		}
		_, err := t.pool.Exec(ctx, `INSERT INTO ai_usage_events
			(call_id, owner_id, stage, model, input_tokens, cached_input_tokens, output_tokens, cost_usd)
			SELECT $1, id, CASE WHEN role='student' THEN 'student' ELSE $3 END, $4, $5, $6, $7, NULLIF($8::float8,0)
			FROM users WHERE id=$2 ON CONFLICT (call_id) DO NOTHING`,
			call.CallID, ownerID, call.Stage, call.Model, max(0, call.InputTokens),
			max(0, min(call.InputTokens, call.CachedInputTokens)), max(0, call.OutputTokens), max(0, call.CostUsd))
		if err != nil {
			t.logger.Error("record auxiliary usage", "stage", call.Stage, "err", err)
		}
	}
}

// Snapshot preserves the auxiliary-only totals used by provider probes.
func (t *AuxUsageTracker) Snapshot() map[string]AiUsageTotals {
	out := make(map[string]AiUsageTotals)
	if t.pool == nil {
		return out
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rows, err := t.pool.Query(ctx, `SELECT owner_id,
		least(sum(input_tokens::numeric+output_tokens), 9223372036854775807)::bigint, coalesce(sum(cost_usd),0)
		FROM ai_usage_events WHERE stage NOT IN ('grade','recheck') GROUP BY owner_id`)
	if err != nil {
		t.logger.Error("query auxiliary usage", "err", err)
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var totals AiUsageTotals
		if err := rows.Scan(&id, &totals.TotalTokens, &totals.EstimatedCostUsd); err != nil {
			t.logger.Error("scan auxiliary usage", "err", err)
			return out
		}
		out[id] = totals
	}
	if err := rows.Err(); err != nil {
		t.logger.Error("read auxiliary usage", "err", err)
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
		auxUsage:               &AuxUsageTracker{pool: deps.Pool, logger: logger},
		extraModules:           append([]RouteRegistrar(nil), deps.RouteModules...),
		skipGlobalModules:      deps.SkipGlobalRouteModules,
	}

	s.router = s.buildRouter(deps.VNext)
	return s, nil
}

// AuxUsage exposes the auxiliary AI usage tracker for recording non-grading calls.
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

func (s *Server) buildRouter(v *VNext) chi.Router {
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
		if v != nil {
			api.Handle("/vnext/*", s.vnextHandler(v))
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

func (u *AiUsageTotals) add(other AiUsageTotals) {
	u.TotalTokens += min(math.MaxInt64-u.TotalTokens, other.TotalTokens)
	u.CachedInputTokens += min(math.MaxInt64-u.CachedInputTokens, other.CachedInputTokens)
	u.UncachedTokens += min(math.MaxInt64-u.UncachedTokens, other.UncachedTokens)
	u.EstimatedCostUsd += other.EstimatedCostUsd
	u.HasUnpriced = u.HasUnpriced || other.HasUnpriced
}

type usageSummary struct {
	byUser  map[string]AiUsageTotals
	byStage map[string]StageUsage
	total   AiUsageTotals
}

func readUsage(ctx context.Context, tx pgx.Tx) (usageSummary, error) {
	out := usageSummary{
		byUser:  make(map[string]AiUsageTotals),
		byStage: map[string]StageUsage{"grade": {}, "recheck": {}, "extract": {}, "student": {}},
	}
	rows, err := tx.Query(ctx, `SELECT owner_id, stage, model,
		least(sum(input_tokens::numeric+output_tokens), 9223372036854775807)::bigint,
		least(sum(cached_input_tokens), 9223372036854775807)::bigint,
		least(sum(input_tokens::numeric-cached_input_tokens+output_tokens), 9223372036854775807)::bigint,
		coalesce(sum(cost_usd::numeric),0), bool_or(coalesce(cost_usd,0)=0 AND (input_tokens>0 OR output_tokens>0))
		FROM admin_ai_usage GROUP BY owner_id, stage, model ORDER BY owner_id, stage, model`)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	unpriced := make(map[string]map[string]bool)
	var owners []string
	for rows.Next() {
		var owner, stage, model string
		var usage AiUsageTotals
		if err := rows.Scan(&owner, &stage, &model, &usage.TotalTokens, &usage.CachedInputTokens,
			&usage.UncachedTokens, &usage.EstimatedCostUsd, &usage.HasUnpriced); err != nil {
			return out, err
		}
		if _, ok := out.byUser[owner]; !ok {
			owners = append(owners, owner)
		}
		user := out.byUser[owner]
		user.add(usage)
		out.byUser[owner] = user
		group := out.byStage[stage]
		group.add(usage)
		if usage.HasUnpriced && model != "" && !unpriced[stage][model] {
			if unpriced[stage] == nil {
				unpriced[stage] = make(map[string]bool)
			}
			unpriced[stage][model] = true
			group.UnpricedModels = append(group.UnpricedModels, model)
		}
		out.byStage[stage] = group
	}
	// Match the exact accumulation order of the user list.
	for _, owner := range owners {
		out.total.add(out.byUser[owner])
	}
	for _, group := range out.byStage {
		sort.Strings(group.UnpricedModels)
	}
	return out, rows.Err()
}

func readQuotas(ctx context.Context, tx pgx.Tx, now time.Time) (map[string]StudentQuotaUsage, error) {
	rows, err := tx.Query(ctx, `SELECT substr(scope_key,6),
		sum(CASE WHEN window_date=$1 THEN request_count ELSE 0 END),
		sum(CASE WHEN window_date=$1 THEN total_tokens ELSE 0 END),
		sum(CASE WHEN window_date=$1 THEN estimated_cost_usd ELSE 0 END),
		sum(request_count), least(sum(total_tokens), 9223372036854775807)::bigint, sum(estimated_cost_usd)
		FROM ai_usage_quotas WHERE scope_key LIKE 'user:%' GROUP BY scope_key`, now.UTC().Format("2006-01-02"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]StudentQuotaUsage)
	for rows.Next() {
		var owner string
		var quota StudentQuotaUsage
		if err := rows.Scan(&owner, &quota.TodayRequests, &quota.TodayTokens, &quota.TodayCostUSD,
			&quota.TotalRequests, &quota.TotalTokens, &quota.TotalCostUSD); err != nil {
			return nil, err
		}
		out[owner] = quota
	}
	return out, rows.Err()
}
