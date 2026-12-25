package httpx

import (
	"errors"
	"net/http"
	"slices"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

func init() {
	RegisterRouteModule(MountM2ARoutes)
}

// MountM2ARoutes mounts ONLY the 5 M2-A synchronous AI endpoints onto /api:
//   - POST /api/tools/parse-docx
//   - POST /api/papers/import-docx
//   - POST /api/tools/recognize-question
//   - POST /api/questions/{id}/redraw-figure
//   - POST /api/papers/{id}/questions/{qid}/redraw-figure
func MountM2ARoutes(s *Server) {
	MountM2ARoutesWithNetOpts(netguard.Options{})(s)
}

// MountM2ARoutesWithNetOpts returns a RouteRegistrar allowing custom netguard options in tests
// while always blocking internal infrastructure ports, serverPort, and PyToolsURL origin.
func MountM2ARoutesWithNetOpts(netOpts netguard.Options) RouteRegistrar {
	return func(s *Server) {
		if s.Pool() == nil || s.Storage() == nil {
			return
		}
		var workDir string
		if cfg := s.Config(); cfg != nil {
			workDir = cfg.WorkDir
		}
		mergedOpts := mergeInfraNetguardOptions(s, netOpts)

		riverClient, rerr := river.NewClient(riverpgxv5.New(s.Pool()), &river.Config{})
		if rerr != nil && s.Logger() != nil {
			s.Logger().Error("failed to init insert-only river client for M2-A", "err", rerr)
		}

		adaptErr := func(err error) error {
			if err == nil {
				return nil
			}
			var appErr *AppError
			if errors.As(err, &appErr) {
				return &assets.StatusError{
					Status:        appErr.Status,
					Message:       appErr.Message,
					RetryAfterSec: appErr.RetryAfterSec,
				}
			}
			return err
		}

		authFn := func(r *http.Request) (assets.Actor, error) {
			a, err := s.Authenticate(r)
			if err != nil {
				return assets.Actor{}, adaptErr(err)
			}
			return assets.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
		}

		gw := agent.NewModelGateway(mergedOpts)
		engine := agent.NewReActEngine(gw)

		svc, err := extract.NewService(extract.Deps{
			Pool:        s.Pool(),
			Box:         s.SecretBox(),
			Store:       s.Storage(),
			PyTools:     s.PyTools(),
			Engine:      engine,
			RiverClient: riverClient,
			Auth:        authFn,
			TakeAILimit: func(userID string) error {
				return adaptErr(s.TakeAILimit(userID))
			},
			TakeUploadLim: func(userID string) error {
				return adaptErr(s.TakeUploadLimit(userID))
			},
			RecordAuxUsage: func(ownerID string, meta agent.AIMeta) {
				if s.AuxUsage() != nil {
					s.AuxUsage().Record(ownerID, meta.CallID, meta.InputTokens, meta.OutputTokens, meta.CostUsd)
				}
			},
			WorkDir: workDir,
			Logger:  s.Logger(),
		})
		if err != nil {
			if s.Logger() != nil {
				s.Logger().Error("failed to init M2-A extract service", "err", err)
			}
			return
		}
		svc.MountRoutes(s.APIRouter())
	}
}

func mergeInfraNetguardOptions(s *Server, custom netguard.Options) netguard.Options {
	var pyToolsURL string
	var serverPort int
	if cfg := s.Config(); cfg != nil {
		pyToolsURL = cfg.PyToolsURL
		serverPort = cfg.Port
	}
	infra := agent.DefaultInfraNetguardOptions(pyToolsURL, serverPort)
	merged := custom
	ports := append([]uint16(nil), infra.BlockedPorts...)
	for _, p := range custom.BlockedPorts {
		if !slices.Contains(ports, p) {
			ports = append(ports, p)
		}
	}
	origins := append([]string(nil), infra.BlockedOrigins...)
	for _, o := range custom.BlockedOrigins {
		if !slices.Contains(origins, o) {
			origins = append(origins, o)
		}
	}
	merged.BlockedPorts = ports
	merged.BlockedOrigins = origins
	return merged
}
