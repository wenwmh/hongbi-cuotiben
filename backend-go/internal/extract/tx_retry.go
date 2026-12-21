package extract

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
)

var errLockOrderRetry = errors.New("lock order retry")

const maxLockOrderRetries = 5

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

func derefTrim(p *string) string {
	if p == nil {
		return ""
	}
	return strings.TrimSpace(*p)
}

func runTxWithLockRetry(reqCtx, opCtx context.Context, timeoutMsg string, fn func() error) error {
	for attempt := 0; attempt < maxLockOrderRetries; attempt++ {
		if reqCtx != nil {
			if err := assertNotAborted(reqCtx, opCtx, timeoutMsg); err != nil {
				return err
			}
		} else if err := opCtx.Err(); err != nil {
			return err
		}
		err := fn()
		if err == nil {
			return nil
		}
		if errors.Is(err, errLockOrderRetry) {
			if attempt+1 < maxLockOrderRetries {
				if sleepErr := sleepWithContexts(reqCtx, opCtx, time.Duration(10*(attempt+1))*time.Millisecond, timeoutMsg); sleepErr != nil {
					return sleepErr
				}
				continue
			}
			return assets.ErrConflict("题目并发更新冲突，请刷新后重试")
		}
		if code := pgTransientLockCode(err); code != "" {
			if attempt+1 < maxLockOrderRetries {
				if sleepErr := sleepWithContexts(reqCtx, opCtx, time.Duration(15*(attempt+1))*time.Millisecond, timeoutMsg); sleepErr != nil {
					return sleepErr
				}
				continue
			}
			if code == "55P03" {
				return assets.ErrConflict("资源锁定超时，请稍后重试")
			}
		}
		return err
	}
	return assets.ErrConflict("题目并发更新冲突，请刷新后重试")
}

func sleepWithContexts(reqCtx, opCtx context.Context, d time.Duration, timeoutMsg string) error {
	t := time.NewTimer(d)
	defer t.Stop()
	if reqCtx == nil {
		select {
		case <-opCtx.Done():
			return opCtx.Err()
		case <-t.C:
			return nil
		}
	}
	select {
	case <-reqCtx.Done():
		return assertNotAborted(reqCtx, opCtx, timeoutMsg)
	case <-opCtx.Done():
		return assertNotAborted(reqCtx, opCtx, timeoutMsg)
	case <-t.C:
		return nil
	}
}
