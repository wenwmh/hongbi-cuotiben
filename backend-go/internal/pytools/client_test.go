package pytools

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newMockPyToolsHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	mux.HandleFunc("/math/verify", func(w http.ResponseWriter, r *http.Request) {
		var in map[string]string
		_ = json.NewDecoder(r.Body).Decode(&in)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"equivalent": in["expr"] == "2+2",
			"transport":  "ok",
		})
	})
	return mux
}

func TestClientOverTCP(t *testing.T) {
	srv := httptest.NewServer(newMockPyToolsHandler())
	defer srv.Close()

	c, err := NewClient(Config{BaseURL: srv.URL, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("NewClient TCP: %v", err)
	}
	defer c.Close()

	if c.UsesUDS() {
		t.Fatal("expected TCP mode")
	}
	ctx := context.Background()
	if err := c.Health(ctx); err != nil {
		t.Fatalf("Health TCP: %v", err)
	}
	var out struct {
		Equivalent bool   `json:"equivalent"`
		Transport  string `json:"transport"`
	}
	if err := c.PostJSON(ctx, "/math/verify", map[string]string{"expr": "2+2"}, &out); err != nil {
		t.Fatalf("PostJSON TCP: %v", err)
	}
	if !out.Equivalent || out.Transport != "ok" {
		t.Fatalf("unexpected TCP response: %+v", out)
	}
}

func TestClientOverUnixDomainSocket(t *testing.T) {
	sockPath := filepath.Join(t.TempDir(), "py.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix socket: %v", err)
	}
	defer ln.Close()

	httpSrv := &http.Server{Handler: newMockPyToolsHandler()}
	go func() { _ = httpSrv.Serve(ln) }()
	defer httpSrv.Close()

	c, err := NewClient(Config{UDSPath: "unix://" + sockPath, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("NewClient UDS: %v", err)
	}
	defer c.Close()

	if !c.UsesUDS() {
		t.Fatal("expected UDS mode")
	}
	ctx := context.Background()
	if err := c.Health(ctx); err != nil {
		t.Fatalf("Health UDS: %v", err)
	}
	var out struct {
		Equivalent bool `json:"equivalent"`
	}
	if err := c.PostJSON(ctx, "/math/verify", map[string]string{"expr": "2+2"}, &out); err != nil {
		t.Fatalf("PostJSON UDS: %v", err)
	}
	if !out.Equivalent {
		t.Fatalf("expected equivalent=true over UDS, got %+v", out)
	}
}

func TestClientBlocksRedirectsAndSanitizesErrorDetails(t *testing.T) {
	var redirectTargetHit atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectTargetHit.Store(true)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer target.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/redirect", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/secret", http.StatusFound)
	})
	mux.HandleFunc("/bad-ctrl", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"detail":"invalid\r\nforged-log-line ` + strings.Repeat("x", 250) + `"}`))
	})
	mux.HandleFunc("/bad-huge", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"detail":"` + strings.Repeat("y", 4096) + `"}`))
	})
	mux.HandleFunc("/bad-fastapi-422", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"detail":[{"loc":["body","queries",0,"candidate_expr"],"msg":"Field required"}]}`))
	})
	mux.HandleFunc("/bad-err-field", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"ok":false,"error":"Lines are parallel or coincident"}`))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	c, err := NewClient(Config{BaseURL: srv.URL, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer c.Close()
	ctx := context.Background()

	// 1. Redirect must NOT be followed.
	if err := c.PostJSON(ctx, "/redirect", map[string]string{}, nil); err == nil || !strings.Contains(err.Error(), "HTTP 302") {
		t.Fatalf("expected HTTP 302 error without following redirect, got: %v", err)
	}
	if redirectTargetHit.Load() {
		t.Fatal("pytools.Client followed 302 redirect to internal target!")
	}

	// 2. Control characters stripped and length bounded <= 200.
	err = c.PostJSON(ctx, "/bad-ctrl", map[string]string{}, nil)
	if err == nil {
		t.Fatal("expected error for /bad-ctrl")
	}
	if strings.ContainsAny(err.Error(), "\r\n") {
		t.Fatalf("error string leaked CRLF control chars: %q", err.Error())
	}
	if len(err.Error()) > 260 {
		t.Fatalf("error string was not truncated: len=%d", len(err.Error()))
	}

	// 3. Oversized (>1024 bytes) error response body ignored cleanly.
	err = c.PostJSON(ctx, "/bad-huge", map[string]string{}, nil)
	if err == nil || strings.Contains(err.Error(), "yyyyy") {
		t.Fatalf("oversized error body should not be leaked into error message: %v", err)
	}

	// 4. FastAPI validation list detail and structured {"error":"..."} are extracted cleanly.
	err = c.PostJSON(ctx, "/bad-fastapi-422", map[string]string{}, nil)
	if err == nil || !strings.Contains(err.Error(), "queries.0.candidate_expr: Field required") {
		t.Fatalf("expected FastAPI 422 field detail, got: %v", err)
	}
	err = c.PostJSON(ctx, "/bad-err-field", map[string]string{}, nil)
	if err == nil || !strings.Contains(err.Error(), "Lines are parallel or coincident") {
		t.Fatalf("expected structured error detail, got: %v", err)
	}
}
