package papers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	hubInitialBackoff = 200 * time.Millisecond
	hubMaxBackoff     = 5 * time.Second
	hubWaitTimeout    = 30 * time.Second
	hubPingTimeout    = 5 * time.Second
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
	closed      bool
	cancel      context.CancelFunc
	doneCh      chan struct{}
	readyCh     chan struct{}
	closingCh   chan struct{}
	closeOnce   sync.Once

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
		closingCh:   make(chan struct{}),
	}
}

func (h *PaperEventHub) startLocked() {
	if h.started || h.closed {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	doneCh := make(chan struct{})
	readyCh := h.readyCh
	h.started = true
	h.cancel = cancel
	h.doneCh = doneCh

	go func() {
		defer close(doneCh)
		h.runLoop(ctx, readyCh)
	}()
}

// EnsureStarted starts the background single-connection LISTEN loop if not already running.
func (h *PaperEventHub) EnsureStarted() {
	h.mu.Lock()
	h.startLocked()
	h.mu.Unlock()
}

// Ready returns a channel closed once the PostgreSQL LISTEN connection is established.
func (h *PaperEventHub) Ready() <-chan struct{} {
	return h.readyCh
}

// Closing returns a channel closed immediately when Close() is invoked, allowing
// in-flight SSE handlers to exit cleanly on SIGTERM/SIGINT.
func (h *PaperEventHub) Closing() <-chan struct{} {
	return h.closingCh
}

// Close signals all in-flight SSE handlers to exit, stops the background listener,
// and waits for the dedicated PG connection to close. Safe to call multiple times.
func (h *PaperEventHub) Close() {
	h.closeOnce.Do(func() {
		close(h.closingCh)
	})
	h.mu.Lock()
	h.closed = true
	if !h.started {
		h.mu.Unlock()
		return
	}
	cancel := h.cancel
	done := h.doneCh
	h.started = false
	h.cancel = nil
	h.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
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

// DroppedCount returns the total number of oldest frames evicted for slow consumers.
func (h *PaperEventHub) DroppedCount() uint64 {
	return h.dropped.Load()
}

// Subscribe registers a bounded subscriber channel for a specific paperId.
// Registration and supervisor startup happen atomically under a single lock so
// concurrent Subscribe/unsub cycles can never stall or spawn duplicate PG connections.
func (h *PaperEventHub) Subscribe(paperID string, bufSize int) (<-chan PaperProgressEvent, func()) {
	if bufSize <= 0 {
		bufSize = 32
	}
	ch := make(chan PaperProgressEvent, bufSize)

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		close(ch)
		return ch, func() {}
	}
	h.nextID++
	id := h.nextID
	m := h.subsByPaper[paperID]
	if m == nil {
		m = make(map[uint64]chan PaperProgressEvent)
		h.subsByPaper[paperID] = m
	}
	m[id] = ch
	h.startLocked()
	h.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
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
			h.mu.Unlock()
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

// dispatch fans out events without blocking the listener; if a slow subscriber's buffer
// is full, it evicts the oldest buffered frame so terminal done/failed states are preserved.
func (h *PaperEventHub) dispatch(ev PaperProgressEvent) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	subs := h.subsByPaper[ev.PaperID]
	for _, ch := range subs {
		select {
		case ch <- ev:
		default:
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- ev:
			default:
			}
			h.dropped.Add(1)
		}
	}
}
