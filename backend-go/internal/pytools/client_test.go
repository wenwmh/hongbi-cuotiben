package pytools

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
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
