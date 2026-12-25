package grader

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

const maxLockRetries = 5

// terminalHandledError wraps a worker error whose terminal DB failure state has ALREADY been
// persisted (and NOTIFY emitted), so River Work() may safely cancel the job without retry.
// Transient DB/network/upstream errors MUST NOT be wrapped with this type so River retries up
// to MaxAttempts and invokes GraderErrorHandler on the final attempt.
type terminalHandledError struct {
	err error
}

func (e *terminalHandledError) Error() string {
	if e == nil || e.err == nil {
		return ""
	}
	return e.err.Error()
}

func (e *terminalHandledError) Unwrap() error { return e.err }

func wrapTerminalHandled(err error) error {
	if err == nil {
		return nil
	}
	return &terminalHandledError{err: err}
}

func isTerminalHandled(err error) bool {
	var th *terminalHandledError
	return errors.As(err, &th)
}

// pgTransientLockCode returns the PostgreSQL SQLSTATE if err is a transient deadlock,
// serialization failure, or lock timeout (40P01 / 40001 / 55P03).
func pgTransientLockCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "40P01", "40001", "55P03":
			return pgErr.Code
		}
	}
	return ""
}

func sleepLockBackoff(ctx context.Context, attempt int) error {
	d := time.Duration(20*(attempt+1)) * time.Millisecond
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// runTxWithLockRetry executes a DB-only transaction with bounded retry on PGSQL 40P01/40001/55P03.
// Callers MUST NOT execute LLM calls, py-tools RPCs, or rate-limit deductions inside fn.
func runTxWithLockRetry(ctx context.Context, pool *pgxpool.Pool, fn func(tx pgx.Tx, q *sqlcgen.Queries) error) error {
	var lastErr error
	for attempt := 0; attempt < maxLockRetries; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		err := execSingleTx(ctx, pool, fn)
		if err == nil {
			return nil
		}
		lastErr = err
		if pgTransientLockCode(err) != "" && attempt+1 < maxLockRetries {
			if sErr := sleepLockBackoff(ctx, attempt); sErr != nil {
				return sErr
			}
			continue
		}
		return err
	}
	return lastErr
}

func execSingleTx(ctx context.Context, pool *pgxpool.Pool, fn func(tx pgx.Tx, q *sqlcgen.Queries) error) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fn(tx, sqlcgen.New(tx)); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
