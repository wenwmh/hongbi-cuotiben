package assets

import (
	"bytes"
	"container/list"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"mime"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

const isoTimeMillis = "2006-01-02T15:04:05.000Z"

// Actor represents an authenticated user (admin, teacher, or student).
type Actor struct {
	ID       string
	Username string
	Role     string
}

// StatusError carries an HTTP status code and user-facing Chinese error message.
type StatusError struct {
	Status        int
	Message       string
	RetryAfterSec int
}

func (e *StatusError) Error() string { return e.Message }

// IsStatusError extracts a StatusError if present in err's chain.
func IsStatusError(err error) (*StatusError, bool) {
	var se *StatusError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}

func ErrBadRequest(msg string) *StatusError {
	return &StatusError{Status: http.StatusBadRequest, Message: msg}
}

func ErrUnauthorized(msg string) *StatusError {
	return &StatusError{Status: http.StatusUnauthorized, Message: msg}
}

func ErrForbidden(msg string) *StatusError {
	return &StatusError{Status: http.StatusForbidden, Message: msg}
}

func ErrNotFound(msg string) *StatusError {
	return &StatusError{Status: http.StatusNotFound, Message: msg}
}

func ErrConflict(msg string) *StatusError {
	return &StatusError{Status: http.StatusConflict, Message: msg}
}

func ErrPreconditionFailed(msg string) *StatusError {
	return &StatusError{Status: http.StatusPreconditionFailed, Message: msg}
}

func ErrPayloadTooLarge(msg string) *StatusError {
	return &StatusError{Status: http.StatusRequestEntityTooLarge, Message: msg}
}

func ErrUnsupportedMediaType(msg string) *StatusError {
	return &StatusError{Status: http.StatusUnsupportedMediaType, Message: msg}
}

func ErrUnprocessableEntity(msg string) *StatusError {
	return &StatusError{Status: http.StatusUnprocessableEntity, Message: msg}
}

func ErrTooManyRequests(msg string, retryAfterSec int) *StatusError {
	return &StatusError{Status: http.StatusTooManyRequests, Message: msg, RetryAfterSec: retryAfterSec}
}

func ErrServiceUnavailable(msg string) *StatusError {
	return &StatusError{Status: http.StatusServiceUnavailable, Message: msg}
}

func ErrRequestTimeout(msg string) *StatusError {
	return &StatusError{Status: http.StatusRequestTimeout, Message: msg}
}

// FormatTime formats a timestamp as UTC ISO-8601 with milliseconds.
func FormatTime(t time.Time) string {
	return t.UTC().Format(isoTimeMillis)
}

type errorEnvelope struct {
	Error string `json:"error"`
}

// WriteJSON serializes v as UTF-8 JSON with the given HTTP status code.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	if status == http.StatusNoContent {
		w.WriteHeader(status)
		return
	}
	buf, err := json.Marshal(v)
	if err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"服务执行失败"}` + "\n"))
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(buf, '\n'))
}

// WriteError maps err onto the uniform {"error":"..."} JSON envelope.
func WriteError(w http.ResponseWriter, logger *slog.Logger, err error) {
	if err == nil {
		return
	}
	if se, ok := IsStatusError(err); ok {
		if se.Status == http.StatusTooManyRequests && se.RetryAfterSec > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(se.RetryAfterSec))
		}
		WriteJSON(w, se.Status, errorEnvelope{Error: se.Message})
		return
	}
	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		WriteJSON(w, http.StatusRequestEntityTooLarge, errorEnvelope{
			Error: "上传文件超出大小限制（单个 PDF ≤ 50 MB，图片 ≤ 20 MB，单次总计 ≤ 64 MB）",
		})
		return
	}
	if db.IsNotFound(err) {
		WriteJSON(w, http.StatusNotFound, errorEnvelope{Error: "记录不存在"})
		return
	}
	if db.IsUniqueViolation(err) {
		WriteJSON(w, http.StatusConflict, errorEnvelope{Error: "记录已存在"})
		return
	}
	if db.IsForeignKeyViolation(err) {
		WriteJSON(w, http.StatusConflict, errorEnvelope{Error: "关联记录不存在或已变更"})
		return
	}
	if logger != nil {
		logger.Error("http request failed", "err", err)
	}
	WriteJSON(w, http.StatusInternalServerError, errorEnvelope{Error: "服务执行失败"})
}

func isJSONContentType(ct string) bool {
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return false
	}
	mt := strings.ToLower(mediaType)
	return mt == "application/json" || strings.HasSuffix(mt, "+json")
}

// DecodeStrictJSON enforces JSON Content-Type, maxBytes, single object, exact unique keys, and no unknown fields.
func DecodeStrictJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	if !isJSONContentType(r.Header.Get("Content-Type")) {
		return ErrUnsupportedMediaType("不支持的请求体类型")
	}
	if maxBytes <= 0 {
		maxBytes = 2 * 1024 * 1024
	}
	limited := http.MaxBytesReader(w, r.Body, maxBytes)
	raw, err := io.ReadAll(limited)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return maxErr
		}
		return ErrBadRequest("数据校验失败")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return ErrBadRequest("数据校验失败")
	}
	if err := validateExactObjectKeys(trimmed, dst); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return ErrBadRequest("数据校验失败")
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return ErrBadRequest("数据校验失败")
	}
	return nil
}

func validateExactObjectKeys(trimmed []byte, dst any) error {
	rt := reflect.TypeOf(dst)
	if rt == nil || rt.Kind() != reflect.Pointer || rt.Elem().Kind() != reflect.Struct {
		return ErrBadRequest("数据校验失败")
	}
	elem := rt.Elem()
	allowed := make(map[string]struct{}, elem.NumField())
	for i := 0; i < elem.NumField(); i++ {
		sf := elem.Field(i)
		if sf.PkgPath != "" {
			continue
		}
		tag := sf.Tag.Get("json")
		if tag == "-" {
			continue
		}
		name, _, _ := strings.Cut(tag, ",")
		if name == "" {
			name = sf.Name
		}
		allowed[name] = struct{}{}
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	tok, err := dec.Token()
	if err != nil {
		return ErrBadRequest("数据校验失败")
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return ErrBadRequest("数据校验失败")
	}
	seen := make(map[string]struct{}, len(allowed))
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return ErrBadRequest("数据校验失败")
		}
		key, ok := keyTok.(string)
		if !ok {
			return ErrBadRequest("数据校验失败")
		}
		if _, known := allowed[key]; !known {
			return ErrBadRequest("数据校验失败")
		}
		if _, dup := seen[key]; dup {
			return ErrBadRequest("数据校验失败")
		}
		seen[key] = struct{}{}
		var discard json.RawMessage
		if err := dec.Decode(&discard); err != nil {
			return ErrBadRequest("数据校验失败")
		}
	}
	endTok, err := dec.Token()
	if err != nil {
		return ErrBadRequest("数据校验失败")
	}
	if delim, ok := endTok.(json.Delim); !ok || delim != '}' {
		return ErrBadRequest("数据校验失败")
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return ErrBadRequest("数据校验失败")
	}
	return nil
}

const maxLimiterBuckets = 10000

type limitBucket struct {
	key   string
	count int
	until time.Time
	elem  *list.Element
}

// WindowLimiter provides bounded, thread-safe per-key rate limiting.
type WindowLimiter struct {
	mu      sync.Mutex
	max     int
	window  time.Duration
	buckets map[string]*limitBucket
	order   *list.List
	nowFn   func() time.Time
}

func NewWindowLimiter(maxHits int, window time.Duration) *WindowLimiter {
	if maxHits <= 0 {
		maxHits = 8
	}
	if window <= 0 {
		window = time.Minute
	}
	return &WindowLimiter{
		max:     maxHits,
		window:  window,
		buckets: make(map[string]*limitBucket),
		order:   list.New(),
		nowFn:   time.Now,
	}
}

func (l *WindowLimiter) Take(key string) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()
	b, exists := l.buckets[key]
	if !exists && len(l.buckets) >= maxLimiterBuckets {
		for front := l.order.Front(); front != nil; {
			next := front.Next()
			fb := front.Value.(*limitBucket)
			if fb.until.After(now) {
				break
			}
			l.order.Remove(front)
			delete(l.buckets, fb.key)
			front = next
		}
		if len(l.buckets) >= maxLimiterBuckets {
			return false, int(math.Ceil(l.window.Seconds()))
		}
	}
	if !exists || !b.until.After(now) {
		if exists {
			l.order.Remove(b.elem)
			delete(l.buckets, key)
		}
		nb := &limitBucket{key: key, count: 1, until: now.Add(l.window)}
		nb.elem = l.order.PushBack(nb)
		l.buckets[key] = nb
		return true, 0
	}
	if b.count < l.max {
		b.count++
		return true, 0
	}
	b.count++
	sec := int(math.Ceil(b.until.Sub(now).Seconds()))
	if sec < 1 {
		sec = 1
	}
	return false, sec
}
