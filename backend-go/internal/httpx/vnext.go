package httpx

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"strings"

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
		a := service.Actor{User: user.ID}
		lookup := func() error {
			return v.pool.QueryRow(r.Context(), `SELECT tenant_id FROM users WHERE tenant_id='default' AND user_id=$1 AND role=$2
 AND disabled_at IS NULL AND NOT EXISTS(SELECT FROM tenants WHERE tenant_id<>'default')`, user.ID, user.Role).Scan(&a.Tenant)
		}
		err = lookup()
		refreshRoster := user.Role == "student" || r.URL.Path == "/api/vnext/assessments" ||
			strings.HasPrefix(r.URL.Path, "/api/vnext/mistakes/") || strings.HasSuffix(r.URL.Path, "/workspace") ||
			strings.HasSuffix(r.URL.Path, "/participants")
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && refreshRoster) {
			if err = s.syncDefault(r.Context(), v, user.ID); err == nil {
				err = lookup()
			}
		}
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

// Legacy sessions carry no tenant claim. Serialize imports with tenant creation
// and read users, classes and enrollments from one legacy statement snapshot.
func (s *Server) syncDefault(ctx context.Context, v *VNext, actor string) error {
	return pgx.BeginFunc(ctx, v.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "LOCK TABLE tenants IN SHARE ROW EXCLUSIVE MODE"); err != nil {
			return err
		}
		var other bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM tenants WHERE tenant_id<>'default')").Scan(&other); err != nil || other {
			return err
		}
		var users, classes, members []byte
		if err := s.pool.QueryRow(ctx, legacySnapshot, actor).Scan(&users, &classes, &members); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, defaultCalendar); err != nil {
			return err
		}
		for _, step := range []struct {
			sql  string
			args []any
		}{
			{syncUsers, []any{users}}, {syncScopes, []any{classes}}, {syncClasses, []any{classes, actor}},
			{linkClasses, []any{classes}}, {expireMembers, []any{members, actor}}, {syncMembers, []any{members}},
		} {
			if _, err := tx.Exec(ctx, step.sql, step.args...); err != nil {
				return err
			}
		}
		return nil
	})
}

const legacySnapshot = `WITH groups AS (
 SELECT id,owner_id,name FROM classes WHERE $1='' OR owner_id=$1 OR id IN
 (SELECT class_id FROM memberships WHERE student_id=$1)
), roster AS (
 SELECT class_id,student_id,joined_at FROM memberships WHERE class_id IN (SELECT id FROM groups)
 AND ($1='' OR student_id=$1 OR class_id IN (SELECT id FROM groups WHERE owner_id=$1))
), people AS (
 SELECT id,role,coalesce(nullif(prefs->>'display_name',''),nullif(prefs->>'displayName',''),username) AS name,disabled
 FROM users WHERE $1='' OR id=$1 OR id IN (SELECT owner_id FROM groups UNION SELECT student_id FROM roster)
)
SELECT (SELECT coalesce(jsonb_agg(p),'[]') FROM people p),
 (SELECT coalesce(jsonb_agg(g),'[]') FROM groups g),
 (SELECT coalesce(jsonb_agg(r),'[]') FROM roster r)`

const defaultCalendar = `INSERT INTO tenants(tenant_id,name) VALUES('default','唯智学鉴工坊') ON CONFLICT DO NOTHING;
 UPDATE academic_terms SET is_current=false WHERE tenant_id='default' AND calendar_id='default'
 AND granularity='quarter' AND is_current AND starts_on<>date_trunc('quarter',now() AT TIME ZONE 'Asia/Shanghai')::date;
 INSERT INTO academic_terms(tenant_id,term_id,calendar_id,granularity,code,starts_on,ends_on,is_current)
 SELECT 'default',code,'default','quarter',code,d,d+interval '3 months',current_term FROM (
 SELECT d,to_char(d,'YYYY-"Q"Q') code,n=0 current_term FROM generate_series(0,1) n
 CROSS JOIN LATERAL (SELECT date_trunc('quarter',now() AT TIME ZONE 'Asia/Shanghai')+n*interval '3 months' d) dates
 ) quarters ON CONFLICT (tenant_id,term_id) DO UPDATE SET is_current=excluded.is_current
 WHERE academic_terms.is_current<>excluded.is_current;`

