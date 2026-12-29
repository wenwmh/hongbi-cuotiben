package httpx

import (
	"errors"
	"net/http"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
)

func init() {
	RegisterRouteModule(MountM1BRoutes)
}

// MountM1BRoutes mounts M1-B zero-copy assets and spatial figures services onto /api.
func MountM1BRoutes(s *Server) {
	if s.Pool() == nil || s.Storage() == nil {
		return
	}
	assetStorage := s.Storage()
	s.storage = db.ProtectStorage(s.Pool(), assetStorage)
	var dataDir, workDir string
	if cfg := s.Config(); cfg != nil {
		dataDir = cfg.LocalStorageDir
		workDir = cfg.WorkDir
	}
	authFn := func(r *http.Request) (assets.Actor, error) {
		a, err := s.Authenticate(r)
		if err != nil {
			var appErr *AppError
			if errors.As(err, &appErr) {
				return assets.Actor{}, &assets.StatusError{
					Status:        appErr.Status,
					Message:       appErr.Message,
					RetryAfterSec: appErr.RetryAfterSec,
				}
			}
			return assets.Actor{}, err
		}
		return assets.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
	}

	assetSvc, err := assets.NewService(assets.Deps{
		Pool:    s.Pool(),
		Store:   assetStorage,
		PyTools: s.PyTools(),
		Auth:    authFn,
		DataDir: dataDir,
		WorkDir: workDir,
		Logger:  s.Logger(),
	})
	if err != nil {
		if s.Logger() != nil {
			s.Logger().Error("failed to init M1-B assets service", "err", err)
		}
		return
	}
	assetSvc.MountRoutes(s.APIRouter())

	figSvc, err := figures.NewService(figures.Deps{
		Pool:    s.Pool(),
		Store:   s.Storage(),
		PyTools: s.PyTools(),
		Auth:    authFn,
		DataDir: dataDir,
		WorkDir: workDir,
		Logger:  s.Logger(),
	})
	if err != nil {
		if s.Logger() != nil {
			s.Logger().Error("failed to init M1-B figures service", "err", err)
		}
		return
	}
	figSvc.MountRoutes(s.APIRouter())
}
