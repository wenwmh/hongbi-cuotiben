package httpx

import (
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

var (
	m2cHubsMu sync.Mutex
	m2cHubs   = make(map[*Server]*papers.PaperEventHub)
)

// CloseM2CHubs closes and unregisters any M2-C PaperEventHub attached to s.
func CloseM2CHubs(s *Server) {
	m2cHubsMu.Lock()
	hub := m2cHubs[s]
	delete(m2cHubs, s)
	m2cHubsMu.Unlock()
	if hub != nil {
		hub.Close()
	}
}

func init() {
	RegisterRouteModule(MountM2CRoutes)
}

// MountM2CRoutes mounts Milestone 2 Track C routes onto /api:
//   - Papers workbench (summary, create+River tx, assemble, edit/fork_variant, split/merge/sort,
//     15-SQL deletion guard, draft promote, and PG LISTEN/NOTIFY multiplexed SSE)
//   - Teacher non-AI mistakes hub (overview SQL pushdown, browse/keyword search, CRUD, bulk, corrections)
func MountM2CRoutes(s *Server) {
	if s.Pool() == nil {
		return
	}
	api := s.APIRouter()

	paperSvc, err := papers.NewService(papers.Deps{
		Box:     s.SecretBox(),
		Pool:    s.Pool(),
		Store:   s.Storage(),
		Bridge:  &papersBridge{s: s},
		Logger:  s.Logger(),
		NowFunc: s.Now,
	})
	if err != nil {
		if s.Logger() != nil {
			s.Logger().Error("failed to init M2-C papers service", "err", err)
		}
		return
	}
	paperSvc.RegisterRoutes(api)
	m2cHubsMu.Lock()
	m2cHubs[s] = paperSvc.Hub()
	m2cHubsMu.Unlock()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		defer signal.Stop(sigCh)
		select {
		case <-sigCh:
			CloseM2CHubs(s)
		case <-paperSvc.Hub().Closing():
			m2cHubsMu.Lock()
			if m2cHubs[s] == paperSvc.Hub() {
				delete(m2cHubs, s)
			}
			m2cHubsMu.Unlock()
		}
	}()

	mistakeSvc, err := mistakes.NewService(mistakes.Deps{
		Box:     s.SecretBox(),
		Pool:    s.Pool(),
		Store:   s.Storage(),
		Bridge:  &mistakesBridge{s: s},
		Logger:  s.Logger(),
		NowFunc: s.Now,
	})
	if err != nil {
		if s.Logger() != nil {
			s.Logger().Error("failed to init M2-C mistakes service", "err", err)
		}
		return
	}
	mistakeSvc.RegisterRoutes(api)
}

type papersBridge struct {
	s *Server
}

func (b *papersBridge) RequireTeacher(r *http.Request) (papers.Actor, error) {
	a, err := b.s.RequireTeacher(r)
	if err != nil {
		return papers.Actor{}, err
	}
	return papers.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}

func (b *papersBridge) CheckAILimit(userID string) error {
	return b.s.CheckAILimit(userID)
}

func (b *papersBridge) TakeAILimit(userID string) error {
	return b.s.TakeAILimit(userID)
}

func (b *papersBridge) TakeUploadLimit(userID string) error {
	return b.s.TakeUploadLimit(userID)
}

func (b *papersBridge) DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeStrictJSON(w, r, maxBytes, dst)
}

func (b *papersBridge) DecodeOptionalStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeOptionalStrictJSON(w, r, maxBytes, dst)
}

func (b *papersBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	WriteJSON(w, status, v)
}

func (b *papersBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return b.s.Wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := fn(w, r)
		if se, ok := papers.IsStatusError(err); ok {
			if len(se.Extra) > 0 {
				payload := make(map[string]any, len(se.Extra)+1)
				for k, v := range se.Extra {
					payload[k] = v
				}
				payload["error"] = se.Message
				WriteJSON(w, se.Status, payload)
				return nil
			}
			return &AppError{Status: se.Status, Message: se.Message, RetryAfterSec: se.RetryAfterSec}
		}
		return err
	})
}

type mistakesBridge struct {
	s *Server
}

func (b *mistakesBridge) RequireTeacher(r *http.Request) (mistakes.Actor, error) {
	a, err := b.s.RequireTeacher(r)
	if err != nil {
		return mistakes.Actor{}, err
	}
	return mistakes.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}

func (b *mistakesBridge) TakeUploadLimit(userID string) error {
	return b.s.TakeUploadLimit(userID)
}

func (b *mistakesBridge) DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	return DecodeStrictJSON(w, r, maxBytes, dst)
}

func (b *mistakesBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	WriteJSON(w, status, v)
}

func (b *mistakesBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return b.s.Wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := fn(w, r)
		if se, ok := mistakes.IsStatusError(err); ok {
			return &AppError{Status: se.Status, Message: se.Message, RetryAfterSec: se.RetryAfterSec}
		}
		return err
	})
}
