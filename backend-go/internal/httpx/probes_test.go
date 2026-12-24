package httpx_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestLivenessVsBoundedReadinessProbes_PG16(t *testing.T) {
	pg := testpg.Open(t)
	dir := t.TempDir()
	store, err := storage.NewLocalFS(dir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}

	var pyHealthy atomic.Bool
	var pyHang atomic.Bool
	pyHealthy.Store(true)
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if pyHang.Load() {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(3 * time.Second):
			}
		}
		if !pyHealthy.Load() {
			http.Error(w, "internal secret py-tools trace", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer pySrv.Close()

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	defer pyClient.Close()

	var riverHealthy atomic.Bool
	riverHealthy.Store(true)

	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: &config.Config{
			PublicOrigin:    testOrigin,
			CookieSecure:    true,
			Brand:           config.DefaultBrandConfig,
			StorageDriver:   "local",
			LocalStorageDir: dir,
			WorkDir:         dir,
			PyToolsURL:      pySrv.URL,
			Port:            8083,
		},
		Pool:         pg.Pool,
		Box:          box,
		Storage:      store,
		PyTools:      pyClient,
		ReadyTimeout: 250 * time.Millisecond,
		RiverReadyCheck: func(_ context.Context) error {
			if !riverHealthy.Load() {
				return errors.New("postgres://hongbi:supersecret@db:5432/hongbi river stopped")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer httpx.CloseM2CHubs(srv)
	defer httpx.CloseM3BHubs(srv)

	callProbe := func(path string) (int, string, httpx.ReadyResponse) {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		var out httpx.ReadyResponse
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, rec.Body.String(), out
	}

	// 1. All healthy -> /api/health, /api/livez, /api/ready, /api/readyz return 200 OK.
	for _, p := range []string{"/api/health", "/api/livez"} {
		code, raw, _ := callProbe(p)
		if code != http.StatusOK || !strings.Contains(raw, `"ok":true`) {
			t.Fatalf("%s expected 200 ok:true, got %d %s", p, code, raw)
		}
	}
	for _, p := range []string{"/api/ready", "/api/readyz"} {
		code, raw, res := callProbe(p)
		if code != http.StatusOK || !res.OK || res.Components.Postgres != "ok" || res.Components.PyTools != "ok" || res.Components.River != "ok" {
			t.Fatalf("%s expected 200 all ok, got %d %s", p, code, raw)
		}
	}

	// 2. py-tools down -> /api/ready returns 503 degraded while /api/health & /api/livez stay 200!
	pyHealthy.Store(false)
	code, raw, res := callProbe("/api/ready")
	if code != http.StatusServiceUnavailable || res.OK || res.Components.PyTools != "unavailable" || res.Components.Postgres != "ok" {
		t.Fatalf("expected 503 when py-tools unhealthy, got %d %s", code, raw)
	}
	if strings.Contains(raw, "secret") {
		t.Fatalf("readiness response leaked internal error text: %s", raw)
	}
	if liveCode, _, _ := callProbe("/api/health"); liveCode != http.StatusOK {
		t.Fatalf("liveness /api/health must remain 200 during py-tools outage, got %d", liveCode)
	}

	// 3. py-tools hangs -> bounded ReadyTimeout cuts off promptly with 503.
	pyHealthy.Store(true)
	pyHang.Store(true)
	t0 := time.Now()
	code, _, res = callProbe("/api/readyz")
	if elapsed := time.Since(t0); code != http.StatusServiceUnavailable || res.Components.PyTools != "unavailable" || elapsed > 1500*time.Millisecond {
		t.Fatalf("expected bounded 503 on hung py-tools (elapsed=%s code=%d res=%+v)", elapsed, code, res)
	}
	pyHang.Store(false)

	// 4. River unhealthy -> 503 without leaking DSN; recovery -> automatic 200 OK!
	riverHealthy.Store(false)
	code, raw, res = callProbe("/api/ready")
	if code != http.StatusServiceUnavailable || res.Components.River != "unavailable" || strings.Contains(raw, "supersecret") {
		t.Fatalf("expected sanitized 503 when river stopped, got %d %s", code, raw)
	}

	riverHealthy.Store(true)
	code, raw, res = callProbe("/api/ready")
	if code != http.StatusOK || !res.OK || res.Status != "ready" {
		t.Fatalf("expected automatic recovery to 200 ready, got %d %s", code, raw)
	}
}
