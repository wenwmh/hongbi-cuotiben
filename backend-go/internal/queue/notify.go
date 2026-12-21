package queue

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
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

// NotifyBus maintains a resilient PostgreSQL LISTEN connection and fans out events
// to bounded non-blocking Go subscriber channels.
type NotifyBus struct {
	pool     *pgxpool.Pool
	channels []string
	logger   *slog.Logger

	mu      sync.RWMutex
	nextID  uint64
	subs    map[uint64]subscriber
	readyCh chan struct{}
	ready   sync.Once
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
		pool:     pool,
		channels: append([]string(nil), channels...),
		logger:   logger,
		subs:     make(map[uint64]subscriber),
		readyCh:  make(chan struct{}),
	}, nil
}

// Ready returns a channel closed once the first LISTEN session is established.
func (b *NotifyBus) Ready() <-chan struct{} {
	return b.readyCh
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

// Run listens on PostgreSQL until ctx is cancelled, automatically reconnecting on errors.
func (b *NotifyBus) Run(ctx context.Context) error {
	backoff := 200 * time.Millisecond
	for {
		err := b.listenLoop(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			b.logger.Warn("pg notify listener disconnected, reconnecting", "err", err, "backoff", backoff)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(backoff):
		}
		if backoff < 5*time.Second {
			backoff *= 2
		}
	}
}

func (b *NotifyBus) listenLoop(ctx context.Context) error {
	conn, err := b.pool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("acquire listen conn: %w", err)
	}
	defer conn.Release()

	for _, ch := range b.channels {
		// Channel names are validated against ^[a-zA-Z_][a-zA-Z0-9_]{0,62}$ above.
		if _, err := conn.Exec(ctx, "LISTEN "+ch); err != nil {
			return fmt.Errorf("listen %s: %w", ch, err)
		}
	}
	b.ready.Do(func() { close(b.readyCh) })

	for {
		n, err := conn.Conn().WaitForNotification(ctx)
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return err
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
		}
	}
}
