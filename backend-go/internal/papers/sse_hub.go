package papers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

const (
	sseKeepAliveInterval = 15 * time.Second
	sseReauthInterval    = 60 * time.Second
	hubInitialBackoff    = 200 * time.Millisecond
	hubMaxBackoff        = 5 * time.Second
	hubWaitTimeout       = 30 * time.Second
	hubPingTimeout       = 5 * time.Second
)

// PaperEventHub multiplexes PostgreSQL LISTEN hongbi_paper_events over a single
// dedicated pgx.Conn (outside pgxpool quota) and fans out events by paperId.
type PaperEventHub struct {
	pool   *pgxpool.Pool
	logger *slog.Logger

	mu          sync.RWMutex
	nextID      uint64
	subsByPaper map[string]map[uint64]chan PaperProgressEvent
	started     bool
	cancel      context.CancelFunc
	doneCh      chan struct{}
	readyCh     chan struct{}

	activeConns atomic.Int64
	dropped     atomic.Uint64
}

// NewPaperEventHub constructs a multiplexed paper event hub.
func NewPaperEventHub(pool *pgxpool.Pool, logger *slog.Logger) *PaperEventHub {
	if logger == nil {
		logger = slog.Default()
	}
	return &PaperEventHub{
		pool:        pool,
		logger:      logger,
		subsByPaper: make(map[string]map[uint64]chan PaperProgressEvent),
		readyCh:     make(chan struct{}),
	}
}

// EnsureStarted starts the background single-connection LISTEN loop if not already running.
func (h *PaperEventHub) EnsureStarted() {
	h.mu.Lock()
	if h.started {
		h.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	readyCh := make(chan struct{})
	doneCh := make(chan struct{})
	h.started = true
	h.cancel = cancel
	h.readyCh = readyCh
	h.doneCh = doneCh
	h.mu.Unlock()

	go func() {
		defer close(doneCh)
		h.runLoop(ctx, readyCh)
	}()
}

// Ready returns a channel closed once the PostgreSQL LISTEN connection is established.
func (h *PaperEventHub) Ready() <-chan struct{} {
	h.mu.RLock()
	ch := h.readyCh
	h.mu.RUnlock()
	return ch
}

// Close stops the background listener and waits for the dedicated PG connection to close.
func (h *PaperEventHub) Close() {
	h.mu.Lock()
	if !h.started {
		h.mu.Unlock()
		return
	}
	cancel := h.cancel
	done := h.doneCh
	h.started = false
	h.cancel = nil
	h.mu.Unlock()

	cancel()
	<-done
}

// SubscriberCount returns the total number of active SSE subscribers.
func (h *PaperEventHub) SubscriberCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	total := 0
	for _, m := range h.subsByPaper {
		total += len(m)
	}
	return total
}

// ActiveConnCount returns the number of active dedicated LISTEN connections (0 or 1).
func (h *PaperEventHub) ActiveConnCount() int64 {
	return h.activeConns.Load()
}

// Subscribe registers a bounded subscriber channel for a specific paperId.
func (h *PaperEventHub) Subscribe(paperID string, bufSize int) (<-chan PaperProgressEvent, func()) {
	h.EnsureStarted()
	if bufSize <= 0 {
		bufSize = 32
	}
	ch := make(chan PaperProgressEvent, bufSize)

	h.mu.Lock()
	h.nextID++
	id := h.nextID
	m := h.subsByPaper[paperID]
	if m == nil {
		m = make(map[uint64]chan PaperProgressEvent)
		h.subsByPaper[paperID] = m
	}
	m[id] = ch
	h.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			var cancelToStop context.CancelFunc
			h.mu.Lock()
			if m := h.subsByPaper[paperID]; m != nil {
				if c, ok := m[id]; ok {
					delete(m, id)
					close(c)
				}
				if len(m) == 0 {
					delete(h.subsByPaper, paperID)
				}
			}
			if len(h.subsByPaper) == 0 && h.started {
				cancelToStop = h.cancel
				h.started = false
				h.cancel = nil
			}
			h.mu.Unlock()
			if cancelToStop != nil {
				cancelToStop()
			}
		})
	}
	return ch, unsub
}

