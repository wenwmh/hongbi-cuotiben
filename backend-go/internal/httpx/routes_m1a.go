package httpx

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

var defaultBlockedInfraPorts = []uint16{5432, 6379, 8010, 8082, 8083}

func init() {
	RegisterRouteModule(MountM1ARoutes)
}

// MountM1ARoutes mounts the M1-A providers, model-catalog, and prompt-templates route modules
// with strict production netguard SSRF defaults (AllowLoopbackForTest=false).
func MountM1ARoutes(s *Server) {
	MountM1ARoutesWithNetOpts(netguard.Options{})(s)
}

// MountM1ARoutesWithNetOpts returns a RouteRegistrar using custom netguard options (for tests),
// while always enforcing internal infrastructure port/origin isolation.
func MountM1ARoutesWithNetOpts(netOpts netguard.Options) RouteRegistrar {
	return func(s *Server) {
		api := s.APIRouter()

		mergedOpts := netOpts
		mergedOpts.BlockedPorts = append(append([]uint16(nil), defaultBlockedInfraPorts...), netOpts.BlockedPorts...)
		mergedOpts.BlockedOrigins = append([]string(nil), netOpts.BlockedOrigins...)
		if s.Config() != nil && strings.TrimSpace(s.Config().PyToolsURL) != "" {
			if u, err := url.Parse(strings.TrimSpace(s.Config().PyToolsURL)); err == nil && u.Scheme != "" && u.Host != "" {
				mergedOpts.BlockedOrigins = append(mergedOpts.BlockedOrigins, netguard.CanonicalOrigin(u))
			}
		}

		promptSvc := prompts.NewService(s.Pool(), s.Now)
		promptHandler := prompts.NewHandler(promptSvc, &promptsBridge{s: s})
		promptHandler.RegisterRoutes(api)

		providerSvc := providers.NewService(providers.ServiceOptions{
			Pool:    s.Pool(),
			Box:     s.SecretBox(),
			Storage: s.Storage(),
			NowFunc: s.Now,
			NetOpts: mergedOpts,
			ProbeEmbedding: func(ctx context.Context, api, base, model, key string, admin bool) error {
				cfg := agent.ModelConfig{API: api, BaseURL: base, EmbeddingModel: model, APIKey: key, Admin: admin}
				_, _, err := agent.EmbedText(ctx, agent.NewModelGateway(mergedOpts), nil, &cfg, "provider", "检索连通性校验")
				if err != nil {
					reason, _ := agent.EmbeddingFailure(err)
					return errors.New(reason)
				}
				return nil
			},
			RecordAuxUse: func(ownerID string, call providers.AuxCall) {
				s.AuxUsage().RecordCalls(ownerID, AuxCall{
					Stage: "probe", CallID: call.CallID, Model: call.Model,
					InputTokens: call.InputTokens, CachedInputTokens: call.CachedInputTokens,
					OutputTokens: call.OutputTokens, CostUsd: call.CostUsd,
				})
			},
		})
		providerHandler := providers.NewHandler(providerSvc, &providersBridge{s: s})
		providerHandler.RegisterRoutes(api)
	}
}

type promptsBridge struct {
	s *Server
}

func (b *promptsBridge) RequireTeacher(r *http.Request) (prompts.Actor, error) {
	a, err := b.s.RequireTeacher(r)
	if err != nil {
		return prompts.Actor{}, err
	}
	return prompts.Actor{ID: a.ID, Role: a.Role}, nil
}

func (b *promptsBridge) DecodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	return DecodeStrictJSON(w, r, DefaultJSONBodyLimit, dst)
}

func (b *promptsBridge) DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	return DecodeOptionalStrictJSON(w, r, DefaultJSONBodyLimit, dst)
}

func (b *promptsBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	WriteJSON(w, status, v)
}

func (b *promptsBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return b.s.Wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := fn(w, r)
		if se, ok := prompts.IsStatusError(err); ok {
			return &AppError{Status: se.Status, Message: se.Message}
		}
		return err
	})
}

type providersBridge struct {
	s *Server
}

func (b *providersBridge) RequireTeacher(r *http.Request) (providers.Actor, error) {
	a, err := b.s.RequireTeacher(r)
	if err != nil {
		return providers.Actor{}, err
	}
	return providers.Actor{ID: a.ID, Role: a.Role}, nil
}

func (b *providersBridge) RequireAdmin(r *http.Request) (providers.Actor, error) {
	a, err := b.s.RequireAdmin(r)
	if err != nil {
		return providers.Actor{}, err
	}
	return providers.Actor{ID: a.ID, Role: a.Role}, nil
}

func (b *providersBridge) TakeAILimit(userID string) error {
	return b.s.TakeAILimit(userID)
}

func (b *providersBridge) DecodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	return DecodeStrictJSON(w, r, DefaultJSONBodyLimit, dst)
}

func (b *providersBridge) DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	return DecodeOptionalStrictJSON(w, r, DefaultJSONBodyLimit, dst)
}

func (b *providersBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	WriteJSON(w, status, v)
}

func (b *providersBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return b.s.Wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := fn(w, r)
		if se, ok := providers.IsStatusError(err); ok {
			return &AppError{Status: se.Status, Message: se.Message}
		}
		return err
	})
}
