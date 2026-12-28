package httpx

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
)

func init() {
	RegisterRouteModule(MountM1CRoutes)
}

// MountM1CRoutes mounts the Milestone 1 Track C unified streaming export endpoints
// onto s.APIRouter() using zero-CGO pure-Go raster transcoding and py-tools SVG rasterization.
func MountM1CRoutes(s *Server) {
	if s.Pool() == nil {
		return
	}
	localRoot := ""
	workDir := exportWorkDir(s)
	spoolDir := ""
	if cfg := s.Config(); cfg != nil && (cfg.StorageDriver == "" || cfg.StorageDriver == "local") {
		localRoot = strings.TrimSpace(cfg.LocalStorageDir)
	}
	if workDir != "" {
		spoolDir = filepath.Join(workDir, "exports-spool")
	} else if s.Logger() != nil {
		s.Logger().Warn("exports spool falling back to os.TempDir; set HONGBI_WORK_DIR to avoid /tmp tmpfs exhaustion")
	}
	exports.MountRoutes(s.APIRouter(), exports.Deps{
		Pool:       s.Pool(),
		Store:      exports.WrapStorage(s.Storage(), localRoot),
		Transcoder: exports.NewTranscoder(s.PyTools(), workDir),
		Auth:       &exportsAuthBridge{s: s},
		Logger:     s.Logger(),
		NowFunc:    s.Now,
		SpoolDir:   spoolDir,
	})
}

func exportWorkDir(s *Server) string {
	if cfg := s.Config(); cfg != nil {
		if dir := strings.TrimSpace(cfg.WorkDir); dir != "" {
			return dir
		}
	}
	const volume = "/var/lib/hongbi-work"
	if st, err := os.Lstat(volume); err == nil && st.IsDir() {
		return volume
	}
	return ""
}

type exportsAuthBridge struct {
	s *Server
}

func (b *exportsAuthBridge) Authenticate(r *http.Request) (exports.Actor, error) {
	a, err := b.s.Authenticate(r)
	if err != nil {
		var ae *AppError
		if errors.As(err, &ae) {
			return exports.Actor{}, &exports.StatusError{
				Status:     ae.Status,
				Message:    ae.Message,
				RetryAfter: ae.RetryAfterSec,
			}
		}
		return exports.Actor{}, err
	}
	if a.DisplayName != "" {
		a.Username = a.DisplayName
	}
	return exports.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}
