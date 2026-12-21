package papers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
)

const (
	sseKeepAliveInterval  = 15 * time.Second
	sseReauthInterval     = 60 * time.Second
	sseWriteTimeout       = 10 * time.Second
	sseReadyWaitTimeout   = 2 * time.Second
	defaultSSEMaxDuration = 30 * time.Minute
	defaultSSEMaxPerUser  = 8
)

// SetSSELimits configures max connection duration and per-user concurrency limit (for testing/tuning).
func (s *Service) SetSSELimits(maxDuration time.Duration, maxPerUser int) {
	s.sseConnMu.Lock()
	defer s.sseConnMu.Unlock()
	if maxDuration > 0 {
		s.sseMaxDuration = maxDuration
	}
	if maxPerUser > 0 {
		s.sseMaxPerUser = maxPerUser
	}
}

func (s *Service) maxSSEDuration() time.Duration {
	s.sseConnMu.Lock()
	defer s.sseConnMu.Unlock()
	if s.sseMaxDuration > 0 {
		return s.sseMaxDuration
	}
	return defaultSSEMaxDuration
}

func (s *Service) acquireSSEConn(userID string) bool {
	s.sseConnMu.Lock()
	defer s.sseConnMu.Unlock()
	limit := s.sseMaxPerUser
	if limit <= 0 {
		limit = defaultSSEMaxPerUser
	}
	if s.sseConnsByUser[userID] >= limit {
		return false
	}
	s.sseConnsByUser[userID]++
	return true
}

func (s *Service) releaseSSEConn(userID string) {
	s.sseConnMu.Lock()
	defer s.sseConnMu.Unlock()
	if cur := s.sseConnsByUser[userID]; cur <= 1 {
		delete(s.sseConnsByUser, userID)
	} else {
		s.sseConnsByUser[userID] = cur - 1
	}
}

func (s *Service) handlePaperEvents(w http.ResponseWriter, r *http.Request) {
	actor, err := s.bridge.RequireTeacher(r)
	if err != nil {
		s.bridge.Wrap(func(http.ResponseWriter, *http.Request) error { return err })(w, r)
		return
	}
	pid, err := validateID(chi.URLParam(r, "id"))
	if err != nil {
		s.bridge.Wrap(func(http.ResponseWriter, *http.Request) error { return err })(w, r)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		s.bridge.Wrap(func(http.ResponseWriter, *http.Request) error {
			return &StatusError{Status: http.StatusInternalServerError, Message: "不支持流式响应"}
		})(w, r)
		return
	}
	if !s.acquireSSEConn(actor.ID) {
		s.bridge.Wrap(func(http.ResponseWriter, *http.Request) error {
			return &StatusError{Status: http.StatusTooManyRequests, Message: "实时连接数已达上限，请关闭多余标签页后重试"}
		})(w, r)
		return
	}
	defer s.releaseSSEConn(actor.ID)

	authorize := func() (Actor, sqlcgen.Paper, error) {
		a, err := s.bridge.RequireTeacher(r)
		if err != nil {
			return Actor{}, sqlcgen.Paper{}, err
		}
		p, err := s.readPaper(r.Context(), a, pid)
		if err != nil {
			return Actor{}, sqlcgen.Paper{}, err
		}
		return a, p, nil
	}

	// Subscribe and wait for PG LISTEN Ready() BEFORE reading the initial DB snapshot
	// so cold-start connections never miss events in the gap.
	evCh, unsub := s.hub.Subscribe(pid, 32)
	defer unsub()

	readyTimer := time.NewTimer(sseReadyWaitTimeout)
	select {
	case <-s.hub.Ready():
		readyTimer.Stop()
	case <-r.Context().Done():
		readyTimer.Stop()
		return
	case <-s.hub.Closing():
		readyTimer.Stop()
		return
	case <-readyTimer.C:
	}

	_, initialPaper, err := authorize()
	if err != nil {
		s.bridge.Wrap(func(http.ResponseWriter, *http.Request) error { return err })(w, r)
		return
	}

	// Clear http.Server global WriteTimeout (180s) for long-lived SSE streams;
	// each individual frame write uses a short 10s deadline and restores unlimited idle deadline after flush.
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Time{})

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	writeWithDeadline := func(fn func() error) bool {
		_ = rc.SetWriteDeadline(time.Now().Add(sseWriteTimeout))
		if err := fn(); err != nil {
			return false
		}
		flusher.Flush()
		_ = rc.SetWriteDeadline(time.Time{})
		return true
	}

	writeEvent := func(eventName string, payload any) bool {
		raw, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		return writeWithDeadline(func() error {
			_, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", eventName, raw)
			return err
		})
	}

	if !writeEvent("snapshot", toPaperView(initialPaper)) {
		return
	}
	lastStatus := initialPaper.Status
	lastProgress := initialPaper.ProgressText
	lastAuthAt := time.Now()

	ticker := time.NewTicker(sseKeepAliveInterval)
	defer ticker.Stop()
	maxTimer := time.NewTimer(s.maxSSEDuration())
	defer maxTimer.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.hub.Closing():
			return
		case <-maxTimer.C:
			return
		case ev, open := <-evCh:
			if !open {
				return
			}
			if _, _, err := authorize(); err != nil {
				return
			}
			lastAuthAt = time.Now()
			lastStatus = ev.Status
			lastProgress = ev.ProgressText
			if !writeEvent("progress", ev) {
				return
			}
		case <-ticker.C:
			if !writeWithDeadline(func() error {
				_, err := fmt.Fprint(w, ": ping\n\n")
				return err
			}) {
				return
			}
			if time.Since(lastAuthAt) >= sseReauthInterval {
				lastAuthAt = time.Now()
				_, p, err := authorize()
				if err != nil {
					return
				}
				if p.Status != lastStatus || p.ProgressText != lastProgress {
					lastStatus = p.Status
					lastProgress = p.ProgressText
					pc := p.PageCount
					if !writeEvent("progress", PaperProgressEvent{
						Type:         "paper",
						PaperID:      p.ID,
						Status:       p.Status,
						ProgressText: p.ProgressText,
						PageCount:    &pc,
					}) {
						return
					}
					continue
				}
			}
			if !writeEvent("heartbeat", map[string]any{}) {
				return
			}
		}
	}
}
