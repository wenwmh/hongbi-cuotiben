package queue

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"regexp"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	notifyInitialBackoff = 200 * time.Millisecond
	notifyMaxBackoff     = 5 * time.Second
	notifyKeepAlive      = 30 * time.Second
	notifyPingTimeout    = 5 * time.Second
)

var validChannelRe = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)

// NotifyExec is satisfied by both *pgxpool.Pool and pgx.Tx.
type NotifyExec interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}

// ValidateChannel ensures channel names are safe PostgreSQL identifiers.
func ValidateChannel(channel string) error {
	if !validChannelRe.MatchString(channel) {
		return fmt.Errorf("invalid postgres notify channel %q", channel)
	}
	return nil
}

// PublishNotify emits a PostgreSQL NOTIFY via pg_notify($1, $2).
// When exec is a pgx.Tx, PostgreSQL delivers the notification ONLY upon COMMIT.
func PublishNotify(ctx context.Context, exec NotifyExec, channel, payload string) error {
	if err := ValidateChannel(channel); err != nil {
		return err
	}
	_, err := exec.Exec(ctx, "SELECT pg_notify($1, $2)", channel, payload)
	if err != nil {
		return fmt.Errorf("pg_notify %s: %w", channel, err)
	}
	return nil
}

// Notification is a single message received from PostgreSQL LISTEN/NOTIFY.
type Notification struct {
	Channel string
	Payload string
}

// NotifyBus maintains a resilient hijacked PostgreSQL LISTEN connection and fans out events
// to bounded non-blocking Go subscriber channels.
type NotifyBus struct {
	pool              *pgxpool.Pool
	channels          []string
	logger            *slog.Logger
	keepAliveInterval time.Duration

	mu      sync.RWMutex
	nextID  uint64
	subs    map[uint64]subscriber
	readyCh chan struct{}
	ready   sync.Once
	dropped atomic.Uint64
}

type subscriber struct {
	channel string
	ch      chan Notification
}

// NewNotifyBus constructs a PostgreSQL LISTEN/NOTIFY fan-out bus.
func NewNotifyBus(pool *pgxpool.Pool, logger *slog.Logger, channels ...string) (*NotifyBus, error) {
	if len(channels) == 0 {
		channels = []string{NotifyChannelProgress}
	}
	for _, ch := range channels {
		if err := ValidateChannel(ch); err != nil {
			return nil, err
		}
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &NotifyBus{
		pool:              pool,
		channels:          append([]string(nil), channels...),
		logger:            logger,
		keepAliveInterval: notifyKeepAlive,
		subs:              make(map[uint64]subscriber),
		readyCh:           make(chan struct{}),
	}, nil
}

// Ready returns a channel closed once the first LISTEN session is established.
func (b *NotifyBus) Ready() <-chan struct{} {
	return b.readyCh
}

// Dropped returns the total number of notifications dropped due to slow subscribers.
func (b *NotifyBus) Dropped() uint64 {
	return b.dropped.Load()
}

// Subscribe registers a bounded subscriber for channel (or "" for all channels).
// Call the returned unsubscribe function to clean up and prevent channel leaks.
func (b *NotifyBus) Subscribe(channel string, bufSize int) (<-chan Notification, func()) {
	if bufSize <= 0 {
		bufSize = 64
	}
	ch := make(chan Notification, bufSize)
	b.mu.Lock()
	b.nextID++
	id := b.nextID
	b.subs[id] = subscriber{channel: channel, ch: ch}
	b.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			b.mu.Lock()
			if sub, ok := b.subs[id]; ok {
				delete(b.subs, id)
				close(sub.ch)
			}
			b.mu.Unlock()
		})
	}
	return ch, unsub
}

// Run listens on PostgreSQL until ctx is cancelled, automatically reconnecting with jittered backoff.
func (b *NotifyBus) Run(ctx context.Context) error {
	backoff := notifyInitialBackoff
	for {
		err := b.listenLoop(ctx, func() {
			backoff = notifyInitialBackoff
		})
		if ctx.Err() != nil {
			return nil
		}
		wait := jitteredDuration(backoff)
		if err != nil {
			b.logger.Warn("pg notify listener disconnected, reconnecting", "err", err, "backoff", wait)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		if backoff < notifyMaxBackoff {
			backoff *= 2
			if backoff > notifyMaxBackoff {
				backoff = notifyMaxBackoff
			}
		}
	}
}

func (b *NotifyBus) listenLoop(ctx context.Context, onConnected func()) error {
	poolConn, err := b.pool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("acquire listen conn: %w", err)
	}
	// Hijack removes the LISTEN connection from pool quota and guarantees dirty LISTEN state
	// is never returned to normal query callers; it is closed explicitly on exit.
	rawConn := poolConn.Hijack()
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = rawConn.Close(closeCtx)
	}()

	for _, ch := range b.channels {
		// Channel names are validated against ^[a-zA-Z_][a-zA-Z0-9_]{0,62}$ above.
		if _, err := rawConn.Exec(ctx, "LISTEN "+ch); err != nil {
			return fmt.Errorf("listen %s: %w", ch, err)
		}
	}
	if onConnected != nil {
		onConnected()
	}
	b.ready.Do(func() { close(b.readyCh) })

	keepAlive := b.keepAliveInterval
	if keepAlive <= 0 {
		keepAlive = notifyKeepAlive
	}
	for {
		waitCtx, cancelWait := context.WithTimeout(ctx, keepAlive)
		n, err := rawConn.WaitForNotification(waitCtx)
		cancelWait()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, context.DeadlineExceeded) {
				pingCtx, cancelPing := context.WithTimeout(ctx, notifyPingTimeout)
				pingErr := rawConn.Ping(pingCtx)
				cancelPing()
				if pingErr != nil {
					return fmt.Errorf("listen keepalive ping: %w", pingErr)
				}
				continue
			}
			return fmt.Errorf("wait notification: %w", err)
		}
		b.dispatch(Notification{Channel: n.Channel, Payload: n.Payload})
	}
}

func (b *NotifyBus) dispatch(n Notification) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	for _, sub := range b.subs {
		if sub.channel != "" && sub.channel != n.Channel {
			continue
		}
		select {
		case sub.ch <- n:
		default:
			// Drop when subscriber buffer is full so one slow SSE client never stalls the bus.
			b.dropped.Add(1)
		}
	}
}

func jitteredDuration(base time.Duration) time.Duration {
	// Apply +-20% uniform jitter to avoid thundering-herd reconnects.
	factor := 0.8 + rand.Float64()*0.4
	return time.Duration(float64(base) * factor)
}
