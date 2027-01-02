package grading_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

var (
	samplePDFBytes  = []byte("%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n")
	sampleJPEGBytes = []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9}
	sampleWebPBytes = []byte{'R', 'I', 'F', 'F', 0x14, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P', 'V', 'P', '8', ' ', 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00}
)

type mockPyState struct {
	mu              sync.Mutex
	annotateCalls   int
	mergeCalls      int
	cropCalls       int
	lastCropSource  string
	lastAnnotations string
	lastHeader      string
}

type testEnv struct {
	t       *testing.T
	pool    *pgxpool.Pool
	store   *storage.LocalFS
	workDir string
	srv     *httpx.Server
	pySrv   *httptest.Server
	pyState *mockPyState
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	h := testpg.Open(t)
	return newTestEnvWithPool(t, h.Pool)
}

func newTestEnvWithPool(t *testing.T, pool *pgxpool.Pool) *testEnv {
	t.Helper()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatalf("new local fs: %v", err)
	}
	pyState := &mockPyState{}
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/pdf/info":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"page_count":2}`))
		case "/pdf/annotate":
			_ = r.ParseMultipartForm(16 << 20)
			pyState.mu.Lock()
			pyState.annotateCalls++
			pyState.lastAnnotations = r.FormValue("annotations")
			pyState.lastHeader = r.FormValue("header")
			pyState.mu.Unlock()
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = w.Write(append([]byte("%PDF-1.4\n%ANN:"), []byte(r.FormValue("annotations")+"\n%%EOF\n")...))
		case "/pdf/merge":
			pyState.mu.Lock()
			pyState.mergeCalls++
			pyState.mu.Unlock()
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = w.Write([]byte("%PDF-1.4\n%MERGED\n%%EOF\n"))
		case "/v2/image/crop-slice":
			var req struct {
				OutputRelKey string                      `json:"output_rel_key"`
				Regions      []pytools.AnswerSliceRegion `json:"regions"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			pyState.mu.Lock()
			pyState.cropCalls++
			if len(req.Regions) > 0 {
				pyState.lastCropSource = req.Regions[0].SourceKey
			}
			pyState.mu.Unlock()
			outPath := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
			_ = os.MkdirAll(filepath.Dir(outPath), 0o700)
			_ = os.WriteFile(outPath, sampleWebPBytes, 0o600)
			w.Header().Set("Content-Type", "application/json")
			coverage := make([][]int, len(req.Regions))
			for i := range coverage {
				coverage[i] = []int{i}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"operation": "answer_slice",
				"coverage":  coverage, "region_count": len(coverage),
				"output_rel_path": req.OutputRelKey,
				"width":           320,
				"height":          160,
				"mime":            "image/webp",
				"bytes":           len(sampleWebPBytes),
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(pySrv.Close)

	pyCli, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools client: %v", err)
	}
	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatalf("secret box: %v", err)
	}
	cfg := &config.Config{
		PublicOrigin:    "http://localhost",
		CookieSecure:    false,
		StorageDriver:   "local",
		LocalStorageDir: dataDir,
		PyToolsURL:      pySrv.URL,
		WorkDir:         workDir,
		Brand:           config.DefaultBrandConfig,
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:  cfg,
		Pool:    pool,
		Box:     box,
		Storage: store,
		PyTools: pyCli,
	})
	if err != nil {
		t.Fatalf("new httpx server: %v", err)
	}
	t.Cleanup(func() {
		httpx.CloseM3BHubs(srv)
		httpx.CloseM2CHubs(srv)
	})
	return &testEnv{t: t, pool: pool, store: store, workDir: workDir, srv: srv, pySrv: pySrv, pyState: pyState}
}

func (e *testEnv) createUserSession(username, role string) (userID string, cookie *http.Cookie) {
	e.t.Helper()
	ctx := context.Background()
	userID = uuid.NewString()
	hash, err := crypto.HashPassword("password123456")
	if err != nil {
		e.t.Fatalf("hash pw: %v", err)
	}
	_, err = e.pool.Exec(ctx,
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, false, '{}'::jsonb, now())`,
		userID, username, role, hash,
	)
	if err != nil {
		e.t.Fatalf("insert user %s: %v", username, err)
	}
	rawTok, err := crypto.NewSessionToken()
	if err != nil {
		e.t.Fatalf("new session token: %v", err)
	}
	sid := crypto.SessionID(rawTok)
	_, err = e.pool.Exec(ctx,
		`INSERT INTO sessions (id, user_id, auth_version, expires_at) VALUES ($1, $2, 1, $3)`,
		sid, userID, time.Now().UTC().Add(24*time.Hour),
	)
	if err != nil {
		e.t.Fatalf("insert session: %v", err)
	}
	return userID, &http.Cookie{Name: crypto.SessionCookieName, Value: rawTok}
}

