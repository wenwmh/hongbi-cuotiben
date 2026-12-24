package papers_test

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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

const (
	testOrigin = "https://hongbi.test"
	testEncKey = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

type paperFixture struct {
	t       *testing.T
	pg      *testpg.Harness
	dataDir string
	store   *storage.LocalFS
	server  *httpx.Server
}

func newPaperFixture(t *testing.T) *paperFixture {
	t.Helper()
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
	cfg := &config.Config{
		PublicOrigin:    testOrigin,
		CookieSecure:    true,
		Brand:           config.DefaultBrandConfig,
		StorageDriver:   "local",
		LocalStorageDir: dir,
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:  cfg,
		Pool:    pg.Pool,
		Box:     box,
		Storage: store,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() { httpx.CloseM2CHubs(srv) })
	return &paperFixture{t: t, pg: pg, dataDir: dir, store: store, server: srv}
}

func (f *paperFixture) seedUser(id, username, role, password string) {
	f.t.Helper()
	hash, err := crypto.HashPassword(password)
	if err != nil {
		f.t.Fatalf("HashPassword: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, false, '{}'::jsonb, $5)`,
		id, username, role, hash, time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC),
	)
	if err != nil {
		f.t.Fatalf("seedUser: %v", err)
	}
}

func (f *paperFixture) login(username, password string) *http.Cookie {
	f.t.Helper()
	rec := f.doJSON(http.MethodPost, "/auth/login", map[string]string{
		"username": username, "password": password,
	}, nil)
	if rec.Code != http.StatusOK {
		f.t.Fatalf("login failed: %d %s", rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			return c
		}
	}
	f.t.Fatal("missing session cookie")
	return nil
}

func (f *paperFixture) doJSON(method, path string, body any, cookie *http.Cookie) *httptest.ResponseRecorder {
	f.t.Helper()
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			f.t.Fatalf("marshal: %v", err)
		}
		rdr = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, "/api"+path, rdr)
	req.RemoteAddr = "198.51.100.22:12345"
	req.Header.Set("Origin", testOrigin)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(rec, req)
	return rec
}

func (f *paperFixture) seedPoolQuestion(id, ownerID, poolStatus, stem string, maxScore float64) {
	f.t.Helper()
	now := time.Date(2026, 5, 2, 0, 0, 0, 0, time.UTC)
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO questions (
			id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			options_json, structured_options, option_layout, parts, answer_latex, analysis_latex,
			answer_source, figure_kind, figure_mode, knowledge_points, rubric,
			content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at
		) VALUES (
			$1, $2, $3, '数学', 'written', $4, $5,
			'[]'::jsonb, '[]'::jsonb, 'auto', '[]'::jsonb, '$x=2$', '解方程得 $x=2$',
			'teacher', 'none', 'auto', '["方程"]'::jsonb, '[]'::jsonb,
			'', 0, $5, '', $6, $6
		)`,
		id, ownerID, poolStatus, maxScore, stem, now,
	)
	if err != nil {
		f.t.Fatalf("seedPoolQuestion: %v", err)
	}
}

func decodeBody[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode json (%d %s): %v", rec.Code, rec.Body.String(), err)
	}
	return out
}
