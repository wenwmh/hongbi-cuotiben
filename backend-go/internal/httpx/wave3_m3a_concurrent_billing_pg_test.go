package httpx_test

import (
	"context"
	"encoding/base64"
	"math"
	"net/http"
	"sync"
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
func TestWave3_M3ABridge_ConcurrentTeacherAndWithdrawnStudentNoCrossBillingPG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)

	storeDir := t.TempDir()
	store, err := storage.NewLocalFS(storeDir)
	if err != nil {
		t.Fatal(err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatal(err)
	}

	// Barrier forces teacher's search-by-image OnMeta to execute while both students are in-flight.
	var (
		mu              sync.Mutex
		studentsEntered int
		bothInFlight    = make(chan struct{})
		teacherDone     = make(chan struct{})
	)
	markStudentInFlight := func() {
		mu.Lock()
		studentsEntered++
		if studentsEntered == 2 {
			close(bothInFlight)
		}
		mu.Unlock()
	}

	m3aAsk := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		switch req.Config.Model {
		case "gpt-teacher-priv-conc":
			// Enrolled student uses corrections/check (validate accepts verdict).
			if v, verr := req.Validate(map[string]any{
				"verdict":         "partial",
				"summary":         "步骤大致正确，补齐边界检验。",
				"missingPoints":   []string{"检验首项"},
				"suggestMastered": false,
			}); verr == nil {
				markStudentInFlight()
				<-teacherDone
				return &agent.RunResult{
					Data: v,
					Meta: agent.AIMeta{CallID: "call-s1-enrolled", Model: req.Config.Model, InputTokens: 100, OutputTokens: 40, CostUsd: 0.012},
				}, nil
			}
			// Teacher uses search-by-image (validate accepts queryText).
			v, verr := req.Validate(map[string]any{"queryText": "二次函数 最值", "summary": "二次函数区间最值"})
			select {
			case <-bothInFlight:
			case <-time.After(3 * time.Second):
			}
			meta := agent.AIMeta{CallID: "call-t-heavy", Model: req.Config.Model, InputTokens: 4000, OutputTokens: 1000, CostUsd: 0.50}
			if req.OnMeta != nil {
				req.OnMeta(meta)
			}
			close(teacherDone)
			return &agent.RunResult{Data: v, Meta: meta}, verr
		case "gpt-shared-global-conc":
			// Withdrawn student S2 must fall back to global shared provider, never teacher's private key.
			v, verr := req.Validate(map[string]any{
				"verdict":         "wrong",
				"summary":         "符号有误，请重新计算。",
				"missingPoints":   []string{"展开符号"},
				"suggestMastered": false,
			})
			markStudentInFlight()
			<-teacherDone
			return &agent.RunResult{
				Data: v,
				Meta: agent.AIMeta{CallID: "call-s2-withdrawn", Model: req.Config.Model, InputTokens: 60, OutputTokens: 40, CostUsd: 0.008},
			}, verr
		default:
			t.Errorf("unexpected model routed: %q", req.Config.Model)
			return nil, context.DeadlineExceeded
		}
	}

	cfg := &config.Config{
		PublicOrigin: testOrigin, CookieSecure: true, Brand: config.DefaultBrandConfig,
		StorageDriver: "local", LocalStorageDir: storeDir, WorkDir: t.TempDir(), Port: 8092,
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:                 cfg,
		Pool:                   pg.Pool,
		Box:                    box,
		Storage:                store,
		NowFunc:                func() time.Time { return now },
		SkipGlobalRouteModules: true,
		RouteModules: []httpx.RouteRegistrar{
			httpx.MountM3ARoutesWithOptions(netguard.Options{AllowLoopbackForTest: true}, grader.AskFunc(m3aAsk)),
			httpx.MountM3CRoutes,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	f := &apiFixture{t: t, pg: pg, cfg: cfg, box: box, server: srv}
	teacherID, s1ID, s2ID := "tch-conc-w3", "stu1-conc-w3", "stu2-withdrawn-w3"
	f.seedUser(teacherID, "teacher_conc", "teacher", "TeacherPass!2027", false, now)
	f.seedUser(s1ID, "student1_conc", "student", "StudentPass!2027", false, now)
	f.seedUser(s2ID, "student2_conc", "student", "StudentPass!2027", false, now)

	tCookie := f.loginAs("teacher_conc", "TeacherPass!2027")
	s1Cookie := f.loginAs("student1_conc", "StudentPass!2027")
	s2Cookie := f.loginAs("student2_conc", "StudentPass!2027")

	// Seed teacher's private helper provider AND a shared global fallback provider (owned by another admin/teacher).
	adminID := "adm-conc-w3"
	f.seedUser(adminID, "admin_conc", "admin", "AdminPass!2027", false, now)
	privKey, err := box.Seal("sk-tch-priv-conc", "prov-priv-conc")
	if err != nil {
		t.Fatal(err)
	}
	sharedKey, err := box.Seal("sk-shared-conc", "prov-shared-conc")
	if err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, input_cost, output_cost, created_at)
		  VALUES ('prov-priv-conc', $1, '教师私有', 'openai-completions', 'https://api.openai.com/v1', 'gpt-teacher-priv-conc', $2, false, 'off', 1.0, 2.0, $3)`,
			[]any{teacherID, privKey, now}},
		{`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, input_cost, output_cost, created_at)
		  VALUES ('prov-shared-conc', $1, '全局共享', 'openai-completions', 'https://api.openai.com/v1', 'gpt-shared-global-conc', $2, true, 'off', 0.5, 1.0, $3)`,
			[]any{adminID, sharedKey, now}},
		{`UPDATE users SET prefs = '{"helperProviderId":"prov-priv-conc","embeddingMode":"local"}'::jsonb WHERE id = $1`,
			[]any{teacherID}},
	} {
		if _, err := pg.Pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed providers: %v", err)
		}
	}

	// Only S1 stays enrolled in teacher's class; S2 has a historical mistake from teacher's batch/question but NO membership!
	cls := decodeJSON[struct {
		ID   string `json:"id"`
		Code string `json:"code"`
	}](t, f.do(http.MethodPost, "/classes", map[string]any{"name": "并发计费测试班"}, tCookie, nil))
	if r := f.do(http.MethodPost, "/student/classes/join", map[string]any{"classCode": cls.Code}, s1Cookie, nil); r.Code != http.StatusOK {
		t.Fatalf("s1 join: %d %s", r.Code, r.Body.String())
	}

	qID, batchID := uuid.NewString(), uuid.NewString()
	sub1ID, qr1ID, m1ID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	sub2ID, qr2ID, m2ID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, created_at, updated_at)
		  VALUES ($1, $2, 'verified', '数学', 'written', 10, '求 $y=x^2-2x$ 在 $[0,3]$ 上的最值', 'min=-1, max=3', '配方', 'official', $3, $3)`,
			[]any{qID, teacherID, now}},
		{`INSERT INTO batches (id, owner_id, class_id, title, published, show_answers, created_at) VALUES ($1, $2, $3, '二次函数测验', true, false, $4)`,
			[]any{batchID, teacherID, cls.ID, now}},
		{`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES ($1, $2, $3, 's1', '[]'::jsonb, 1, 'done', $4, $4)`,
			[]any{sub1ID, batchID, s1ID, now}},
		{`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES ($1, $2, $3, 's2', '[]'::jsonb, 1, 'done', $4, $4)`,
			[]any{sub2ID, batchID, s2ID, now}},
		{`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		  VALUES ($1, $2, $3, 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '0', $4)`,
			[]any{qr1ID, sub1ID, qID, now}},
		{`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		  VALUES ($1, $2, $3, 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '1', $4)`,
			[]any{qr2ID, sub2ID, qID, now}},
		{`INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, normalized_text, created_at, updated_at)
		  VALUES ($1, $2, $3, $4, '二次函数最值', '求 $y=x^2-2x$ 在 $[0,3]$ 上的最值', '0', '二次函数最值', $5, $5)`,
			[]any{m1ID, s1ID, qr1ID, qID, now}},
		{`INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, normalized_text, created_at, updated_at)
		  VALUES ($1, $2, $3, $4, '二次函数最值', '求 $y=x^2-2x$ 在 $[0,3]$ 上的最值', '1', '二次函数最值', $5, $5)`,
			[]any{m2ID, s2ID, qr2ID, qID, now}},
	} {
		if _, err := pg.Pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed SQL: %v", err)
		}
	}

	validJPG := base64.StdEncoding.EncodeToString(makeValidTestJPEG(t, 64, 64))
	var (
		wg               sync.WaitGroup
		rTCode, r1C, r2C int
		rTBody, r1B, r2B string
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		r := f.do(http.MethodPost, "/student/mistakes/"+m1ID+"/corrections/check", map[string]any{"answer": "min=-1, max=3", "note": "配方求顶点"}, s1Cookie, nil)
		r1C, r1B = r.Code, r.Body.String()
	}()
	go func() {
		defer wg.Done()
		r := f.do(http.MethodPost, "/student/mistakes/"+m2ID+"/corrections/check", map[string]any{"answer": "min=0", "note": "代入端点"}, s2Cookie, nil)
		r2C, r2B = r.Code, r.Body.String()
	}()
	go func() {
		defer wg.Done()
		r := f.do(http.MethodPost, "/mistakes/search-by-image", map[string]any{"imageData": validJPG, "imageMime": "image/jpeg"}, tCookie, nil)
		rTCode, rTBody = r.Code, r.Body.String()
	}()
	wg.Wait()

	if r1C != http.StatusOK || r2C != http.StatusOK || rTCode != http.StatusOK {
		t.Fatalf("unexpected statuses: s1=%d(%s) s2=%d(%s) t=%d(%s)", r1C, r1B, r2C, r2B, rTCode, rTBody)
	}

	// Verify ai_usage_events: teacher has 1 helper (5000, 0.50) + 1 student from S1 (140, 0.012);
	// withdrawn S2 has 1 student billed to S2 itself (100, 0.008).
	checkEvents := func(owner, stage string, wantCnt int, wantTok int64, wantCost float64) {
		var cnt int
		var tok int64
		var cost float64
		if err := pg.Pool.QueryRow(ctx, `
			SELECT count(*), COALESCE(SUM(input_tokens + output_tokens), 0), COALESCE(SUM(cost_usd), 0)
			FROM ai_usage_events WHERE owner_id = $1 AND stage = $2
		`, owner, stage).Scan(&cnt, &tok, &cost); err != nil {
			t.Fatal(err)
		}
		if cnt != wantCnt || tok != wantTok || math.Abs(cost-wantCost) > 1e-9 {
			t.Fatalf("events(%s,%s) = (cnt=%d tok=%d cost=%f), want (%d %d %f)", owner, stage, cnt, tok, cost, wantCnt, wantTok, wantCost)
		}
	}
	checkEvents(teacherID, "helper", 1, 5000, 0.50)
	checkEvents(teacherID, "student", 1, 140, 0.012)
	checkEvents(s1ID, "student", 0, 0, 0)
	checkEvents(s2ID, "student", 1, 100, 0.008)

	// Verify ai_usage_quotas: ZERO cross-billing from teacher's 5000-token call!
	checkQuota := func(scope string, wantReqs int, wantTok int64, wantCost float64) {
		var reqs int
		var tok int64
		var cost float64
		if err := pg.Pool.QueryRow(ctx, `
			SELECT request_count, total_tokens, estimated_cost_usd
			FROM ai_usage_quotas WHERE scope_key = $1 AND window_date = $2::date
		`, scope, now.Format("2006-01-02")).Scan(&reqs, &tok, &cost); err != nil {
			t.Fatalf("query quota %s: %v", scope, err)
		}
		if reqs != wantReqs || tok != wantTok || math.Abs(cost-wantCost) > 1e-9 {
			t.Fatalf("quota(%s) = (reqs=%d tok=%d cost=%f), want (%d %d %f)", scope, reqs, tok, cost, wantReqs, wantTok, wantCost)
		}
	}
	checkQuota("user:"+s1ID, 1, 140, 0.012)
	checkQuota("user:"+s2ID, 1, 100, 0.008)
	checkQuota("global:student", 2, 240, 0.020)
}
