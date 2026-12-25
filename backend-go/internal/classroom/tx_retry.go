package classroom

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
)

const maxTxLockAttempts = 5

var txRetryBaseDelays = []time.Duration{
	15 * time.Millisecond,
	35 * time.Millisecond,
	75 * time.Millisecond,
	150 * time.Millisecond,
}

func isTransientPgLockError(err error) (string, bool) {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return "", false
	}
	switch pgErr.Code {
	case "40P01", "40001", "55P03":
		return pgErr.Code, true
	default:
		return "", false
	}
}

// withTxRetry executes fn and retries transient PostgreSQL deadlock/serialization/lock-timeout errors
// (40P01, 40001, 55P03) up to 5 attempts with jittered backoff, mapping exhausted retries to HTTP 409.
func withTxRetry[T any](ctx context.Context, fn func() (T, error)) (T, error) {
	var zero T
	for attempt := 0; attempt < maxTxLockAttempts; attempt++ {
		res, err := fn()
		if err == nil {
			return res, nil
		}
		code, transient := isTransientPgLockError(err)
		if !transient {
			return zero, err
		}
		if attempt == maxTxLockAttempts-1 {
			if code == "55P03" {
				return zero, errConflict("资源锁定超时，请稍后重试")
			}
			return zero, errConflict("并发写入冲突，请稍后重试")
		}
		delay := txRetryBaseDelays[min(attempt, len(txRetryBaseDelays)-1)]
		jitter := time.Duration(rand.Int64N(int64(10 * time.Millisecond)))
		timer := time.NewTimer(delay + jitter)
		select {
		case <-ctx.Done():
			timer.Stop()
			return zero, ctx.Err()
		case <-timer.C:
		}
	}
	return zero, errConflict("并发写入冲突，请稍后重试")
}

func withTxRetryErr(ctx context.Context, fn func() error) error {
	_, err := withTxRetry(ctx, func() (struct{}, error) {
		return struct{}{}, fn()
	})
	return err
}

func buildContentDisposition(disposition, filename, asciiFallback string) string {
	safeFallback := strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '"' || r == '\\' || r < 0x20 || r > 0x7e {
			return '_'
		}
		return r
	}, asciiFallback)
	safeFallback = strings.TrimSpace(safeFallback)
	if safeFallback == "" {
		safeFallback = "download"
	}
	var b strings.Builder
	for _, r := range filename {
		if r <= 0x1f || strings.ContainsRune(`/\:*?"<>|`, r) {
			b.WriteByte('_')
		} else {
			b.WriteRune(r)
		}
	}
	cleaned := strings.Join(strings.Fields(b.String()), " ")
	runes := []rune(cleaned)
	if len(runes) > 120 {
		cleaned = string(runes[:120])
	}
	if cleaned == "" {
		cleaned = safeFallback
	}
	encoded := url.PathEscape(cleaned)
	encoded = strings.NewReplacer("!", "%21", "'", "%27", "(", "%28", ")", "%29", "*", "%2A").Replace(encoded)
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, disposition, safeFallback, encoded)
}

func serveBinary(w http.ResponseWriter, r *http.Request, key, mimeType, cacheControl, disposition string, data []byte) error {
	etag := assets.ComputeETag(key, len(data))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if cacheControl != "" {
		w.Header().Set("Cache-Control", cacheControl)
	}
	w.Header().Set("Vary", "Cookie")
	w.Header().Set("ETag", etag)
	if disposition != "" {
		w.Header().Set("Content-Disposition", disposition)
	}
	if assets.MatchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return nil
	}
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return nil
	}
	_, _ = w.Write(data)
	return nil
}

func mustJSON(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

func nonEmptyJSONArray(raw []byte) json.RawMessage {
	t := bytes.TrimSpace(raw)
	if len(t) < 2 || t[0] != '[' || t[len(t)-1] != ']' {
		return json.RawMessage("[]")
	}
	return json.RawMessage(t)
}
