package grading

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

// BatchEventHub multiplexes PostgreSQL LISTEN hongbi_batch_events over a single
// dedicated pgx.Conn (outside pgxpool quota) and fans out events by batchId.
type BatchEventHub struct {
	pool   *pgxpool.Pool
	logger *slog.Logger

	mu          sync.RWMutex
	nextID      uint64
	subsByBatch map[string]map[uint64]chan BatchEvent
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

// NewBatchEventHub constructs a multiplexed batch event hub.
func NewBatchEventHub(pool *pgxpool.Pool, logger *slog.Logger) *BatchEventHub {
	if logger == nil {
		logger = slog.Default()
	}
	return &BatchEventHub{
		pool:        pool,
		logger:      logger,
		subsByBatch: make(map[string]map[uint64]chan BatchEvent),
		readyCh:     make(chan struct{}),
		closingCh:   make(chan struct{}),
	}
}

func (h *BatchEventHub) startLocked() {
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
func (h *BatchEventHub) EnsureStarted() {
	h.mu.Lock()
	h.startLocked()
	h.mu.Unlock()
}

// Ready returns a channel closed once the PostgreSQL LISTEN connection is established.
func (h *BatchEventHub) Ready() <-chan struct{} {
	return h.readyCh
}

// Closing returns a channel closed immediately when Close() is invoked so in-flight SSE handlers exit cleanly.
func (h *BatchEventHub) Closing() <-chan struct{} {
	return h.closingCh
}

// Close signals all SSE handlers to exit, stops the LISTEN loop, and closes the dedicated PG connection.
func (h *BatchEventHub) Close() {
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

// SubscriberCount returns the total number of active SSE subscribers across all batches.
func (h *BatchEventHub) SubscriberCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	total := 0
	for _, m := range h.subsByBatch {
		total += len(m)
	}
	return total
}

// ActiveConnCount returns the number of active dedicated LISTEN connections (0 or 1).
func (h *BatchEventHub) ActiveConnCount() int64 {
	return h.activeConns.Load()
}

// DroppedCount returns the total number of oldest frames evicted for slow consumers.
func (h *BatchEventHub) DroppedCount() uint64 {
	return h.dropped.Load()
}

// Subscribe registers a bounded subscriber channel for batchID and ensures the LISTEN loop is running.
func (h *BatchEventHub) Subscribe(batchID string, bufSize int) (<-chan BatchEvent, func()) {
	if bufSize <= 0 {
		bufSize = 32
	}
	ch := make(chan BatchEvent, bufSize)

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		close(ch)
		return ch, func() {}
	}
	h.nextID++
	id := h.nextID
	m := h.subsByBatch[batchID]
	if m == nil {
		m = make(map[uint64]chan BatchEvent)
		h.subsByBatch[batchID] = m
	}
	m[id] = ch
	h.startLocked()
	h.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			h.mu.Lock()
			if m := h.subsByBatch[batchID]; m != nil {
				if c, ok := m[id]; ok {
					delete(m, id)
					close(c)
				}
				if len(m) == 0 {
					delete(h.subsByBatch, batchID)
				}
			}
			h.mu.Unlock()
		})
	}
	return ch, unsub
}

func (h *BatchEventHub) runLoop(ctx context.Context, readyCh chan struct{}) {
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
			h.logger.Warn("batch SSE hub listener disconnected, reconnecting", "err", err)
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

func (h *BatchEventHub) listenOnce(ctx context.Context, onConnected func()) error {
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

	if _, err := conn.Exec(ctx, "LISTEN "+NotifyChannelBatchEvents); err != nil {
		return fmt.Errorf("listen %s: %w", NotifyChannelBatchEvents, err)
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
		var ev BatchEvent
		if err := json.Unmarshal([]byte(n.Payload), &ev); err != nil {
			continue
		}
		if ev.BatchID == "" || ev.Type == "" {
			continue
		}
		h.dispatch(ev)
	}
}

// dispatch fans out events without blocking the listener; if a slow subscriber's buffer
// is full, it evicts the oldest buffered frame so terminal done/failed states are preserved.
func (h *BatchEventHub) dispatch(ev BatchEvent) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	subs := h.subsByBatch[ev.BatchID]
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
