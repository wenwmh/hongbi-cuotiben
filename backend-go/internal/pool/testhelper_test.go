package pool_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

const testOrigin = "https://hongbi.test"

type testEnv struct {
	t        *testing.T
	pg       *testpg.Harness
	srv      *httpx.Server
	store    *storage.LocalFS
	box      *crypto.SecretBox
	teacher1 testUser
	teacher2 testUser
	admin    testUser
	student  testUser
}

type testUser struct {
	ID       string
	Username string
	Cookie   string
}

type envOpts struct {
	pyTools *pytools.Client
	netOpts netguard.Options
	rerank  pool.RerankFunc
}

func setupPGEnv(t *testing.T, opts ...envOpts) *testEnv {
	t.Helper()
	var o envOpts
	if len(opts) > 0 {
		o = opts[0]
	}
	pg := testpg.Open(t)
	box, err := crypto.NewSecretBox(strings.Repeat("ab", 32))
	if err != nil {
		t.Fatalf("new secret box: %v", err)
	}
	storeDir := t.TempDir()
	localFS, err := storage.NewLocalFS(storeDir)
	if err != nil {
		t.Fatalf("new local fs: %v", err)
	}

	cfg := &config.Config{
		PublicOrigin:    testOrigin,
		StorageDriver:   "local",
		LocalStorageDir: storeDir,
		WorkDir:         t.TempDir(),
		Brand:           config.DefaultBrandConfig,
	}

	deps := httpx.ServerDeps{
		Config:  cfg,
		Pool:    pg.Pool,
		Box:     box,
		Storage: localFS,
		PyTools: o.pyTools,
	}
	if o.netOpts.AllowLoopbackForTest || o.rerank != nil {
		deps.SkipGlobalRouteModules = true
		deps.RouteModules = []httpx.RouteRegistrar{
			httpx.MountM1ARoutesWithNetOpts(o.netOpts),
			httpx.MountM1BRoutes,
			httpx.MountM1CRoutes,
			httpx.MountM2BRoutesWithOptions(o.netOpts, o.rerank),
		}
	}

	srv, err := httpx.NewServer(deps)
	if err != nil {
		t.Fatalf("new httpx server: %v", err)
	}

	env := &testEnv{t: t, pg: pg, srv: srv, store: localFS, box: box}
	env.teacher1 = env.seedAndLogin("teacher1_"+shortID(), "teacher", `{"locale":"zh-CN","embeddingMode":"local"}`)
	env.teacher2 = env.seedAndLogin("teacher2_"+shortID(), "teacher", `{"locale":"zh-CN","embeddingMode":"local"}`)
	env.admin = env.seedAndLogin("admin_"+shortID(), "admin", `{"locale":"zh-CN","embeddingMode":"local"}`)
	env.student = env.seedAndLogin("student_"+shortID(), "student", `{"locale":"zh-CN"}`)
	return env
}

func shortID() string { return strings.ReplaceAll(uuid.NewString(), "-", "")[:8] }

