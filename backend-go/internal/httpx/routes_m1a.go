package httpx

import (
	"net/http"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func init() {
	RegisterRouteModule(MountM1ARoutes)
}

// MountM1ARoutes mounts the M1-A providers, model-catalog, and prompt-templates route modules
// with strict production netguard SSRF defaults (AllowLoopbackForTest=false).
func MountM1ARoutes(s *Server) {
	MountM1ARoutesWithNetOpts(netguard.Options{})(s)
}

// MountM1ARoutesWithNetOpts returns a RouteRegistrar using custom netguard options (for tests).
func MountM1ARoutesWithNetOpts(netOpts netguard.Options) RouteRegistrar {
	return func(s *Server) {
		api := s.APIRouter()

		promptSvc := prompts.NewService(s.Pool(), s.Now)
		promptHandler := prompts.NewHandler(promptSvc, &promptsBridge{s: s})
		promptHandler.RegisterRoutes(api)

		providerSvc := providers.NewService(providers.ServiceOptions{
			Pool:    s.Pool(),
			Box:     s.SecretBox(),
			Storage: s.Storage(),
			NowFunc: s.Now,
			NetOpts: netOpts,
			RecordAuxUse: func(ownerID string, call providers.AuxCall) {
				s.AuxUsage().Record(ownerID, call.CallID, call.InputTokens, call.OutputTokens, call.CostUsd)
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
