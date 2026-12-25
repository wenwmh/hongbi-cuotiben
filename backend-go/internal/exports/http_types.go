package exports

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"sync"
	"time"
)

const maxExportLimiterBuckets = 10_000

// Actor identifies an authenticated user invoking an export endpoint.
type Actor struct {
	ID       string
	Username string
	Role     string
}

// StatusError carries an HTTP status code and user-facing Chinese error message.
type StatusError struct {
	Status     int
	Message    string
	RetryAfter int
}

func (e *StatusError) Error() string { return e.Message }

// IsStatusError unwraps err into *StatusError when present.
func IsStatusError(err error) (*StatusError, bool) {
	var se *StatusError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}

func errBadRequest(msg string) *StatusError {
	return &StatusError{Status: http.StatusBadRequest, Message: msg}
}

func errForbidden(msg string) *StatusError {
	return &StatusError{Status: http.StatusForbidden, Message: msg}
}

func errNotFound(msg string) *StatusError {
	return &StatusError{Status: http.StatusNotFound, Message: msg}
}

func errConflict(msg string) *StatusError {
	return &StatusError{Status: http.StatusConflict, Message: msg}
}

func errPayloadTooLarge(msg string) *StatusError {
	return &StatusError{Status: http.StatusRequestEntityTooLarge, Message: msg}
}

func errTooManyRequests(msg string, retryAfterSec int) *StatusError {
	return &StatusError{Status: http.StatusTooManyRequests, Message: msg, RetryAfter: retryAfterSec}
}

func errServiceUnavailable(msg string, retryAfterSec int) *StatusError {
	return &StatusError{Status: http.StatusServiceUnavailable, Message: msg, RetryAfter: retryAfterSec}
}

func errBadGateway(msg string) *StatusError {
	return &StatusError{Status: http.StatusBadGateway, Message: msg}
}

func errGatewayTimeout(msg string) *StatusError {
	return &StatusError{Status: http.StatusGatewayTimeout, Message: msg}
}

func errClientClosed(msg string) *StatusError {
	return &StatusError{Status: 499, Message: msg}
}

func writeExportJSON(w http.ResponseWriter, status int, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		w.Header().Del("Content-Disposition")
		raw = []byte(`{"error":"服务器内部错误"}`)
		status = http.StatusInternalServerError
	} else {
		raw = append(raw, '\n')
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func writeExportError(w http.ResponseWriter, logger *slog.Logger, err error) {
	err = classifyExportStreamError(err)
	var se *StatusError
	if errors.As(err, &se) {
		if se.RetryAfter > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(se.RetryAfter))
		}
		writeExportJSON(w, se.Status, map[string]string{"error": se.Message})
		return
	}
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		writeExportJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "请求体大小超出限制"})
		return
	}
	if logger != nil {
		logger.Error("export handler error", "err", err)
	}
	writeExportJSON(w, http.StatusInternalServerError, map[string]string{"error": "服务器内部错误"})
}

type rateBucket struct {
	count int
	reset time.Time
}

type exportWindowLimiter struct {
	mu      sync.Mutex
	max     int
	window  time.Duration
	buckets map[string]rateBucket
}

func newExportWindowLimiter(max int, window time.Duration) *exportWindowLimiter {
	return &exportWindowLimiter{
		max:     max,
		window:  window,
		buckets: make(map[string]rateBucket),
	}
}

func (l *exportWindowLimiter) Take(key string) (allowed bool, retryAfterSec int) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()

	if len(l.buckets) >= maxExportLimiterBuckets {
		for k, b := range l.buckets {
			if !b.reset.After(now) {
				delete(l.buckets, k)
			}
		}
		if len(l.buckets) >= maxExportLimiterBuckets {
			for k := range l.buckets {
				delete(l.buckets, k)
				break
			}
		}
	}

	b, ok := l.buckets[key]
	if !ok || !b.reset.After(now) {
		l.buckets[key] = rateBucket{count: 1, reset: now.Add(l.window)}
		return true, 0
	}
	if b.count >= l.max {
		sec := int(time.Until(b.reset).Seconds()) + 1
		if sec < 1 {
			sec = 1
		}
		return false, sec
	}
	b.count++
	l.buckets[key] = b
	return true, 0
}
