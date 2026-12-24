package queue

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivermigrate"
	"github.com/riverqueue/river/rivertype"
)

// Options configures the River PostgreSQL 16 transactional queue manager.
type Options struct {
	WorkersEnabled     bool
	DefaultConcurrency int
	AnchorConcurrency  int
	Logger             *slog.Logger
	TestOnly           bool
	ExtraWorkers       func(*river.Workers)
	ErrorHandler       river.ErrorHandler
}

// Manager wraps River client lifecycle and atomic InsertTx helper.
type Manager struct {
	Client         *river.Client[pgx.Tx]
	pool           *pgxpool.Pool
	workersEnabled bool
}

const (
	// riverMigrateAdvisoryLockID serializes concurrent River DDL migrations across instances
	// and is isolated from Node packages/db/src/migrate.ts lock ID 44221922.
	riverMigrateAdvisoryLockID int64 = 44221923

	defaultJobCleanerTimeout = 20 * time.Second
	defaultReindexerTimeout  = 90 * time.Second
)

// MigrateRiver idempotently applies River's PostgreSQL schema migrations under a session-level
// PostgreSQL advisory lock to prevent concurrent startup DDL races across replicas.
func MigrateRiver(ctx context.Context, pool *pgxpool.Pool) (*rivermigrate.MigrateResult, error) {
	lockConn, err := pool.Acquire(ctx)
	if err != nil {
		return nil, fmt.Errorf("acquire river migration lock conn: %w", err)
	}
	defer lockConn.Release()

	if _, err := lockConn.Exec(ctx, "SET lock_timeout = '0'"); err != nil {
		return nil, fmt.Errorf("disable lock_timeout for river migrations: %w", err)
	}
	if _, err := lockConn.Exec(ctx, "SELECT pg_advisory_lock($1)", riverMigrateAdvisoryLockID); err != nil {
		_, _ = lockConn.Exec(context.Background(), "RESET lock_timeout")
		return nil, fmt.Errorf("lock river migrations: %w", err)
	}
	defer func() {
		unCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = lockConn.Exec(unCtx, "SELECT pg_advisory_unlock($1)", riverMigrateAdvisoryLockID)
		_, _ = lockConn.Exec(unCtx, "RESET lock_timeout")
	}()

	migrator, err := rivermigrate.New(riverpgxv5.New(pool), nil)
	if err != nil {
		return nil, fmt.Errorf("init river migrator: %w", err)
	}
	res, err := migrator.Migrate(ctx, rivermigrate.DirectionUp, nil)
	if err != nil {
		return nil, fmt.Errorf("apply river migrations: %w", err)
	}
	return res, nil
}

// NewManager initializes River on top of pgxpool with isolated default and anchor queues.
func NewManager(ctx context.Context, pool *pgxpool.Pool, opts Options) (*Manager, error) {
	if _, err := MigrateRiver(ctx, pool); err != nil {
		return nil, err
	}

	workers := river.NewWorkers()
	river.AddWorker(workers, &ProgressPulseWorker{Pool: pool})
	river.AddWorker(workers, &AnchorProbeWorker{Pool: pool})
	if opts.ExtraWorkers != nil {
		opts.ExtraWorkers(workers)
	}

	rcfg := &river.Config{
		Workers:             workers,
		Logger:              opts.Logger,
		TestOnly:            opts.TestOnly,
		SkipUnknownJobCheck: true,
		JobTimeout:          15 * time.Minute,
		JobCleanerTimeout:   defaultJobCleanerTimeout,
		ReindexerTimeout:    defaultReindexerTimeout,
		ErrorHandler:        opts.ErrorHandler,
	}
	if opts.WorkersEnabled {
		defConc := opts.DefaultConcurrency
		if defConc <= 0 {
			defConc = 3
		}
		ancConc := opts.AnchorConcurrency
		if ancConc <= 0 {
			ancConc = 2
		}
		rcfg.Queues = map[string]river.QueueConfig{
			QueueDefault: {MaxWorkers: defConc},
			QueueAnchor:  {MaxWorkers: ancConc},
		}
	}

	client, err := river.NewClient(riverpgxv5.New(pool), rcfg)
	if err != nil {
		return nil, fmt.Errorf("create river client: %w", err)
	}
	return &Manager{Client: client, pool: pool, workersEnabled: opts.WorkersEnabled}, nil
}

// Start starts processing River queues (no-op when WorkersEnabled is false).
func (m *Manager) Start(ctx context.Context) error {
	if !m.workersEnabled {
		return nil
	}
	return m.Client.Start(ctx)
}

// Stop gracefully drains in-flight River jobs within ctx deadline.
func (m *Manager) Stop(ctx context.Context) error {
	if !m.workersEnabled {
		return nil
	}
	return m.Client.Stop(ctx)
}

// InsertTx enqueues a River job inside the caller's PostgreSQL transaction so business writes
// and job enqueue commit or roll back atomically.
func (m *Manager) InsertTx(
	ctx context.Context,
	tx pgx.Tx,
	args river.JobArgs,
	opts *river.InsertOpts,
) (*rivertype.JobInsertResult, error) {
	return m.Client.InsertTx(ctx, tx, args, opts)
}

// Insert enqueues a River job outside a caller transaction.
func (m *Manager) Insert(
	ctx context.Context,
	args river.JobArgs,
	opts *river.InsertOpts,
) (*rivertype.JobInsertResult, error) {
	return m.Client.Insert(ctx, args, opts)
}
