package exports_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/exports"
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

type exportFixture struct {
	t          *testing.T
	pg         *testpg.Harness
	authServer *httpx.Server
	router     http.Handler
	storageDir string
	fsStore    *storage.LocalFS
	assetStore exports.AssetStore
}

func newExportFixture(t *testing.T) *exportFixture {
	t.Helper()
	pg := testpg.Open(t)
	cfg := &config.Config{
		PublicOrigin:      testOrigin,
		CookieSecure:      true,
		Brand:             config.DefaultBrandConfig,
		AllowRegistration: true,
		KeyEncryptionKey:  testEncKey,
	}
	box, err := crypto.NewSecretBox(cfg.KeyEncryptionKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	authSrv, err := httpx.NewServer(httpx.ServerDeps{
		Config: cfg,
		Pool:   pg.Pool,
		Box:    box,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	dir := t.TempDir()
	fsStore, err := storage.NewLocalFS(dir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	assetStore := exports.WrapStorage(fsStore, dir)

	r := chi.NewRouter()
	r.Use(httpx.RecoveryMiddleware(nil))
	r.Use(httpx.SecurityHeadersMiddleware)
	r.Use(httpx.CSRFMiddleware(cfg.PublicOrigin, cfg.TrustProxy))
	r.Route("/api", func(api chi.Router) {
		exports.MountRoutes(api, exports.Deps{
			Pool:  pg.Pool,
			Store: assetStore,
			Auth:  &testAuthBridge{srv: authSrv},
			NowFunc: func() time.Time {
				return time.Date(2026, 4, 21, 10, 0, 0, 0, time.UTC)
			},
		})
	})

	return &exportFixture{
		t:          t,
		pg:         pg,
		authServer: authSrv,
		router:     r,
		storageDir: dir,
		fsStore:    fsStore,
		assetStore: assetStore,
	}
}

func (f *exportFixture) seedUser(id, username, role, password string) {
	f.t.Helper()
	hash, err := crypto.HashPassword(password)
	if err != nil {
		f.t.Fatalf("HashPassword: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, false, '{}'::jsonb, $5)`,
		id, username, role, hash, time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC),
	)
	if err != nil {
		f.t.Fatalf("seedUser %s: %v", username, err)
	}
}

func (f *exportFixture) loginAs(username, password string) *http.Cookie {
	f.t.Helper()
	raw, _ := json.Marshal(map[string]string{"username": username, "password": password})
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", testOrigin)
	req.RemoteAddr = "198.51.100.20:54321"
	rec := httptest.NewRecorder()
	f.authServer.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		f.t.Fatalf("loginAs %s failed: %d %s", username, rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			return c
		}
	}
	f.t.Fatalf("no session cookie returned for %s", username)
	return nil
}

func (f *exportFixture) do(method, path string, body any, cookie *http.Cookie) *httptest.ResponseRecorder {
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
	req.RemoteAddr = "198.51.100.20:54321"
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Origin", testOrigin)
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	f.router.ServeHTTP(rec, req)
	return rec
}

func (f *exportFixture) putAsset(key string, data []byte) {
	f.t.Helper()
	if err := f.fsStore.Put(context.Background(), key, data); err != nil {
		f.t.Fatalf("putAsset %s: %v", key, err)
	}
}

func makePNGBytes(t *testing.T, w, h int, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	return buf.Bytes()
}

func makeJPEGBytes(t *testing.T, w, h int, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	return buf.Bytes()
}

func makeWebPBytes(t *testing.T, w, h int, c color.RGBA) []byte {
	t.Helper()
	pngData := makePNGBytes(t, w, h, c)
	magickPath, err := exec.LookPath("magick")
	if err != nil {
		t.Fatalf("magick is required to generate test WebP fixture: %v", err)
	}
	cmd := exec.Command(magickPath, "png:-", "webp:-")
	cmd.Stdin = bytes.NewReader(pngData)
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("magick png->webp failed: %v", err)
	}
	mime, _, ok := exports.DetectRasterMIME(out)
	if !ok || mime != "image/webp" {
		t.Fatalf("expected webp output, got mime=%q ok=%v", mime, ok)
	}
	return out
}

func readZipMap(t *testing.T, raw []byte) map[string][]byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	out := make(map[string][]byte, len(zr.File))
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("zip open %s: %v", f.Name, err)
		}
		data, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("zip read %s: %v", f.Name, err)
		}
		out[f.Name] = data
	}
	return out
}

func extractAndCompileXeLaTeX(t *testing.T, zipBytes []byte) (mainTex string, logText string, pdfSize int64) {
	t.Helper()
	xelatexPath, err := exec.LookPath("xelatex")
	if err != nil {
		t.Fatalf("xelatex is required for E2E compilation gate: %v", err)
	}
	entries := readZipMap(t, zipBytes)
	texName := ""
	var texBytes []byte
	for _, cand := range []string{"paper.tex", "worksheet.tex", "main.tex"} {
		if b, ok := entries[cand]; ok {
			texName = cand
			texBytes = b
			break
		}
	}
	if texName == "" {
		t.Fatalf("main tex entry missing from zip; entries=%v", mapKeys(entries))
	}
	tmpDir := t.TempDir()
	for name, data := range entries {
		full := filepath.Join(tmpDir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatalf("mkdir for %s: %v", name, err)
		}
		if err := os.WriteFile(full, data, 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, xelatexPath, "-interaction=nonstopmode", "-halt-on-error", texName)
	cmd.Dir = tmpDir
	out, runErr := cmd.CombinedOutput()
	baseName := texName[:len(texName)-len(".tex")]
	logBytes, _ := os.ReadFile(filepath.Join(tmpDir, baseName+".log"))
	logStr := string(logBytes)
	if runErr != nil {
		tail := string(out)
		if len(tail) > 2500 {
			tail = tail[len(tail)-2500:]
		}
		t.Fatalf("xelatex failed (%v):\n%s\n--- %s ---\n%s", runErr, tail, texName, string(texBytes))
	}
	st, err := os.Stat(filepath.Join(tmpDir, baseName+".pdf"))
	if err != nil || st.Size() == 0 {
		t.Fatalf("expected non-empty %s.pdf, err=%v", baseName, err)
	}
	return string(texBytes), logStr, st.Size()
}

func mapKeys(m map[string][]byte) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	return keys
}

type testAuthBridge struct {
	srv *httpx.Server
}

func (b *testAuthBridge) Authenticate(r *http.Request) (exports.Actor, error) {
	a, err := b.srv.Authenticate(r)
	if err != nil {
		var ae *httpx.AppError
		if errors.As(err, &ae) {
			return exports.Actor{}, &exports.StatusError{Status: ae.Status, Message: ae.Message, RetryAfter: ae.RetryAfter}
		}
		return exports.Actor{}, err
	}
	return exports.Actor{ID: a.ID, Username: a.Username, Role: a.Role}, nil
}