func (h *PaperEventHub) runLoop(ctx context.Context, readyCh chan struct{}) {
	var readyOnce sync.Once
	backoff := hubInitialBackoff
	for {
		err := h.listenOnce(ctx, func() {
			backoff = hubInitialBackoff
			readyOnce.Do(func() { close(readyCh) })
		})
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			h.logger.Warn("paper SSE hub listener disconnected, reconnecting", "err", err)
		}
		jitter := 0.8 + rand.Float64()*0.4
		wait := time.Duration(float64(backoff) * jitter)
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-t.C:
		}
		backoff *= 2
		if backoff > hubMaxBackoff {
			backoff = hubMaxBackoff
		}
	}
}

func (h *PaperEventHub) listenOnce(ctx context.Context, onConnected func()) error {
	if h.pool == nil {
		return errors.New("nil pool")
	}
	connCfg := h.pool.Config().ConnConfig.Copy()
	conn, err := pgx.ConnectConfig(ctx, connCfg)
	if err != nil {
		return fmt.Errorf("connect listen conn: %w", err)
	}
	h.activeConns.Add(1)
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = conn.Close(closeCtx)
		h.activeConns.Add(-1)
	}()

	if _, err := conn.Exec(ctx, "LISTEN "+PaperNotifyChannel); err != nil {
		return fmt.Errorf("listen %s: %w", PaperNotifyChannel, err)
	}
	if onConnected != nil {
		onConnected()
	}

	for {
		waitCtx, cancelWait := context.WithTimeout(ctx, hubWaitTimeout)
		n, err := conn.WaitForNotification(waitCtx)
		cancelWait()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, context.DeadlineExceeded) {
				pingCtx, cancelPing := context.WithTimeout(ctx, hubPingTimeout)
				pingErr := conn.Ping(pingCtx)
				cancelPing()
				if pingErr != nil {
					return fmt.Errorf("listen ping: %w", pingErr)
				}
				continue
			}
			return fmt.Errorf("wait notification: %w", err)
		}
		var ev PaperProgressEvent
		if err := json.Unmarshal([]byte(n.Payload), &ev); err != nil {
			continue
		}
		if ev.PaperID == "" {
			continue
		}
		if ev.Type == "" {
			ev.Type = "paper"
		}
		h.dispatch(ev)
	}
}

func (h *PaperEventHub) dispatch(ev PaperProgressEvent) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	subs := h.subsByPaper[ev.PaperID]
	for _, ch := range subs {
		select {
		case ch <- ev:
		default:
			h.dropped.Add(1)
		}
	}
}

func (s *Service) handlePaperEvents(w http.ResponseWriter, r *http.Request) {
	authorize := func() (Actor, string, error) {
		actor, err := s.bridge.RequireTeacher(r)
		if err != nil {
			return Actor{}, "", err
		}
		pid, err := validateID(chi.URLParam(r, "id"))
		if err != nil {
			return Actor{}, "", err
		}
		if _, err := s.readPaper(r.Context(), actor, pid); err != nil {
			return Actor{}, "", err
		}
		return actor, pid, nil
	}

	actor, pid, err := authorize()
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

	// Subscribe BEFORE loading initial snapshot so zero events are missed in the gap.
	evCh, unsub := s.hub.Subscribe(pid, 32)
	defer unsub()

	initialPaper, err := s.readPaper(r.Context(), actor, pid)
	if err != nil {
		s.bridge.Wrap(func(http.ResponseWriter, *http.Request) error { return err })(w, r)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	writeEvent := func(eventName string, payload any) bool {
		raw, err := json.Marshal(payload)
		if err != nil {
			return false
		}
		if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", eventName, raw); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	if !writeEvent("snapshot", toPaperView(initialPaper)) {
		return
	}
	lastStatus := initialPaper.Status
	lastProgress := initialPaper.ProgressText
	lastAuthAt := time.Now()

	ticker := time.NewTicker(sseKeepAliveInterval)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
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
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			if time.Since(lastAuthAt) >= sseReauthInterval {
				lastAuthAt = time.Now()
				p, err := s.readPaper(r.Context(), actor, pid)
				if err != nil {
					if db.IsNotFound(err) {
						return
					}
					return
				}
				if _, _, err := authorize(); err != nil {
					return
				}
				// Reconcile DB state in case a notification was dropped during reconnect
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
