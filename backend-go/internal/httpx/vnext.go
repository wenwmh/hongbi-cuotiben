package httpx

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/aiengine"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/httpapi"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/migrate"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

type VNext struct {
	pool   *pgxpool.Pool
	engine *aiengine.Engine
}

func (v *VNext) Close() { v.pool.Close() }

func OpenVNext(ctx context.Context, cfg *config.Config, tools *pytools.Client) (*VNext, error) {
	if cfg.VNextDatabaseURL == "" {
		return nil, errors.New("missing vNext database")
	}
	conf, err := pgxpool.ParseConfig(cfg.VNextDatabaseURL)
	if err != nil {
		return nil, errors.New("invalid vNext database configuration")
	}
	conf.ConnConfig.RuntimeParams["search_path"] = "public"
	pool, err := pgxpool.NewWithConfig(ctx, conf)
	if err != nil {
		return nil, err
	}
	if err = migrate.RunMigrations(ctx, pool); err != nil {
		pool.Close()
		return nil, err
	}
	key := sha256.Sum256([]byte("hongbi/vnext/review/v1:" + cfg.KeyEncryptionKey))
	engine, err := aiengine.Open(ctx, pool, aiengine.Config{Tools: tools, ReviewKey: key[:]})
	if err != nil {
		pool.Close()
		return nil, err
	}
	return &VNext{pool, engine}, nil
}

type sessionActorKey struct{}

func (s *Server) vnextHandler(v *VNext) http.Handler {
	engine := v.engine.WithModelResolver(s.visionModel)
	handler := httpapi.NewWithEngine(service.New(v.pool), func(r *http.Request) (service.Actor, bool) {
		a, ok := r.Context().Value(sessionActorKey{}).(service.Actor)
		return a, ok
	}, engine)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		user, err := s.Authenticate(r)
		if err != nil {
			http.Error(w, "unauthorized", 401)
			return
		}
		// The legacy cookie has no tenant claim. Only an unambiguous, provisioned
		// identity of the same role can cross the database boundary.
		a := service.Actor{User: user.ID}
		err = v.pool.QueryRow(r.Context(), `SELECT min(tenant_id) FROM users WHERE user_id=$1
 HAVING count(*)=1 AND bool_and(role=$2 AND disabled_at IS NULL)`, user.ID, user.Role).Scan(&a.Tenant)
		if errors.Is(err, pgx.ErrNoRows) {
			http.Error(w, "forbidden", 403)
			return
		}
		if err != nil {
			http.Error(w, "unavailable", 503)
			return
		}
		handler.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), sessionActorKey{}, a)))
	})
}

// Require a successful vision probe for this exact endpoint, model and key.
func (s *Server) visionModel(ctx context.Context, owner, purpose string) aiengine.Model {
	cfg, err := extract.ResolveModelConfig(ctx, sqlcgen.New(s.pool), s.box, owner, "", purpose, true)
	if err != nil {
		return nil
	}
	fingerprint := providers.ComputeConfigFingerprint(cfg.API, cfg.BaseURL, cfg.Model, fmt.Sprintf("%x", sha256.Sum256([]byte(cfg.APIKey))))
	var verified bool
	err = s.pool.QueryRow(ctx, `SELECT vision_verified AND vision_tested_at IS NOT NULL AND tested_config_fingerprint=$2
 FROM providers WHERE id=$1`, cfg.ProviderID, fingerprint).Scan(&verified)
	if err != nil || !verified {
		return nil
	}
	return aiengine.StreamingModel{Config: *cfg, VisionVerified: true, Network: agent.DefaultInfraNetguardOptions(s.cfg.PyToolsURL, s.cfg.Port)}
}
