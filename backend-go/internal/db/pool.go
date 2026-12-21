package db

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db/sqlcgen"
)

// PoolConfig controls PostgreSQL connection pooling and safety timeouts (Track 2 P1-9 fix).
type PoolConfig struct {
	DatabaseURL        string
	MaxConns           int32
	MinConns           int32
	StatementTimeoutMs int
	LockTimeoutMs      int
	DisableLockTimeout bool
	IdleInTxTimeoutMs  int
}

// PoolConfigFromConfig derives PoolConfig for HTTP API requests.
func PoolConfigFromConfig(cfg *config.Config) PoolConfig {
	return PoolConfig{
		DatabaseURL:        cfg.DatabaseURL,
		MaxConns:           cfg.PGMaxConns,
		MinConns:           cfg.PGMinConns,
		StatementTimeoutMs: cfg.PGStatementTimeoutMs,
		LockTimeoutMs:      cfg.PGLockTimeoutMs,
		IdleInTxTimeoutMs:  cfg.PGIdleInTxTimeoutMs,
	}
}

// RiverPoolConfigFromConfig derives a dedicated lightweight PoolConfig for River queue workers
// and maintenance services (Reindexer / JobCleaner) with relaxed statement/lock timeouts so
// strict API pool limits never leave INVALID indexes or break JobCleaner circuit-breaking.
func RiverPoolConfigFromConfig(cfg *config.Config) PoolConfig {
	maxConns := int32(cfg.RiverDefaultConcurrency + cfg.RiverAnchorConcurrency + 2)
	if maxConns < 4 {
		maxConns = 4
	}
	return PoolConfig{
		DatabaseURL:        cfg.DatabaseURL,
		MaxConns:           maxConns,
		MinConns:           1,
		StatementTimeoutMs: 120000,
		DisableLockTimeout: true,
		IdleInTxTimeoutMs:  cfg.PGIdleInTxTimeoutMs,
	}
}

// NewPool creates a pgxpool.Pool with statement_timeout, lock_timeout, and
// idle_in_transaction_session_timeout enforced at every connection startup.
func NewPool(ctx context.Context, cfg PoolConfig) (*pgxpool.Pool, error) {
	poolCfg, err := pgxpool.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return nil, fmt.Errorf("parse database url: %w", err)
	}
	if cfg.MaxConns > 0 {
		poolCfg.MaxConns = cfg.MaxConns
	}
	if cfg.MinConns >= 0 {
		poolCfg.MinConns = cfg.MinConns
	}
	poolCfg.MaxConnLifetime = 30 * time.Minute
	poolCfg.MaxConnIdleTime = 5 * time.Minute
	poolCfg.HealthCheckPeriod = 30 * time.Second

	if poolCfg.ConnConfig.RuntimeParams == nil {
		poolCfg.ConnConfig.RuntimeParams = make(map[string]string)
	}
	if cfg.StatementTimeoutMs > 0 {
		poolCfg.ConnConfig.RuntimeParams["statement_timeout"] = strconv.Itoa(cfg.StatementTimeoutMs) + "ms"
	}
	if cfg.DisableLockTimeout {
		poolCfg.ConnConfig.RuntimeParams["lock_timeout"] = "0"
	} else if cfg.LockTimeoutMs > 0 {
		poolCfg.ConnConfig.RuntimeParams["lock_timeout"] = strconv.Itoa(cfg.LockTimeoutMs) + "ms"
	}
	if cfg.IdleInTxTimeoutMs > 0 {
		poolCfg.ConnConfig.RuntimeParams["idle_in_transaction_session_timeout"] = strconv.Itoa(cfg.IdleInTxTimeoutMs) + "ms"
	}

	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, fmt.Errorf("connect pgxpool: %w", err)
	}
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}
	return pool, nil
}

// WithTx executes fn inside a PostgreSQL transaction with automatic rollback on error or panic.
func WithTx(ctx context.Context, pool *pgxpool.Pool, fn func(tx pgx.Tx, q *sqlcgen.Queries) error) error {
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}
	defer func() {
		_ = tx.Rollback(ctx)
	}()
	if err := fn(tx, sqlcgen.New(tx)); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit tx: %w", err)
	}
	return nil
}

// IsUniqueViolation reports whether err is PostgreSQL SQLSTATE 23505 (unique_violation).
func IsUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// IsForeignKeyViolation reports whether err is PostgreSQL SQLSTATE 23503 (foreign_key_violation).
func IsForeignKeyViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23503"
}

// IsNotFound reports whether err is pgx.ErrNoRows.
func IsNotFound(err error) bool {
	return errors.Is(err, pgx.ErrNoRows)
}
