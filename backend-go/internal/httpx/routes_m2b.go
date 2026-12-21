package httpx

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

func init() {
	RegisterRouteModule(MountM2BRoutes)
}

// MountM2BRoutes mounts the M2-B question pool, topics, and hybrid search endpoints onto /api
// with strict production netguard SSRF defaults (AllowLoopbackForTest=false).
func MountM2BRoutes(s *Server) {
	MountM2BRoutesWithOptions(netguard.Options{}, nil)(s)
}

// MountM2BRoutesWithOptions returns a RouteRegistrar allowing custom netguard / rerank hooks in tests
// while always blocking internal infrastructure ports and PyToolsURL origin.
func MountM2BRoutesWithOptions(netOpts netguard.Options, rerank pool.RerankFunc) RouteRegistrar {
	return func(s *Server) {
		if s.Pool() == nil {
			return
		}
		mergedOpts := netOpts
		mergedOpts.BlockedPorts = append(append([]uint16(nil), defaultBlockedInfraPorts...), netOpts.BlockedPorts...)
		mergedOpts.BlockedOrigins = append([]string(nil), netOpts.BlockedOrigins...)
		if s.Config() != nil && strings.TrimSpace(s.Config().PyToolsURL) != "" {
			if u, err := url.Parse(strings.TrimSpace(s.Config().PyToolsURL)); err == nil && u.Scheme != "" && u.Host != "" {
				mergedOpts.BlockedOrigins = append(mergedOpts.BlockedOrigins, netguard.CanonicalOrigin(u))
			}
		}

		svc, err := pool.NewService(pool.Deps{
			Pool:    s.Pool(),
			Store:   s.Storage(),
			Box:     s.SecretBox(),
			PyTools: s.PyTools(),
			NetOpts: mergedOpts,
			NowFunc: s.Now,
			Logger:  s.Logger(),
			Bridge:  &poolBridge{s: s},
			Rerank:  rerank,
		})
		if err != nil {
			if s.Logger() != nil {
				s.Logger().Error("failed to init M2-B pool service", "err", err)
			}
			return
		}
		svc.MountRoutes(s.APIRouter())
	}
}

type poolBridge struct {
	s *Server
}

func (b *poolBridge) RequireTeacher(r *http.Request) (pool.Actor, error) {
	a, err := b.s.RequireTeacher(r)
	if err != nil {
		return pool.Actor{}, err
	}
	return pool.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}

func (b *poolBridge) TakeAILimit(userID string) error {
	return b.s.TakeAILimit(userID)
}

func (b *poolBridge) TakeUploadLimit(userID string) error {
	return b.s.TakeUploadLimit(userID)
}

func (b *poolBridge) DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeStrictJSON(w, r, maxBytes, dst)
}

func (b *poolBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	WriteJSON(w, status, v)
}

func (b *poolBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return b.s.Wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := fn(w, r)
		if se, ok := pool.IsStatusError(err); ok {
			return &AppError{
				Status:        se.Status,
				Message:       se.Message,
				RetryAfterSec: se.RetryAfterSec,
			}
		}
		return err
	})
}
