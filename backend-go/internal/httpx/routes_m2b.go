package httpx

import (
	"context"
	"net/http"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

func init() {
	RegisterRouteModule(MountM2BRoutes)
}

// MountM2BRoutes mounts the M2-B question pool, topics, and hybrid search endpoints onto /api
// with strict production netguard SSRF defaults (AllowLoopbackForTest=false) and M2-A ReActEngine reranking.
func MountM2BRoutes(s *Server) {
	MountM2BRoutesWithOptions(netguard.Options{}, nil)(s)
}

// MountM2BRoutesWithOptions returns a RouteRegistrar allowing custom netguard / rerank hooks in tests
// while always blocking internal infrastructure ports, serverPort, and PyToolsURL origin.
// When rerank is nil, it wires M2-A's ReActEngine + helper provider resolution + AuxUsage accounting.
func MountM2BRoutesWithOptions(netOpts netguard.Options, rerank pool.RerankFunc) RouteRegistrar {
	return func(s *Server) {
		if s.Pool() == nil {
			return
		}
		mergedOpts := mergeInfraNetguardOptions(s, netOpts)

		rerankFn := rerank
		if rerankFn == nil {
			engine := agent.NewReActEngine(agent.NewModelGateway(mergedOpts))
			rerankFn = func(ctx context.Context, ownerID, query string, candidates []pool.RerankCandidate, limit int) ([]string, error) {
				items := make([]extract.RerankItem, len(candidates))
				for i, c := range candidates {
					items[i] = extract.RerankItem{ID: c.ID, Title: c.Title, Text: c.Text}
				}
				return extract.ResolveAndRerank(ctx, s.Pool(), s.SecretBox(), engine, ownerID, query, items, limit, func(meta agent.AIMeta) {
					if s.AuxUsage() != nil {
						s.AuxUsage().RecordMeta(ownerID, "helper", meta)
					}
				})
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
			Rerank:  rerankFn,
		})
		if err != nil {
			if s.Logger() != nil {
				s.Logger().Error("failed to init M2-B pool service", "err", err)
			}
			return
		}
		svc.MountRoutes(s.APIRouter())
		s.APIRouter().Post("/admin/storage/orphans", s.Wrap(s.storageOrphans))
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

func (b *poolBridge) RequireSearchActor(r *http.Request) (pool.Actor, error) {
	a, err := b.s.RequireRole(r, "admin", "teacher", "student")
	return pool.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, err
}
