package httpx

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRecoveryMiddlewareRePanicsErrAbortHandlerWithoutAppendingJSON(t *testing.T) {
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, nil))

	// 1. Direct unit check: ErrAbortHandler must propagate out and must NOT append 500 JSON.
	mw := RecoveryMiddleware(logger)
	abortHandler := mw(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Length", "100")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("PK\x03\x04partial"))
		panic(http.ErrAbortHandler)
	}))

	rec := httptest.NewRecorder()
	var recovered any
	func() {
		defer func() { recovered = recover() }()
		abortHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/papers/p1/export", nil))
	}()
	if recovered != http.ErrAbortHandler {
		t.Fatalf("expected RecoveryMiddleware to re-panic http.ErrAbortHandler, got %v", recovered)
	}
	if strings.Contains(rec.Body.String(), "服务执行失败") || strings.Contains(rec.Body.String(), `{"error"`) {
		t.Fatalf("RecoveryMiddleware appended JSON error body to committed 200 stream: %q", rec.Body.String())
	}
	if logBuf.Len() != 0 {
		t.Fatalf("expected no panic error log for ErrAbortHandler, got %q", logBuf.String())
	}

	// 2. End-to-end HTTP server check: client must observe truncated connection error, NOT clean EOF with JSON tail.
	srv := httptest.NewServer(mw(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Length", "40") // 11 bytes written + 29-byte JSON would falsely equal 40!
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("PK\x03\x04partial"))
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		panic(http.ErrAbortHandler)
	})))
	defer srv.Close()

	resp, err := srv.Client().Get(srv.URL)
	if err != nil {
		t.Fatalf("GET: %v", err)
	}
	body, readErr := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if readErr == nil {
		t.Fatalf("expected truncated connection error after ErrAbortHandler, got nil err and body=%q", string(body))
	}
	if strings.Contains(string(body), "服务执行失败") {
		t.Fatalf("client received appended 500 JSON tail: %q", string(body))
	}

	// 3. Ordinary panics must still be recovered and return 500 JSON.
	normalPanic := mw(http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {
		panic("unexpected nil deref")
	}))
	rec500 := httptest.NewRecorder()
	normalPanic.ServeHTTP(rec500, httptest.NewRequest(http.MethodGet, "/api/health", nil))
	if rec500.Code != http.StatusInternalServerError || !strings.Contains(rec500.Body.String(), "服务执行失败") {
		t.Fatalf("expected 500 JSON on ordinary panic, got code=%d body=%q", rec500.Code, rec500.Body.String())
	}
}
