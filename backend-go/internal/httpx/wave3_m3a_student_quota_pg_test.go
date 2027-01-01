package httpx_test

import (
	"context"
	"encoding/base64"
	"math"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_M3ABridgeAndHint_PrivateTeacherProviderBillingAndStudentQuotaPG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Date(2027, 1, 1, 15, 0, 0, 0, time.UTC)

	workDir := t.TempDir()
	storeDir := t.TempDir()
	store, err := storage.NewLocalFS(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatal(err)
	}

	m3aAsk := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		if req.PageLabelPrefix == "拍照搜题图片" {
			meta := agent.AIMeta{
				CallID:       "call-img-search-w3",
				Model:        req.Config.Model,
				InputTokens:  200,
				OutputTokens: 50,
				CostUsd:      0.018,
			}
			v, verr := req.Validate(map[string]any{"queryText": "等差数列 前n项和", "summary": "等差数列求和"})
			return &agent.RunResult{Data: v, Meta: meta}, verr
		}
		meta := agent.AIMeta{
			CallID:       "call-corr-check-w3",
			Model:        req.Config.Model,
			InputTokens:  100,
			OutputTokens: 40,
			CostUsd:      0.012,
		}
		v, verr := req.Validate(map[string]any{
			"verdict":         "partial",
			"summary":         "通项公式方向正确，请补齐首项检验步骤。",
			"missingPoints":   []string{"验证 n=1 时是否成立"},
			"suggestMastered": false,
		})
		return &agent.RunResult{Data: v, Meta: meta}, verr
	}

	testNetOpts := netguard.Options{AllowLoopbackForTest: true}
	cfg := &config.Config{
		PublicOrigin: testOrigin, CookieSecure: true, Brand: config.DefaultBrandConfig,
		StorageDriver: "local", LocalStorageDir: storeDir, WorkDir: workDir, Port: 8091,
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:                 cfg,
		Pool:                   pg.Pool,
		Box:                    box,
		Storage:                store,
		NowFunc:                func() time.Time { return now },
		SkipGlobalRouteModules: true,
		RouteModules: []httpx.RouteRegistrar{
			httpx.MountM3ARoutesWithOptions(testNetOpts, grader.AskFunc(m3aAsk)),
			httpx.MountM3CRoutes,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	if clsSvc := httpx.ClassroomService(srv); clsSvc != nil {
		clsSvc.SetStudentHintHooks(box, nil, func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			out := map[string]any{
				"hint":         "先写出 $n \\ge 2$ 时 $a_n = S_n - S_{n-1}$ 的表达式，再单独核验 $n=1$。",
				"nextStepHint": "试着计算 $S_1$ 并与 $a_1$ 对比。",
			}
			if req.Validate != nil {
				if _, vErr := req.Validate(out); vErr != nil {
					return nil, vErr
				}
			}
			return &agent.RunResult{
				Data: out,
				Meta: agent.AIMeta{
					CallID:       "call-hint-w3",
					Model:        req.Config.Model,
					InputTokens:  80,
					OutputTokens: 20,
					CostUsd:      0.005,
				},
			}, nil
		}, nil)
	}

	f := &apiFixture{t: t, pg: pg, cfg: cfg, box: box, server: srv}
	adminID := "adm-w3-quota"
	teacherID := "tch-w3-quota"
	studentID := "stu-w3-quota"
	f.seedUser(adminID, "admin_w3_q", "admin", "AdminPass!2027", false, now)
	f.seedUser(teacherID, "teacher_w3_q", "teacher", "TeacherPass!2027", false, now)
	f.seedUser(studentID, "student_w3_q", "student", "StudentPass!2027", false, now)

	admCookie := f.loginAs("admin_w3_q", "AdminPass!2027")
	tCookie := f.loginAs("teacher_w3_q", "TeacherPass!2027")
	sCookie := f.loginAs("student_w3_q", "StudentPass!2027")

	// Seed ONLY teacher's private helper provider (shared = false)!
	privProvID := "prov-tch-priv-w3"
	encKey, err := box.Seal("sk-teacher-private-w3", privProvID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Pool.Exec(ctx, `
		INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, input_cost, output_cost, created_at)
		VALUES ($1, $2, '任课教师私有渠道', 'openai-completions', 'https://api.openai.com/v1', 'gpt-teacher-priv-helper', $3, false, 'off', 1.0, 2.0, $4)
	`, privProvID, teacherID, encKey, now); err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Pool.Exec(ctx, `UPDATE users SET prefs = $1::jsonb WHERE id = $2`,
		`{"helperProviderId":"`+privProvID+`","embeddingMode":"local"}`, teacherID); err != nil {
		t.Fatal(err)
	}

	cls := decodeJSON[struct {
		ID   string `json:"id"`
		Code string `json:"code"`
	}](t, f.do(http.MethodPost, "/classes", map[string]any{"name": "私有模型计费班"}, tCookie, nil))
	if r := f.do(http.MethodPost, "/student/classes/join", map[string]any{"classCode": cls.Code}, sCookie, nil); r.Code != http.StatusOK {
		t.Fatalf("student join class: %d %s", r.Code, r.Body.String())
	}

	// Seed verified question, returned batch/submission/result, and student mistake.
	qID, batchID, subID, qrID, mID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, created_at, updated_at)
		  VALUES ($1, $2, 'verified', '数学', 'written', 10, '已知等差数列前 $n$ 项和 $S_n = n^2$，求通项 $a_n$', '2n-1', '当 $n=1$ 时 $a_1=1$；当 $n\ge 2$ 时 $a_n=2n-1$', 'official', $3, $3)`,
			[]any{qID, teacherID, now}},
		{`INSERT INTO batches (id, owner_id, class_id, title, published, show_answers, created_at) VALUES ($1, $2, $3, '数列小测', true, false, $4)`,
			[]any{batchID, teacherID, cls.ID, now}},
		{`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES ($1, $2, $3, 'stu', '[]'::jsonb, 1, 'done', $4, $4)`,
			[]any{subID, batchID, studentID, now}},
		{`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		  VALUES ($1, $2, $3, 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '2n', $4)`,
			[]any{qrID, subID, qID, now}},
		{`INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, normalized_text, created_at, updated_at)
		  VALUES ($1, $2, $3, $4, '等差数列前n项和求通项', '已知等差数列前 $n$ 项和 $S_n = n^2$，求通项 $a_n$', '2n', '等差数列前n项和', $5, $5)`,
			[]any{mID, studentID, qrID, qID, now}},
	} {
		if _, err := pg.Pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed SQL failed: %v\n%s", err, stmt.sql)
		}
	}

	// 1. POST /api/student/mistakes/{id}/corrections/check (140 tokens, $0.012)
	r1 := f.do(http.MethodPost, "/student/mistakes/"+mID+"/corrections/check", map[string]any{
		"answer": "a_n = 2n - 1",
		"note":   "利用 S_n - S_{n-1} 推导",
	}, sCookie, nil)
	if r1.Code != http.StatusOK {
		t.Fatalf("student corrections/check failed: %d %s", r1.Code, r1.Body.String())
	}

	// 2. POST /api/student/mistakes/search-by-image (250 tokens, $0.018)
	validJPG := makeValidTestJPEG(t, 64, 64)
	r2 := f.do(http.MethodPost, "/student/mistakes/search-by-image", map[string]any{
		"imageData": base64.StdEncoding.EncodeToString(validJPG),
		"imageMime": "image/jpeg",
	}, sCookie, nil)
	if r2.Code != http.StatusOK {
		t.Fatalf("student search-by-image failed: %d %s", r2.Code, r2.Body.String())
	}

	// 3. POST /api/student/mistakes/{id}/hint (100 tokens, $0.005)
	r3 := f.do(http.MethodPost, "/student/mistakes/"+mID+"/hint", map[string]any{
		"step": 1,
	}, sCookie, nil)
	if r3.Code != http.StatusOK {
		t.Fatalf("student hint failed: %d %s", r3.Code, r3.Body.String())
	}

	// Verify PG16 ai_usage_events: ALL 3 billed to teacherID under stage='student', ZERO on studentID!
	var tchEvents, stuEvents int
	var tchTokens int64
	var tchCost float64
	if err := pg.Pool.QueryRow(ctx, `
		SELECT count(*), COALESCE(SUM(input_tokens + output_tokens), 0), COALESCE(SUM(cost_usd), 0)
		FROM ai_usage_events WHERE owner_id = $1 AND stage = 'student'
	`, teacherID).Scan(&tchEvents, &tchTokens, &tchCost); err != nil {
		t.Fatal(err)
	}
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id = $1`, studentID).Scan(&stuEvents)
	if tchEvents != 3 || stuEvents != 0 || tchTokens != 490 || math.Abs(tchCost-0.035) > 1e-9 {
		t.Fatalf("ai_usage_events mismatch: tchEvents=%d stuEvents=%d tchTokens=%d tchCost=%f (want 3, 0, 490, 0.035)",
			tchEvents, stuEvents, tchTokens, tchCost)
	}

	// Verify PG16 ai_usage_quotas: BOTH user:<studentID> and global:student accumulated 3 requests, 490 tokens, $0.035!
	for _, scope := range []string{"user:" + studentID, "global:student"} {
		var reqCnt int
		var totTok int64
		var estCost float64
		if err := pg.Pool.QueryRow(ctx, `
			SELECT request_count, total_tokens, estimated_cost_usd
			FROM ai_usage_quotas WHERE scope_key = $1 AND window_date = $2::date
		`, scope, now.Format("2006-01-02")).Scan(&reqCnt, &totTok, &estCost); err != nil {
			t.Fatalf("query ai_usage_quotas(%s): %v", scope, err)
		}
		if reqCnt != 3 || totTok != 490 || math.Abs(estCost-0.035) > 1e-9 {
			t.Fatalf("ai_usage_quotas(%s) = (reqs=%d, tokens=%d, cost=%f), want (3, 490, 0.035)",
				scope, reqCnt, totTok, estCost)
		}
	}

	// Verify admin users endpoint surfaces both teacher's usage ledger AND student's quota consumption accurately.
	users := decodeJSON[[]httpx.AdminUserView](t, f.do(http.MethodGet, "/admin/users", nil, admCookie, nil))
	foundT, foundS := false, false
	for _, u := range users {
		switch u.ID {
		case teacherID:
			foundT = true
			if u.Stats.TotalTokens != 490 || math.Abs(u.Stats.EstimatedCostUsd-0.035) > 1e-9 {
				t.Fatalf("admin teacher Stats = %+v, want 490 tokens / $0.035", u.Stats)
			}
		case studentID:
			foundS = true
			if u.Stats.Quota == nil || u.Stats.Quota.TodayRequests != 3 || u.Stats.Quota.TodayTokens != 490 ||
				math.Abs(u.Stats.Quota.TodayCostUSD-0.035) > 1e-9 {
				t.Fatalf("admin student Quota = %+v, want 3 reqs / 490 tokens / $0.035", u.Stats.Quota)
			}
		}
	}
	if !foundT || !foundS {
		t.Fatalf("missing teacher or student in /admin/users")
	}
}
