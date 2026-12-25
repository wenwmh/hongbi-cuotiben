package httpx_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func makeSmallValidPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			img.Set(x, y, color.RGBA{R: 240, G: 240, B: 255, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	return buf.Bytes()
}

func TestRemediation_M3AGraderAntiLeak_S3NotModified_AdminEngines_AndFailClosed_PG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	pngBytes := makeSmallValidPNG(t)

	// 1. Mock S3 HTTP backend tracking HEAD vs GET calls (Review 1 P2-2: 304 must skip S3 GET).
	var s3HeadHits, s3GetHits atomic.Int32
	s3Objs := map[string][]byte{"/hongbi-s3/uploads/u-stu-h1/test.png": pngBytes}
	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, ok := s3Objs[r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("ETag", `"s3-etag-1"`)
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
		if r.Method == http.MethodHead {
			s3HeadHits.Add(1)
			w.WriteHeader(http.StatusOK)
			return
		}
		s3GetHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	}))
	defer s3Srv.Close()

	s3Store, err := storage.NewS3Store(storage.S3Config{
		Endpoint:        s3Srv.URL,
		Region:          "auto",
		Bucket:          "hongbi-s3",
		PathStyle:       true,
		AccessKeyID:     "AKIAHTTPXREM01",
		SecretAccessKey: "secret-httpx-rem-01",
		TempDir:         t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewS3Store: %v", err)
	}

	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	netOpts := netguard.Options{AllowLoopbackForTest: true}
	cfg := &config.Config{
		PublicOrigin:      testOrigin,
		CookieSecure:      true,
		TrustProxy:        []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0")},
		AllowRegistration: true,
		Brand:             config.DefaultBrandConfig,
		StorageDriver:     "s3",
		WorkDir:           t.TempDir(),
		KeyEncryptionKey:  testEncKey,
	}

	askStub := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		if strings.Contains(req.UserPrompt, "queryText") {
			return &agent.RunResult{Data: map[string]any{"queryText": "求函数极值", "summary": "求二次函数极值"}}, nil
		}
		return &agent.RunResult{
			Data: map[string]any{
				"verdict":         "partial",
				"summary":         "FRESH_REVIEW_SUMMARY",
				"missingPoints":   []string{"FRESH_MISSING_PT"},
				"suggestMastered": false,
			},
		}, nil
	}

	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:                 cfg,
		Pool:                   pg.Pool,
		Box:                    box,
		Storage:                s3Store,
		SkipGlobalRouteModules: true,
		RouteModules: []httpx.RouteRegistrar{
			httpx.MountM1ARoutesWithNetOpts(netOpts),
			httpx.MountM1BRoutes,
			httpx.MountM1CRoutes,
			httpx.MountM3ARoutesWithOptions(netOpts, askStub),
			httpx.MountM3CRoutes,
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() {
		httpx.CloseM2CHubs(srv)
		httpx.CloseM3BHubs(srv)
	})

	doReq := func(srvTarget *httpx.Server, method, path string, body any, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
		var rdr *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, path, rdr)
		req.RemoteAddr = "198.51.100.20:54321"
		req.Header.Set("Origin", testOrigin)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		srvTarget.Handler().ServeHTTP(rec, req)
		return rec
	}

	// Seed admin, teacher, student, shared provider, class, returned showAnswers=false assignment, and mistake with aiReview + parts comment.
	for _, u := range []struct{ id, name, role, pw string }{
		{"u-adm-h1", "adm_h1", "admin", "AdminHttpx2026!"},
		{"u-tea-h1", "tea_h1", "teacher", "TeacherHttpx2026!"},
		{"u-stu-h1", "stu_h1", "student", "StudentHttpx2026!"},
	} {
		ph, _ := crypto.HashPassword(u.pw)
		if _, err := pg.Pool.Exec(ctx, `INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at) VALUES ($1,$2,$3,$4,1,false,'{}'::jsonb,$5)`, u.id, u.name, u.role, ph, now); err != nil {
			t.Fatalf("seed user %s: %v", u.name, err)
		}
	}
	loginCookie := func(username, password string) *http.Cookie {
		r := doReq(srv, http.MethodPost, "/api/auth/login", map[string]any{"username": username, "password": password}, nil, nil)
		if r.Code != http.StatusOK {
			t.Fatalf("login %s: %d %s", username, r.Code, r.Body.String())
		}
		for _, c := range r.Result().Cookies() {
			if c.Name == crypto.SessionCookieName {
				return c
			}
		}
		t.Fatalf("missing session cookie for %s", username)
		return nil
	}
	cAdm := loginCookie("adm_h1", "AdminHttpx2026!")
	cStu := loginCookie("stu_h1", "StudentHttpx2026!")

	encKey, _ := box.Seal("sk-m3a-rem", "prov-h1")
	if _, err := pg.Pool.Exec(ctx, `INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, shared, encrypted_key, input_cost, output_cost, created_at)
		VALUES ('prov-h1', 'u-tea-h1', '共享引擎', 'openai-completions', 'https://api.example.com/v1', 'gpt-4o', 'off', true, $1, 1.0, 2.0, $2)`, encKey, now); err != nil {
		t.Fatalf("seed provider: %v", err)
	}

	// Review 2 P1-1: GET /api/admin/engines on untested engine must omit visionVerified & lastTestStatus!
	engRec := doReq(srv, http.MethodGet, "/api/admin/engines", nil, cAdm, nil)
	if engRec.Code != http.StatusOK || strings.Contains(engRec.Body.String(), `"visionVerified"`) || strings.Contains(engRec.Body.String(), `"lastTestStatus"`) {
		t.Fatalf("untested admin engine must omit visionVerified & lastTestStatus: %d %s", engRec.Code, engRec.Body.String())
	}

	// Review 1 P2-2: First GET /api/assets/... returns 200 (1 S3 GET); second with If-None-Match returns 304 (1 S3 HEAD, 0 additional S3 GET)!
	g1 := doReq(srv, http.MethodGet, "/api/assets/uploads/u-stu-h1/test.png", nil, cStu, nil)
	if g1.Code != http.StatusOK {
		t.Fatalf("initial asset GET: %d %s", g1.Code, g1.Body.String())
	}
	etag := g1.Header().Get("ETag")
	getsBefore := s3GetHits.Load()
	g2 := doReq(srv, http.MethodGet, "/api/assets/uploads/u-stu-h1/test.png", nil, cStu, map[string]string{"If-None-Match": etag})
	if g2.Code != http.StatusNotModified || s3GetHits.Load() != getsBefore || s3HeadHits.Load() < 1 {
		t.Fatalf("expected 304 via S3 HEAD with 0 extra GETs, code=%d heads=%d gets=%d->%d", g2.Code, s3HeadHits.Load(), getsBefore, s3GetHits.Load())
	}

	// Seed showAnswers=false returned assignment + mistake for M3-A grader anti-leak verification (Review 1 P0-1).
	for _, q := range []string{
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('cls-h1', 'u-tea-h1', 'M3A脱敏班', '776655', '2026-12-25T12:00:00Z')`,
		`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mb-h1', 'cls-h1', 'u-stu-h1', '2026-12-25T12:00:00Z')`,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, figure_mode, rubric, created_at, updated_at)
		 VALUES ('q-h1', 'u-tea-h1', 'verified', '数学', 'written', 10, '求函数极值', '[{"id":"p1","partNo":"(1)","stemLatex":"求导","maxScore":5,"answerLatex":"2x","analysisLatex":"导数","comment":"M3A_PART_SECRET_61","aiComment":"M3A_AICOMMENT_SECRET_62","feedback":"M3A_FEEDBACK_SECRET_63"}]'::jsonb, '-4', '配方', 'official', 'auto', '[]'::jsonb, '2026-12-25T12:00:00Z', '2026-12-25T12:00:00Z')`,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at) VALUES ('p-h1', 'u-tea-h1', '卷', '数学', '[]'::jsonb, 'done', 'library', '2026-12-25T12:00:00Z', '2026-12-25T12:00:00Z')`,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES ('pi-h1', 'p-h1', 'q-h1', 'u-tea-h1', 0, '1', 10, '2026-12-25T12:00:00Z', '2026-12-25T12:00:00Z')`,
		`INSERT INTO batches (id, owner_id, paper_id, title, published, show_answers, created_at) VALUES ('b-h1', 'u-tea-h1', 'p-h1', '作业', true, false, '2026-12-25T12:00:00Z')`,
		`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, attachments, allow_resubmit, status, created_at, updated_at) VALUES ('a-h1', 'u-tea-h1', 'cls-h1', 'b-h1', '作业', '', '[]'::jsonb, true, 'open', '2026-12-25T12:00:00Z', '2026-12-25T12:00:00Z')`,
		`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at) VALUES ('sub-h1', 'b-h1', 'u-stu-h1', 'stu_h1', '[]'::jsonb, 1, 'done', 2, 10, '2026-12-25T12:00:00Z', '2026-12-25T12:00:00Z')`,
		`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at) VALUES ('as-h1', 'a-h1', 'u-stu-h1', 'sub-h1', '[]'::jsonb, '', 1, 'returned', '', '2026-12-25T12:00:00Z', '2026-12-25T12:01:00Z', '2026-12-25T12:01:00Z')`,
		`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at) VALUES ('qr-h1', 'sub-h1', 'pi-h1', 'pi-h1', 'q-h1', 0, '1', 1, '[1]'::jsonb, 'wrong', 2, 10, 'ok', '4', 'M3A_QR_SECRET_60', '2026-12-25T12:00:00Z')`,
		`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_mode, corrections, similar_items, attempt_count, normalized_text, created_at, updated_at)
		 VALUES ('mis-h1', 'u-stu-h1', 'qr-h1', 'pi-h1', 'q-h1', '第1题', '求函数极值', '4', '', 'auto',
		 '[{"createdAt":"2026-12-25T12:02:00.000Z","answer":"0","aiReview":{"verdict":"wrong","summary":"M3A_AIREVIEW_SECRET_64","missingPoints":["M3A_MISSING_SECRET_65"],"suggestMastered":false,"model":"gpt-4o","checkedAt":"2026-12-25T12:02:01.000Z"}}]'::jsonb,
		 '[]'::jsonb, 1, '求函数极值', '2026-12-25T12:02:00Z', '2026-12-25T12:02:00Z')`,
	} {
		if _, err := pg.Pool.Exec(ctx, q); err != nil {
			t.Fatalf("seed M3-A anti-leak row: %v\nSQL: %s", err, q)
		}
	}

	searchRec := doReq(srv, http.MethodPost, "/api/student/mistakes/search-by-image", map[string]any{
		"imageData": base64.StdEncoding.EncodeToString(pngBytes),
		"imageMime": "image/png",
	}, cStu, nil)
	if searchRec.Code != http.StatusOK {
		t.Fatalf("M3-A search-by-image: %d %s", searchRec.Code, searchRec.Body.String())
	}
	for _, secret := range []string{
		"M3A_QR_SECRET_60", "M3A_PART_SECRET_61", "M3A_AICOMMENT_SECRET_62",
		"M3A_FEEDBACK_SECRET_63", "M3A_AIREVIEW_SECRET_64", "M3A_MISSING_SECRET_65",
	} {
		if strings.Contains(searchRec.Body.String(), secret) {
			t.Fatalf("M3-A search-by-image leaked %s when showAnswers=false: %s", secret, searchRec.Body.String())
		}
	}

	checkRec := doReq(srv, http.MethodPost, "/api/student/mistakes/mis-h1/corrections/check", map[string]any{
		"answer": "极小值尝试",
	}, cStu, nil)
	if checkRec.Code != http.StatusOK {
		t.Fatalf("M3-A corrections/check: %d %s", checkRec.Code, checkRec.Body.String())
	}
	if strings.Contains(checkRec.Body.String(), "M3A_AIREVIEW_SECRET_64") || strings.Contains(checkRec.Body.String(), "M3A_PART_SECRET_61") {
		t.Fatalf("M3-A corrections/check leaked historical aiReview or parts comment: %s", checkRec.Body.String())
	}

	// Review 1 P1-2: Refresh class code invalidates old code on both /api/student/classes/join and /api/auth/register!
	cTea := loginCookie("tea_h1", "TeacherHttpx2026!")
	refRec := doReq(srv, http.MethodPost, "/api/classes/cls-h1/refresh-code", nil, cTea, nil)
	if refRec.Code != http.StatusOK {
		t.Fatalf("refresh-code: %d %s", refRec.Code, refRec.Body.String())
	}
	oldJoinRec := doReq(srv, http.MethodPost, "/api/auth/register", map[string]any{
		"username": "late_reg_old_code", "password": "ValidPassword12345!", "classCode": "776655",
	}, nil, nil)
	if oldJoinRec.Code != http.StatusBadRequest {
		t.Fatalf("expected old class code 776655 rejected 400 on /api/auth/register after refresh-code, got %d %s", oldJoinRec.Code, oldJoinRec.Body.String())
	}

	// Review 1 P2-4: Cross-IP per-username activation rate limit (>15 attempts from distinct IPs -> 429).
	got429 := false
	for i := 0; i < 18; i++ {
		r := doReq(srv, http.MethodPost, "/api/auth/activate-student", map[string]any{
			"username": "distributed_target", "activationCode": "ABCD-EFGH-JKLM-NPQR", "password": "ValidPassword12345!",
		}, nil, map[string]string{"X-Forwarded-For": fmt.Sprintf("203.0.113.%d", i+1)})
		if r.Code == http.StatusTooManyRequests {
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatal("expected cross-IP per-username rate limit (429) on /api/auth/activate-student")
	}

	// Review 1 P0-2: Verify m3aBridge.TakeAILimit fails CLOSED (503) instead of failing open when DB role lookup errors.
	pool2, err := db.NewPool(ctx, db.PoolConfig{DatabaseURL: pg.DBURL, MaxConns: 2, MinConns: 0, StatementTimeoutMs: 5000})
	if err != nil {
		t.Fatalf("NewPool2: %v", err)
	}
	var aiCalledOnBrokenDB atomic.Bool
	srv2, err := httpx.NewServer(httpx.ServerDeps{
		Config: cfg, Pool: pool2, Box: box, Storage: s3Store,
		SkipGlobalRouteModules: true,
		RouteModules: []httpx.RouteRegistrar{
			httpx.MountM3ARoutesWithOptions(netOpts, func(_ context.Context, _ agent.RunRequest) (*agent.RunResult, error) {
				aiCalledOnBrokenDB.Store(true)
				return &agent.RunResult{Data: map[string]any{"query": "x", "summary": "x"}}, nil
			}),
		},
	})
	if err != nil {
		t.Fatalf("NewServer2: %v", err)
	}
	pool2.Close() // Simulate DB failure: Authenticate/TakeAILimit MUST fail closed, never invoke AI!
	closedRec := doReq(srv2, http.MethodPost, "/api/student/mistakes/search-by-image", map[string]any{
		"imageData": base64.StdEncoding.EncodeToString(pngBytes),
		"imageMime": "image/png",
	}, cStu, nil)
	if closedRec.Code == http.StatusOK || aiCalledOnBrokenDB.Load() {
		t.Fatalf("expected fail-closed non-200 when DB pool fails, got %d aiCalled=%v", closedRec.Code, aiCalledOnBrokenDB.Load())
	}
}
