package grader_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

type pgTestEnv struct {
	pool     *pgxpool.Pool
	box      *crypto.SecretBox
	store    *storage.LocalFS
	pyClient *pytools.Client
	pySrv    *httptest.Server
	workDir  string
	cfg      *config.Config
}

func setupPGEnv(t *testing.T) *pgTestEnv {
	t.Helper()
	pg := testpg.Open(t)
	pool := pg.Pool

	const encKey = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	box, err := crypto.NewSecretBox(encKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	tmpDir := t.TempDir()
	storeDir := filepath.Join(tmpDir, "store")
	workDir := filepath.Join(tmpDir, "work")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatalf("mkdir workDir: %v", err)
	}
	store, err := storage.NewLocalFS(storeDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}

	jpegBytes := makeTinyJPEG(t, 200, 200)
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v2/pdf/render-to-dir":
			var req pytools.PDFRenderToDirRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			absDir := filepath.Join(workDir, filepath.FromSlash(req.OutputDir))
			_ = os.MkdirAll(absDir, 0o755)
			_ = os.WriteFile(filepath.Join(absDir, "p1_preview.jpg"), jpegBytes, 0o644)
			_ = os.WriteFile(filepath.Join(absDir, "p1_full.jpg"), jpegBytes, 0o644)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
				PageCount: 1,
				Pages: []pytools.RenderedPageMeta{{
					Page: 1, WidthPx: 200, HeightPx: 200, RotationDeg: 0,
					PDFMatrix:      [6]float64{1, 0, 0, 1, 0, 0},
					FullRelPath:    filepath.ToSlash(filepath.Join(req.OutputDir, "p1_full.jpg")),
					PreviewRelPath: filepath.ToSlash(filepath.Join(req.OutputDir, "p1_preview.jpg")),
				}},
			})
		case "/v2/image/crop-slice":
			var req pytools.CropSliceRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			outAbs := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
			_ = os.MkdirAll(filepath.Dir(outAbs), 0o755)
			_ = os.WriteFile(outAbs, jpegBytes, 0o644)
			w.Header().Set("Content-Type", "application/json")
			coverage := make([][]int, len(req.Regions))
			for i := range coverage {
				coverage[i] = []int{i}
			}
			_ = json.NewEncoder(w).Encode(pytools.CropSliceResponse{
				Coverage: coverage, RegionCount: len(coverage),
				Operation: req.Operation, OutputRelPath: req.OutputRelKey,
				Width: 100, Height: 80, Mime: "image/jpeg", Bytes: int64(len(jpegBytes)),
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(pySrv.Close)

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	t.Cleanup(func() { pyClient.Close() })

	cfg := &config.Config{
		Host:             "127.0.0.1",
		Port:             18083,
		PublicOrigin:     "http://127.0.0.1:18083",
		PyToolsURL:       pySrv.URL,
		StorageDriver:    "local",
		LocalStorageDir:  storeDir,
		WorkDir:          workDir,
		KeyEncryptionKey: encKey,
	}
	return &pgTestEnv{pool: pool, box: box, store: store, pyClient: pyClient, pySrv: pySrv, workDir: workDir, cfg: cfg}
}

func makeTinyJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: 240, G: 240, B: 245, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	return buf.Bytes()
}

func makeTinyJPEGBase64(t *testing.T) string {
	return base64.StdEncoding.EncodeToString(makeTinyJPEG(t, 64, 64))
}

func seedUserAndSession(t *testing.T, env *pgTestEnv, username, role string) (string, string) {
	t.Helper()
	ctx := context.Background()
	uid := uuid.NewString()
	hash, err := crypto.HashPassword("TestPass123!")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Millisecond)
	_, err = env.pool.Exec(ctx, `INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		VALUES ($1,$2,$3,$4,1,false,'{}'::jsonb,$5)`, uid, username, role, hash, now)
	if err != nil {
		t.Fatalf("insert user %s: %v", username, err)
	}
	token, err := crypto.NewSessionToken()
	if err != nil {
		t.Fatalf("NewSessionToken: %v", err)
	}
	sid := crypto.SessionID(token)
	_, err = env.pool.Exec(ctx, `INSERT INTO sessions (id, user_id, auth_version, expires_at)
		VALUES ($1,$2,1,$3)`, sid, uid, now.Add(24*time.Hour))
	if err != nil {
		t.Fatalf("insert session: %v", err)
	}
	return uid, token
}

func seedProvider(t *testing.T, env *pgTestEnv, ownerID string, shared bool, model string) string {
	t.Helper()
	ctx := context.Background()
	pid := uuid.NewString()
	encKey, err := env.box.Seal("sk-test-key-12345", pid)
	if err != nil {
		t.Fatalf("Seal key: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Millisecond)
	_, err = env.pool.Exec(ctx, `INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, embedding_model, encrypted_key, shared, input_cost, output_cost, created_at)
		VALUES ($1,$2,'TestProvider','openai-completions','https://api.example.com/v1',$3,'low','',$4,$5,1,2,$6)`,
		pid, ownerID, model, encKey, shared, now)
	if err != nil {
		t.Fatalf("insert provider: %v", err)
	}
	return pid
}

func newTestHTTPServer(t *testing.T, env *pgTestEnv, askOverride grader.AskFunc) *httpx.Server {
	t.Helper()
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:                 env.cfg,
		Pool:                   env.pool,
		Box:                    env.box,
		Storage:                env.store,
		PyTools:                env.pyClient,
		SkipGlobalRouteModules: true,
		RouteModules: []httpx.RouteRegistrar{
			httpx.MountM3ARoutesWithOptions(netguard.Options{AllowPrivate: true}, askOverride),
		},
	})
	if err != nil {
		t.Fatalf("httpx.NewServer: %v", err)
	}
	return srv
}

func doAuthedJSON(t *testing.T, h http.Handler, method, path, sessionToken string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, r)
	req.Header.Set("Origin", "http://127.0.0.1:18083")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if sessionToken != "" {
		req.AddCookie(&http.Cookie{Name: crypto.SessionCookieName, Value: sessionToken})
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func seedUserPrefs(t *testing.T, env *pgTestEnv, uid string, prefs map[string]any) {
	t.Helper()
	b, _ := json.Marshal(prefs)
	if _, err := env.pool.Exec(context.Background(), `UPDATE users SET prefs = $2 WHERE id = $1`, uid, b); err != nil {
		t.Fatalf("update prefs: %v", err)
	}
}
