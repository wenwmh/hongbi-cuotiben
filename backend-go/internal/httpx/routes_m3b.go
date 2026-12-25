package httpx

import (
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

var (
	m3bHubsMu   sync.Mutex
	m3bHubs     = make(map[*Server]*grading.BatchEventHub)
	m3bServices = make(map[*Server]*grading.Service)
)

// GradingService returns the mounted M3-B grading.Service for s (if mounted).
func GradingService(s *Server) *grading.Service {
	m3bHubsMu.Lock()
	svc := m3bServices[s]
	m3bHubsMu.Unlock()
	return svc
}

// CloseM3BHubs closes and unregisters any M3-B BatchEventHub attached to s.
func CloseM3BHubs(s *Server) {
	m3bHubsMu.Lock()
	hub := m3bHubs[s]
	delete(m3bHubs, s)
	delete(m3bServices, s)
	m3bHubsMu.Unlock()
	if hub != nil {
		hub.Close()
	}
}

func init() {
	RegisterRouteModule(MountM3BRoutes)
}

// MountM3BRoutes mounts Milestone 3 Track B routes onto /api:
//   - Teacher grading workbench (all 34 routes + HEAD media endpoints)
//   - Real-time PG LISTEN/NOTIFY BatchEventHub SSE (/api/batches/:id/events)
//   - Annotated PDF & batch CSV/JSON/ZIP/PDF export
func MountM3BRoutes(s *Server) {
	if s.Pool() == nil {
		return
	}
	api := s.APIRouter()

	cfg := s.Config()
	pyURL, pyUDS, workDir := "", "", ""
	if cfg != nil {
		pyURL = cfg.PyToolsURL
		pyUDS = cfg.PyToolsUDS
		workDir = cfg.WorkDir
	}

	svc, err := grading.NewService(grading.Deps{
		Pool:       s.Pool(),
		Store:      s.Storage(),
		PyTools:    s.PyTools(),
		PyToolsURL: pyURL,
		PyToolsUDS: pyUDS,
		WorkDir:    workDir,
		Bridge:     &gradingBridge{s: s},
		Logger:     s.Logger(),
		NowFunc:    s.Now,
	})
	if err != nil {
		if s.Logger() != nil {
			s.Logger().Error("failed to init M3-B grading service", "err", err)
		}
		return
	}
	svc.RegisterRoutes(api)
	m3bHubsMu.Lock()
	m3bHubs[s] = svc.Hub()
	m3bServices[s] = svc
	m3bHubsMu.Unlock()
	wireM3UndoInvalidator(s)

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		defer signal.Stop(sigCh)
		select {
		case <-sigCh:
			CloseM3BHubs(s)
		case <-svc.Hub().Closing():
			m3bHubsMu.Lock()
			if m3bHubs[s] == svc.Hub() {
				delete(m3bHubs, s)
				delete(m3bServices, s)
			}
			m3bHubsMu.Unlock()
		}
	}()
}

type gradingBridge struct {
	s *Server
}

func (b *gradingBridge) Authenticate(r *http.Request) (grading.Actor, error) {
	a, err := b.s.Authenticate(r)
	if err != nil {
		return grading.Actor{}, err
	}
	return grading.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}

func (b *gradingBridge) RequireTeacher(r *http.Request) (grading.Actor, error) {
	a, err := b.s.RequireTeacher(r)
	if err != nil {
		return grading.Actor{}, err
	}
	return grading.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}

func (b *gradingBridge) CheckAILimit(userID string) error {
	return b.s.CheckAILimit(userID)
}

func (b *gradingBridge) TakeAILimit(userID string) error {
	return b.s.TakeAILimit(userID)
}

func (b *gradingBridge) TakeUploadLimit(userID string) error {
	return b.s.TakeUploadLimit(userID)
}

func (b *gradingBridge) DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeStrictJSON(w, r, maxBytes, dst)
}

func (b *gradingBridge) DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeOptionalStrictJSON(w, r, maxBytes, dst)
}

func (b *gradingBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	WriteJSON(w, status, v)
}

func (b *gradingBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return b.s.Wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := fn(w, r)
		if se, ok := grading.IsStatusError(err); ok {
			return &AppError{Status: se.Status, Message: se.Message, RetryAfterSec: se.RetryAfterSec}
		}
		return err
	})
}
