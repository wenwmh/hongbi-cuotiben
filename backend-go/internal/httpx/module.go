package httpx

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// RouteRegistrar mounts a feature module's routes onto the HTTP Server.
type RouteRegistrar func(s *Server)

var (
	routeModulesMu sync.RWMutex
	routeModules   []RouteRegistrar
)

// RegisterRouteModule registers a route module that NewServer mounts automatically in order.
func RegisterRouteModule(fn RouteRegistrar) {
	if fn == nil {
		return
	}
	routeModulesMu.Lock()
	routeModules = append(routeModules, fn)
	routeModulesMu.Unlock()
}

func registeredRouteModules() []RouteRegistrar {
	routeModulesMu.RLock()
	out := append([]RouteRegistrar(nil), routeModules...)
	routeModulesMu.RUnlock()
	return out
}

func (s *Server) mountRouteModules() {
	if !s.skipGlobalModules {
		for _, fn := range registeredRouteModules() {
			fn(s)
		}
	}
	for _, fn := range s.extraModules {
		if fn != nil {
			fn(s)
		}
	}
}

// Config exposes the server's runtime configuration.
func (s *Server) Config() *config.Config { return s.cfg }

// Pool exposes the PostgreSQL connection pool.
func (s *Server) Pool() *pgxpool.Pool { return s.pool }

// Storage exposes the configured object storage backend (may be nil in minimal test harnesses).
func (s *Server) Storage() storage.Store { return s.storage }

// PyTools exposes the py-tools sidecar client (may be nil when not wired).
func (s *Server) PyTools() *pytools.Client { return s.pyTools }

// SecretBox exposes the AES-256-GCM SecretBox used for provider API key encryption.
func (s *Server) SecretBox() *crypto.SecretBox { return s.box }

// Logger exposes the structured logger.
func (s *Server) Logger() *slog.Logger { return s.logger }

// Router exposes the root chi.Router.
func (s *Server) Router() chi.Router { return s.router }

// APIRouter exposes the /api chi.Router mounted with global security & CSRF middleware.
func (s *Server) APIRouter() chi.Router { return s.apiRouter }

// Now returns the server clock timestamp (UTC, truncated to milliseconds).
func (s *Server) Now() time.Time { return s.nowFn().UTC().Truncate(time.Millisecond) }

// Wrap adapts an error-returning HTTP handler onto standard http.HandlerFunc with WriteError.
func (s *Server) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return s.wrap(fn)
}

// RequireRole authenticates the caller and verifies their role matches one of roles.
func (s *Server) RequireRole(r *http.Request, roles ...string) (Actor, error) {
	actor, err := s.Authenticate(r)
	if err != nil {
		return Actor{}, err
	}
	for _, role := range roles {
		if actor.Role == role {
			return actor, nil
		}
	}
	return Actor{}, ErrForbidden("没有权限")
}

// RequireTeacher allows admin and teacher roles while rejecting students with 403.
func (s *Server) RequireTeacher(r *http.Request) (Actor, error) {
	return s.RequireRole(r, "admin", "teacher")
}

// RequireStudent allows only the student role.
func (s *Server) RequireStudent(r *http.Request) (Actor, error) {
	return s.RequireRole(r, "student")
}

// RequireOwnerOrAdmin checks actor.ID == ownerID || actor.Role == "admin".
func RequireOwnerOrAdmin(actor Actor, ownerID string) error {
	if actor.ID != ownerID && actor.Role != "admin" {
		return ErrForbidden("没有权限")
	}
	return nil
}

// CheckAILimit rejects callers already over the per-user AI request quota without consuming a slot.
func (s *Server) CheckAILimit(userID string) error {
	if blocked, retryAfter := s.aiLimiter.IsBlocked(userID); blocked {
		return ErrTooManyRequests("AI 请求过于频繁", retryAfter)
	}
	return nil
}

// TakeAILimit consumes one AI request quota slot for userID (12/min matching apps/api/src/index.ts).
func (s *Server) TakeAILimit(userID string) error {
	if ok, retryAfter := s.aiLimiter.Take(userID); !ok {
		return ErrTooManyRequests("AI 请求过于频繁", retryAfter)
	}
	return nil
}

// CheckUploadLimit checks the per-user upload quota without consuming a slot.
func (s *Server) CheckUploadLimit(userID string) error {
	if blocked, retryAfter := s.uploadLimiter.IsBlocked(userID); blocked {
		return ErrTooManyRequests("上传过于频繁，请稍后重试", retryAfter)
	}
	return nil
}

// TakeUploadLimit consumes one upload quota slot for userID (120/min matching apps/api/src/index.ts).
func (s *Server) TakeUploadLimit(userID string) error {
	if ok, retryAfter := s.uploadLimiter.Take(userID); !ok {
		return ErrTooManyRequests("上传过于频繁，请稍后重试", retryAfter)
	}
	return nil
}

// ErrBadGateway creates a 502 Bad Gateway AppError.
func ErrBadGateway(msg string) *AppError {
	return &AppError{Status: http.StatusBadGateway, Message: msg}
}

// DecodeOptionalStrictJSON accepts an omitted body when Content-Type is empty and body is 0 bytes,
// matching apps/api/src/context.ts parseOptionalBody(), and otherwise enforces DecodeStrictJSON.
func DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	if maxBytes <= 0 {
		maxBytes = DefaultJSONBodyLimit
	}
	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	if ct == "" {
		if r.Body == nil {
			return nil
		}
		limited := http.MaxBytesReader(w, r.Body, maxBytes)
		raw, err := io.ReadAll(limited)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				return maxErr
			}
			return ErrBadRequest("数据校验失败")
		}
		if len(bytes.TrimSpace(raw)) == 0 {
			return nil
		}
		return ErrUnsupportedMediaType("不支持的请求体类型")
	}
	return DecodeStrictJSON(w, r, maxBytes, dst)
}

// OptionalFloat64 rejects explicit null and non-finite floats while distinguishing omitted fields.
type OptionalFloat64 struct {
	Set   bool
	Value float64
}

func (o *OptionalFloat64) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if bytes.Equal(trimmed, []byte("null")) {
		return errors.New("null not allowed")
	}
	var v float64
	if err := json.Unmarshal(trimmed, &v); err != nil {
		return err
	}
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return errors.New("non-finite float")
	}
	o.Set = true
	o.Value = v
	return nil
}
