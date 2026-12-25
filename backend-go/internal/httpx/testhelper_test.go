package httpx_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

const (
	testOrigin = "https://hongbi.test"
	testEncKey = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

type apiFixture struct {
	t      *testing.T
	pg     *testpg.Harness
	cfg    *config.Config
	box    *crypto.SecretBox
	server *httpx.Server
}

func newFixture(t *testing.T, tweak func(*config.Config)) *apiFixture {
	t.Helper()
	pg := testpg.Open(t)
	cfg := &config.Config{
		PublicOrigin:      testOrigin,
		CookieSecure:      true,
		Brand:             config.DefaultBrandConfig,
		AllowRegistration: true,
		KeyEncryptionKey:  testEncKey,
	}
	if tweak != nil {
		tweak(cfg)
	}
	box, err := crypto.NewSecretBox(cfg.KeyEncryptionKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: cfg,
		Pool:   pg.Pool,
		Box:    box,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() {
		httpx.CloseM2CHubs(srv)
		httpx.CloseM3BHubs(srv)
	})
	return &apiFixture{t: t, pg: pg, cfg: cfg, box: box, server: srv}
}

func (f *apiFixture) do(method, path string, body any, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	f.t.Helper()
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			f.t.Fatalf("marshal body: %v", err)
		}
		rdr = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, "/api"+path, rdr)
	req.RemoteAddr = "198.51.100.10:54321"
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if _, hasOrigin := headers["Origin"]; !hasOrigin && headers["__no_origin"] == "" {
		req.Header.Set("Origin", testOrigin)
	}
	for k, v := range headers {
		if k == "__no_origin" {
			continue
		}
		req.Header.Set(k, v)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(rec, req)
	return rec
}

func (f *apiFixture) seedUser(id, username, role, password string, disabled bool, createdAt time.Time) {
	f.t.Helper()
	hash, err := crypto.HashPassword(password)
	if err != nil {
		f.t.Fatalf("HashPassword: %v", err)
	}
	if createdAt.IsZero() {
		createdAt = time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, $5, '{}'::jsonb, $6)`,
		id, username, role, hash, disabled, createdAt,
	)
	if err != nil {
		f.t.Fatalf("seedUser %s: %v", username, err)
	}
}

func (f *apiFixture) loginAs(username, password string) *http.Cookie {
	f.t.Helper()
	rec := f.do(http.MethodPost, "/auth/login", map[string]string{
		"username": username,
		"password": password,
	}, nil, nil)
	if rec.Code != http.StatusOK {
		f.t.Fatalf("loginAs %s failed: status=%d body=%s", username, rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			return c
		}
	}
	f.t.Fatalf("loginAs %s did not return %s cookie", username, crypto.SessionCookieName)
	return nil
}

func decodeJSON[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode json (status=%d, body=%q): %v", rec.Code, rec.Body.String(), err)
	}
	return out
}
