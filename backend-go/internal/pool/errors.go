package pool

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgconn"
)

const (
	isoTimeMillis      = "2006-01-02T15:04:05.000Z"
	maxLockOrderRetry  = 4
	poolFigureMaxBytes = 6 * 1024 * 1024
	uploadBodyLimit    = 46_000_000
	defaultBodyLimit   = 2 * 1024 * 1024
	searchQueryTimeout = 10 * time.Second
)

var (
	idRe              = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	errLockOrderRetry = errors.New("lock order retry")
)

// Actor represents the authenticated caller passed from httpx into pool.
type Actor struct {
	ID       string
	Username string
	Role     string
}

// StatusError carries an HTTP status code and user-facing Chinese message.
type StatusError struct {
	Status        int
	Message       string
	RetryAfterSec int
}

func (e *StatusError) Error() string { return e.Message }

// IsStatusError extracts *StatusError from err.
func IsStatusError(err error) (*StatusError, bool) {
	var se *StatusError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}

func errBad(msg string) error       { return &StatusError{Status: http.StatusBadRequest, Message: msg} }
func errForbidden(msg string) error { return &StatusError{Status: http.StatusForbidden, Message: msg} }
func errNotFound(msg string) error  { return &StatusError{Status: http.StatusNotFound, Message: msg} }
func errConflict(msg string) error  { return &StatusError{Status: http.StatusConflict, Message: msg} }
func errPrecondition(msg string) error {
	return &StatusError{Status: http.StatusPreconditionFailed, Message: msg}
}

func requireOwnerOrAdmin(actor Actor, ownerID string) error {
	if actor.ID != ownerID && actor.Role != "admin" {
		return errForbidden("没有权限")
	}
	return nil
}

func validateID(s string) bool { return idRe.MatchString(s) }

func utf16Len(s string) (int, bool) {
	if !utf8.ValidString(s) {
		return 0, false
	}
	units := 0
	for _, r := range s {
		rl := utf16.RuneLen(r)
		if rl < 0 {
			rl = 1
		}
		units += rl
	}
	return units, true
}

func validSafeText(s string, maxUTF16 int) bool {
	if strings.ContainsRune(s, 0) {
		return false
	}
	n, ok := utf16Len(s)
	return ok && n <= maxUTF16
}

func validSafeTrimmed(s string, minUTF16, maxUTF16 int) (string, bool) {
	if strings.ContainsRune(s, 0) {
		return "", false
	}
	trimmed := strings.TrimSpace(s)
	n, ok := utf16Len(trimmed)
	return trimmed, ok && n >= minUTF16 && n <= maxUTF16
}

func formatTime(t time.Time) string {
	return t.UTC().Truncate(time.Millisecond).Format(isoTimeMillis)
}

func parseISOExpected(raw string) (time.Time, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if ts, err := time.Parse(layout, trimmed); err == nil {
			return ts.UTC().Truncate(time.Millisecond), true
		}
	}
	return time.Time{}, false
}

func assertExpectedUpdatedAt(expectedRaw string, actual time.Time, recordName string) error {
	trimmed := strings.TrimSpace(expectedRaw)
	if trimmed == "" {
		return nil
	}
	exp, ok := parseISOExpected(trimmed)
	if !ok {
		return errBad("数据校验失败")
	}
	if !exp.Equal(actual.UTC().Truncate(time.Millisecond)) {
		return errPrecondition(recordName + "已发生变化，请刷新后重新确认")
	}
	return nil
}

// nextUpdatedAt returns a monotonic millisecond timestamp >= max(now, prev+1ms).
func nextUpdatedAt(nowFn func() time.Time, prev ...time.Time) time.Time {
	cur := nowFn().UTC().Truncate(time.Millisecond)
	var maxPrev time.Time
	for _, t := range prev {
		if t.IsZero() {
			continue
		}
		tr := t.UTC().Truncate(time.Millisecond)
		if tr.After(maxPrev) {
			maxPrev = tr
		}
	}
	if !maxPrev.IsZero() && !cur.After(maxPrev) {
		return maxPrev.Add(time.Millisecond)
	}
	return cur
}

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

func withLockOrderRetry[T any](ctx context.Context, fn func() (T, error)) (T, error) {
	var zero T
	for attempt := 1; attempt <= maxLockOrderRetry; attempt++ {
		res, err := fn()
		if err == nil {
			return res, nil
		}
		if errors.Is(err, errLockOrderRetry) {
			continue
		}
		if code := pgTransientLockCode(err); code != "" {
			if attempt < maxLockOrderRetry {
				timer := time.NewTimer(time.Duration(15*attempt) * time.Millisecond)
				select {
				case <-ctx.Done():
					timer.Stop()
					return zero, ctx.Err()
				case <-timer.C:
					continue
				}
			}
			if code == "55P03" {
				return zero, errConflict("资源锁定超时，请稍后重试")
			}
		}
		return zero, err
	}
	return zero, errConflict("题目关联试卷发生并发变更，请重试")
}

func sortedUnique(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func strPtrIfNonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

func runParallel(ctx context.Context, fns ...func(context.Context) error) error {
	if len(fns) == 0 {
		return nil
	}
	pCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	var (
		wg       sync.WaitGroup
		firstErr error
		once     sync.Once
	)
	for _, fn := range fns {
		if fn == nil {
			continue
		}
		fn := fn
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := fn(pCtx); err != nil {
				once.Do(func() {
					firstErr = err
					cancel()
				})
			}
		}()
	}
	wg.Wait()
	return firstErr
}
