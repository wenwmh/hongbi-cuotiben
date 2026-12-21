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
}

// Manager wraps River client lifecycle and atomic InsertTx helper.
type Manager struct {
	Client         *river.Client[pgx.Tx]
	pool           *pgxpool.Pool
	workersEnabled bool
}

// MigrateRiver idempotently applies River's PostgreSQL schema migrations.
func MigrateRiver(ctx context.Context, pool *pgxpool.Pool) (*rivermigrate.MigrateResult, error) {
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
