package figures_test

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestM1BRoutesMountedOnHTTPXServerWithCSRF(t *testing.T) {
	pg := testpg.Open(t)
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	cfg := &config.Config{
		PublicOrigin:      "https://hongbi.test",
		CookieSecure:      true,
		Brand:             config.DefaultBrandConfig,
		AllowRegistration: true,
		KeyEncryptionKey:  "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		StorageDriver:     "local",
		LocalStorageDir:   dataDir,
		WorkDir:           workDir,
	}
	box, err := crypto.NewSecretBox(cfg.KeyEncryptionKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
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

	// Seed teacher & login to obtain real session cookie
	hash, err := crypto.HashPassword("TeacherPass2026!")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	_, err = pg.Pool.Exec(context.Background(),
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ('u-m1b-t1', 'm1b_teacher', 'teacher', $1, 1, false, '{}'::jsonb, $2)`,
		hash, time.Now().UTC(),
	)
	if err != nil {
		t.Fatalf("seed user: %v", err)
	}

	loginReq := httptest.NewRequest(http.MethodPost, "/api/auth/login",
		bytes.NewBufferString(`{"username":"m1b_teacher","password":"TeacherPass2026!"}`))
	loginReq.Header.Set("Content-Type", "application/json")
	loginReq.Header.Set("Origin", "https://hongbi.test")
	loginRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("login failed: %d %s", loginRec.Code, loginRec.Body.String())
	}
	var sessionCookie *http.Cookie
	for _, c := range loginRec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatal("missing session cookie")
	}

	// 1. CSRF middleware blocks cross-origin POST /api/assets/upload with 403
	csrfReq := httptest.NewRequest(http.MethodPost, "/api/assets/upload", bytes.NewBufferString("x"))
	csrfReq.Header.Set("Origin", "https://evil.example")
	csrfReq.AddCookie(sessionCookie)
	csrfRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(csrfRec, csrfReq)
	if csrfRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 CSRF block on /api/assets/upload, got %d", csrfRec.Code)
	}

	// 2. Same-origin authenticated upload -> 201 Created, then GET /api/assets/{key} -> 200 OK
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			img.Set(x, y, color.RGBA{255, 255, 255, 255})
		}
	}
	var pngBuf bytes.Buffer
	_ = png.Encode(&pngBuf, img)

	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	part, _ := mw.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="file"; filename="test.png"`},
		"Content-Type":        {"image/png"},
	})
	_, _ = part.Write(pngBuf.Bytes())
	_ = mw.Close()

	upReq := httptest.NewRequest(http.MethodPost, "/api/assets/upload", &mpBuf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upReq.Header.Set("Origin", "https://hongbi.test")
	upReq.AddCookie(sessionCookie)
	upRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(upRec, upReq)
	if upRec.Code != http.StatusCreated {
		t.Fatalf("expected 201 on mounted /api/assets/upload, got %d: %s", upRec.Code, upRec.Body.String())
	}
	var upOut struct {
		Files []struct {
			Key string `json:"key"`
		} `json:"files"`
	}
	_ = json.Unmarshal(upRec.Body.Bytes(), &upOut)
	if len(upOut.Files) != 1 || upOut.Files[0].Key == "" {
		t.Fatalf("unexpected upload response: %s", upRec.Body.String())
	}

	getReq := httptest.NewRequest(http.MethodGet, "/api/assets/"+upOut.Files[0].Key, nil)
	getReq.AddCookie(sessionCookie)
	getRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK || !bytes.Equal(getRec.Body.Bytes(), pngBuf.Bytes()) {
		t.Fatalf("expected 200 with exact PNG bytes on /api/assets/*, got %d", getRec.Code)
	}

	// 3. Mounted figures route returns 404 (not route-missing) for unknown paper spatial-regions
	spReq := httptest.NewRequest(http.MethodGet, "/api/papers/nonexistent/spatial-regions", nil)
	spReq.AddCookie(sessionCookie)
	spRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(spRec, spReq)
	if spRec.Code != http.StatusNotFound || !bytes.Contains(spRec.Body.Bytes(), []byte("记录不存在")) {
		t.Fatalf("expected handler 404 记录不存在 (proving route is mounted), got %d: %s", spRec.Code, spRec.Body.String())
	}
}
