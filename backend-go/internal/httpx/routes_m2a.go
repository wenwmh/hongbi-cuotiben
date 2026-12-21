package httpx

import (
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"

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
	if s.Pool() == nil || s.Storage() == nil {
		return
	}
	var workDir string
	netOpts := netguard.Options{
		BlockedPorts: []uint16{5432, 6379, 8010, 8082, 8083},
	}
	if cfg := s.Config(); cfg != nil {
		workDir = cfg.WorkDir
		if u, err := url.Parse(strings.TrimSpace(cfg.PyToolsURL)); err == nil && u.Host != "" {
			netOpts.BlockedOrigins = append(netOpts.BlockedOrigins, netguard.CanonicalOrigin(u))
			if p, perr := strconv.Atoi(u.Port()); perr == nil && p > 0 && p <= 65535 {
				netOpts.BlockedPorts = append(netOpts.BlockedPorts, uint16(p))
			}
		}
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

	gw := agent.NewModelGateway(netOpts)
	engine := agent.NewReActEngine(gw)

	svc, err := extract.NewService(extract.Deps{
		Pool:    s.Pool(),
		Box:     s.SecretBox(),
		Store:   s.Storage(),
		PyTools: s.PyTools(),
		Engine:  engine,
		Auth:    authFn,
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