const syncUsers = `INSERT INTO users AS u(tenant_id,user_id,role,display_name,disabled_at)
 SELECT 'default',id,role,name,CASE WHEN disabled THEN now() END
 FROM jsonb_to_recordset($1) p(id text,role text,name text,disabled boolean)
 ON CONFLICT (tenant_id,user_id) DO UPDATE SET role=excluded.role,display_name=excluded.display_name,
 disabled_at=excluded.disabled_at WHERE (u.role,u.display_name,u.disabled_at IS NULL)
 IS DISTINCT FROM (excluded.role,excluded.display_name,excluded.disabled_at IS NULL)`

const classRows = `jsonb_to_recordset($1) g(id text,owner_id text,name text)`
const syncScopes = `INSERT INTO authorization_scopes SELECT 'default',id,'class',owner_id FROM ` + classRows + `
 ON CONFLICT DO NOTHING`
const syncClasses = `WITH active AS (
 SELECT g.* FROM ` + classRows + ` JOIN authorization_scopes s ON s.tenant_id='default' AND s.scope_id=g.id
 AND s.owner_id=g.owner_id AND s.kind='class'
), retired AS (
 UPDATE classes SET archived_at=now() WHERE tenant_id='default' AND archived_at IS NULL
 AND class_id IN (SELECT scope_id FROM authorization_scopes WHERE tenant_id='default' AND ($2='' OR owner_id=$2))
 AND class_id IN (SELECT class_id FROM legacy_class_links WHERE tenant_id='default')
 AND class_id NOT IN (SELECT id FROM active)
)
INSERT INTO classes AS c(tenant_id,class_id,name) SELECT 'default',id,name FROM active
 ON CONFLICT (tenant_id,class_id) DO UPDATE SET name=excluded.name,archived_at=NULL
 WHERE c.name<>excluded.name OR c.archived_at IS NOT NULL`

const linkClasses = `INSERT INTO legacy_class_links
 SELECT 'default',g.id FROM ` + classRows + ` JOIN authorization_scopes s ON s.tenant_id='default'
 AND s.scope_id=g.id AND s.kind='class' AND s.owner_id=g.owner_id ON CONFLICT DO NOTHING`

const memberRows = `jsonb_to_recordset($1) r(class_id text,student_id text,joined_at timestamptz)`
const expireMembers = `UPDATE memberships m SET valid_until=greatest(valid_from+interval '1 microsecond',
 coalesce((SELECT joined_at FROM ` + memberRows + ` WHERE r.class_id=m.class_id AND r.student_id=m.user_id),clock_timestamp()))
 WHERE tenant_id='default' AND role='student' AND valid_until IS NULL
 AND class_id IN (SELECT class_id FROM legacy_class_links WHERE tenant_id='default')
 AND ($2='' OR user_id=$2 OR class_id IN (SELECT scope_id FROM authorization_scopes WHERE tenant_id='default' AND owner_id=$2))
 AND NOT EXISTS(SELECT FROM ` + memberRows + ` WHERE r.class_id=m.class_id AND r.student_id=m.user_id AND r.joined_at=m.valid_from)`
const syncMembers = `INSERT INTO memberships(tenant_id,class_id,user_id,role,valid_from)
 SELECT 'default',r.class_id,r.student_id,'student',r.joined_at FROM ` + memberRows + `
 JOIN classes c ON c.tenant_id='default' AND c.class_id=r.class_id AND c.archived_at IS NULL
 JOIN legacy_class_links l ON l.tenant_id=c.tenant_id AND l.class_id=c.class_id
 ON CONFLICT DO NOTHING`