func (e *testEnv) doJSON(method, path string, cookie *http.Cookie, body any) *httptest.ResponseRecorder {
	e.t.Helper()
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			e.t.Fatalf("marshal body: %v", err)
		}
		rdr = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, rdr)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if method != http.MethodGet && method != http.MethodHead {
		req.Header.Set("Origin", "http://localhost")
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rr := httptest.NewRecorder()
	e.srv.Handler().ServeHTTP(rr, req)
	return rr
}

func (e *testEnv) doMultipart(path string, cookie *http.Cookie, meta map[string]any, fileField, fileName, fileMime string, fileBytes []byte) *httptest.ResponseRecorder {
	e.t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if meta != nil {
		raw, _ := json.Marshal(meta)
		_ = mw.WriteField("metadata", string(raw))
	}
	if fileField != "" && len(fileBytes) > 0 {
		fw, err := mw.CreateFormFile(fileField, fileName)
		if err != nil {
			e.t.Fatalf("create form file: %v", err)
		}
		_, _ = fw.Write(fileBytes)
	}
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, path, &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Origin", "http://localhost")
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rr := httptest.NewRecorder()
	e.srv.Handler().ServeHTTP(rr, req)
	return rr
}

func (e *testEnv) seedBatch(ownerID, title string, paperID *string) string {
	e.t.Helper()
	bid := uuid.NewString()
	_, err := e.pool.Exec(context.Background(),
		`INSERT INTO batches (id, owner_id, title, paper_id, reference_text, reference_files, instructions, published, show_answers, high_res, solve_before_grade, recheck_mode, created_at)
		 VALUES ($1, $2, $3, $4, '', '[]'::jsonb, '', false, false, false, false, 'off', now())`,
		bid, ownerID, title, paperID,
	)
	if err != nil {
		e.t.Fatalf("seed batch: %v", err)
	}
	return bid
}

func (e *testEnv) seedSubmission(batchID, label, status string, pageCount int, studentID *string) string {
	e.t.Helper()
	sid := uuid.NewString()
	srcKey := "originals/submission/" + sid + "/src.pdf"
	_ = e.store.Put(context.Background(), srcKey, samplePDFBytes)
	for p := 1; p <= pageCount; p++ {
		_ = e.store.Put(context.Background(), assets.PageKey("submission", sid, p, "full"), sampleJPEGBytes)
		_ = e.store.Put(context.Background(), assets.PageKey("submission", sid, p, "preview"), sampleJPEGBytes)
	}
	srcs, _ := json.Marshal([]map[string]any{{"key": srcKey, "mime": "application/pdf", "name": "src.pdf", "bytes": len(samplePDFBytes)}})
	_, err := e.pool.Exec(context.Background(),
		`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, progress_text, needs_review_count, rendered_page_set_id, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, $5, $6, $7, '', 0, $8, now(), now())`,
		sid, batchID, studentID, label, srcs, pageCount, status, sid,
	)
	if err != nil {
		e.t.Fatalf("seed submission: %v", err)
	}
	return sid
}

func (e *testEnv) seedResult(subID, qNo string, orderIdx int, score *float64, maxScore float64, verdict, status string) string {
	e.t.Helper()
	rid := uuid.NewString()
	_, err := e.pool.Exec(context.Background(),
		`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex, answer_regions, part_results, comment, student_steps, step_scores, step_scores_overridden, teacher_overridden, updated_at)
		 VALUES ($1, $2, $3, $4, 1, '[1]'::jsonb, 300, $5, $6, $7, $8, 'x=1', '[{"page":1,"bbox":[100,100,400,300],"kind":"work"}]'::jsonb, '[]'::jsonb, '不错', '["step1"]'::jsonb, '[]'::jsonb, false, false, now())`,
		rid, subID, orderIdx, qNo, verdict, score, maxScore, status,
	)
	if err != nil {
		e.t.Fatalf("seed result: %v", err)
	}
	return rid
}

func (e *testEnv) countRiverJobs(kind, queue string) int {
	e.t.Helper()
	var cnt int
	err := e.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM river_job WHERE kind = $1 AND ($2 = '' OR queue = $2)`,
		kind, queue,
	).Scan(&cnt)
	if err != nil {
		e.t.Fatalf("count river jobs: %v", err)
	}
	return cnt
}

func ptrF(v float64) *float64 { return &v }
func ptrS(v string) *string   { return &v }