func (e *testEnv) seedAndLogin(username, role, prefsJSON string) testUser {
	e.t.Helper()
	uid := uuid.NewString()
	hash, err := crypto.HashPassword("Password123456!")
	if err != nil {
		e.t.Fatalf("hash password: %v", err)
	}
	ctx := context.Background()
	_, err = e.pg.Pool.Exec(ctx,
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, false, $5::jsonb, $6)`,
		uid, username, role, hash, prefsJSON, time.Now().UTC().Truncate(time.Millisecond),
	)
	if err != nil {
		e.t.Fatalf("insert user %s: %v", username, err)
	}
	rec := e.do("", http.MethodPost, "/api/auth/login", map[string]string{
		"username": username,
		"password": "Password123456!",
	})
	if rec.Code != http.StatusOK {
		e.t.Fatalf("login %s failed: %d %s", username, rec.Code, rec.Body.String())
	}
	var cookieVal string
	for _, c := range rec.Result().Cookies() {
		if c.Name == "hongbi_session" {
			cookieVal = c.Value
			break
		}
	}
	if cookieVal == "" {
		e.t.Fatalf("missing session cookie for %s", username)
	}
	return testUser{ID: uid, Username: username, Cookie: cookieVal}
}

func (e *testEnv) do(cookie, method, path string, body any) *httptest.ResponseRecorder {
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
		req.Header.Set("Origin", testOrigin)
	}
	if cookie != "" {
		req.AddCookie(&http.Cookie{Name: "hongbi_session", Value: cookie})
	}
	rec := httptest.NewRecorder()
	e.srv.Handler().ServeHTTP(rec, req)
	return rec
}

func decodeJSON[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var out T
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode json (status=%d): %v\nbody=%s", rec.Code, err, rec.Body.String())
	}
	return out
}

func makeTestPNGBase64(t *testing.T, fill uint8) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	c := color.RGBA{R: fill, G: fill, B: fill, A: 255}
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			img.SetRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func seedPaperWithSlots(
	t *testing.T, dbPool *pgxpool.Pool, ownerID, title, status string, qIDs []string,
) (paperID string, slotIDs []string) {
	t.Helper()
	ctx := context.Background()
	paperID = uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	_, err := dbPool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_kind, status, source_files, answer_files, page_count, full_latex, created_at, updated_at)
		 VALUES ($1, $2, $3, '数学', 'library', $4, '[]'::jsonb, '[]'::jsonb, 1, '', $5, $5)`,
		paperID, ownerID, title, status, now,
	)
	if err != nil {
		t.Fatalf("insert paper: %v", err)
	}
	for idx, qid := range qIDs {
		slotID := uuid.NewString()
		no := string(rune('1' + idx))
		if idx >= 9 {
			no = uuid.NewString()[:6]
		}
		var (
			kind, stem, ans, ana, normText, embSpace string
			maxScore                                 float64
			optJSON, structOpts, parts, kps, rubric  []byte
			figKey                                   *string
		)
		err := dbPool.QueryRow(ctx,
			`SELECT kind, default_max_score, stem_latex, options_json, structured_options, parts,
			        answer_latex, analysis_latex, figure_image_key, knowledge_points, rubric, normalized_text, embedding_space
			 FROM questions WHERE id = $1`, qid,
		).Scan(&kind, &maxScore, &stem, &optJSON, &structOpts, &parts, &ans, &ana, &figKey, &kps, &rubric, &normText, &embSpace)
		if err != nil {
			t.Fatalf("read question %s: %v", qid, err)
		}
		_, err = dbPool.Exec(ctx,
			`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
			slotID, paperID, qid, ownerID, idx, no, maxScore, now,
		)
		if err != nil {
			t.Fatalf("insert paper_item: %v", err)
		}
		vecLit := pool.FormatVectorLiteral(pool.LocalTextEmbedding1536(normText))
		_, err = dbPool.Exec(ctx,
			`INSERT INTO paper_questions (
			   id, paper_id, owner_id, question_id, order_index, no, kind, max_score,
			   stem_latex, options_json, structured_options, option_layout, parts,
			   answer_latex, analysis_latex, answer_source, figure_kind, figure_image_key, figure_mode,
			   knowledge_points, rubric, normalized_text, embedding, embedding_space, created_at, updated_at
			 ) VALUES (
			   $1, $2, $3, $4, $5, $6, $7, $8,
			   $9, $10, $11, 'auto', $12,
			   $13, $14, 'none', 'none', $15, 'auto',
			   $16, $17, $18, $19::vector, $20, $21, $21
			 )`,
			slotID, paperID, ownerID, qid, idx, no, kind, maxScore,
			stem, optJSON, structOpts, parts,
			ans, ana, figKey,
			kps, rubric, normText, vecLit, pool.LocalEmbeddingSpace, now,
		)
		if err != nil {
			t.Fatalf("insert paper_question: %v", err)
		}
		slotIDs = append(slotIDs, slotID)
	}
	return paperID, slotIDs
}
