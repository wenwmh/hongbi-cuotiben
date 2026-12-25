package grader_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func TestPGStudentM3ARoutesIsolationAndAntiLeak(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	adminID, _ := seedUserAndSession(t, env, "admin_s1", "admin")
	teacherID, _ := seedUserAndSession(t, env, "teacher_s1", "teacher")
	stuAID, stuATok := seedUserAndSession(t, env, "student_a", "student")
	stuBID, stuBTok := seedUserAndSession(t, env, "student_b", "student")

	// Only admin has a shared provider -> student endpoints MUST fall back to shared admin provider!
	_ = seedProvider(t, env, adminID, true, "shared-admin-model")

	now := time.Now().UTC().Truncate(time.Millisecond)
	clsID := uuid.NewString()
	paperID, pqID := uuid.NewString(), uuid.NewString()
	batchHiddenID, batchUnretID := uuid.NewString(), uuid.NewString()
	asgnHiddenID, asgnUnretID := uuid.NewString(), uuid.NewString()
	subAID, subUnretID, subBID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	qrAID, qrUnretID, qrBID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	mistakeAID, mistakeUnretID, mistakeBID := uuid.NewString(), uuid.NewString(), uuid.NewString()

	_, _ = env.pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'高二3班','100003',$3)`, clsID, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,'三角函数卷','math','[]'::jsonb,'[]'::jsonb,1,'done',$3,$3)`, paperID, teacherID, now)
	partsJSON := `[{"label":"(1)","maxScore":5,"answerLatex":"SECRET_PART_ANSWER","analysisLatex":"SECRET_PART_ANALYSIS","rubric":[{"id":"r1","step":"secret","points":5}]}]`
	if _, err := env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, normalized_text, created_at, updated_at)
		VALUES ($1,$2,'verified','math','written',10,'求 $\sin 30^\circ$ 的值',$3,'SECRET_ANS','SECRET_ANALYSIS','三角函数 sin 30',$4,$4)`,
		pqID, teacherID, partsJSON, now); err != nil {
		t.Fatalf("seed question: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$1,$3,0,'1',10,$4,$4)`,
		pqID, paperID, teacherID, now); err != nil {
		t.Fatalf("seed paper_item: %v", err)
	}

	// Batch 1: published=true, show_answers=false, returned -> student A can access, but answers MUST be masked!
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, reference_text, reference_files, instructions, published, show_answers, created_at)
		VALUES ($1,$2,'隐藏答案卷',$3,$4,'','[]'::jsonb,'',true,false,$5)`, batchHiddenID, teacherID, clsID, paperID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, status, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'隐藏答案作业','','open',$5,$5)`, asgnHiddenID, teacherID, clsID, batchHiddenID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,$3,'学生A','[]'::jsonb,1,'done',$4,$4)`, subAID, batchHiddenID, stuAID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, submitted_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned',$5,$5)`, uuid.NewString(), asgnHiddenID, stuAID, subAID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ($1,$2,$3,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','1','SECRET_COMMENT',$4)`, qrAID, subAID, pqID, now)

	// Batch 2: published=true, state='graded' (NOT returned) -> student A MUST get 403!
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, reference_text, reference_files, instructions, published, show_answers, created_at)
		VALUES ($1,$2,'未发还卷',$3,$4,'','[]'::jsonb,'',true,true,$5)`, batchUnretID, teacherID, clsID, paperID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, status, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'未发还作业','','open',$5,$5)`, asgnUnretID, teacherID, clsID, batchUnretID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,$3,'学生A','[]'::jsonb,1,'done',$4,$4)`, subUnretID, batchUnretID, stuAID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, submitted_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'graded',$5,$5)`, uuid.NewString(), asgnUnretID, stuAID, subUnretID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ($1,$2,$3,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','0','未发还评语',$4)`, qrUnretID, subUnretID, pqID, now)

	// Student B mistake in Batch 1
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,$3,'学生B','[]'::jsonb,1,'done',$4,$4)`, subBID, batchHiddenID, stuBID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ($1,$2,$3,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','2','学生B评语',$4)`, qrBID, subBID, pqID, now)

	vec := agent.LocalTextEmbedding1536("三角函数 sin 30")
	pv := pgvector.NewVector(vec)
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, title, stem_latex, student_wrong_latex, analysis_latex, normalized_text, embedding, embedding_space, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'三角函数A','求 $\sin 30^\circ$','1','SECRET_MISTAKE_ANALYSIS','三角函数 sin 30',$5,$6,$7,$7)`,
		mistakeAID, stuAID, qrAID, pqID, &pv, agent.LocalEmbeddingSpace, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, title, stem_latex, student_wrong_latex, analysis_latex, normalized_text, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'未发还错题','求 $\sin 30^\circ$','0','SECRET_UNRET','三角函数 sin 30',$5,$5)`,
		mistakeUnretID, stuAID, qrUnretID, pqID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, title, stem_latex, student_wrong_latex, analysis_latex, normalized_text, embedding, embedding_space, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'三角函数B','求 $\sin 30^\circ$','2','SECRET_B','三角函数 sin 30',$5,$6,$7,$7)`,
		mistakeBID, stuBID, qrBID, pqID, &pv, agent.LocalEmbeddingSpace, now)

	var lastSystemPrompt string
	askStub := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		lastSystemPrompt = req.SystemPrompt
		meta := agent.AIMeta{Model: req.Config.Model, CallID: uuid.NewString(), InputTokens: 10, OutputTokens: 10}
		if strings.Contains(req.SystemPrompt, "拍照搜题助手") {
			v, err := req.Validate(map[string]any{"queryText": "三角函数 sin 30", "summary": "三角函数求值"})
			return &agent.RunResult{Data: v, Meta: meta}, err
		}
		v, err := req.Validate(map[string]any{"verdict": "correct", "summary": "思路正确", "missingPoints": []string{}, "suggestMastered": true})
		return &agent.RunResult{Data: v, Meta: meta}, err
	}

	srv := newTestHTTPServer(t, env, askStub)
	h := srv.Handler()
	imgB64 := makeTinyJPEGBase64(t)

	// Route #9: POST /api/student/mistakes/search-by-image -> ONLY returns stuA's mistake, NEVER stuB's, and masks SECRET answers!
	rec := doAuthedJSON(t, h, "POST", "/api/student/mistakes/search-by-image", stuATok, map[string]any{
		"imageData": imgB64, "imageMime": "image/jpeg", "limit": 10,
	})
	body := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(body, mistakeAID) {
		t.Fatalf("student search-by-image = %d %s", rec.Code, body)
	}
	if strings.Contains(body, mistakeBID) {
		t.Fatalf("cross-student leak: student A search returned student B mistake: %s", body)
	}
	for _, secret := range []string{"SECRET_MISTAKE_ANALYSIS", "SECRET_ANALYSIS", "SECRET_PART_ANSWER", "SECRET_PART_ANALYSIS"} {
		if strings.Contains(body, secret) {
			t.Fatalf("anti-leak failed: response leaked %s: %s", secret, body)
		}
	}

	// Route #10: POST /api/student/mistakes/:id/corrections/check
	// 10a: Cross-student isolation -> student B trying to check student A's mistake MUST return 403
	rec403 := doAuthedJSON(t, h, "POST", "/api/student/mistakes/"+mistakeAID+"/corrections/check", stuBTok, map[string]any{
		"answer": "1/2",
	})
	if rec403.Code != 403 {
		t.Fatalf("cross-student check expected 403, got %d %s", rec403.Code, rec403.Body.String())
	}

	// 10b: Unreturned assignment mistake -> MUST return 403
	recUnret := doAuthedJSON(t, h, "POST", "/api/student/mistakes/"+mistakeUnretID+"/corrections/check", stuATok, map[string]any{
		"answer": "1/2",
	})
	if recUnret.Code != 403 {
		t.Fatalf("unreturned mistake check expected 403, got %d %s", recUnret.Code, recUnret.Body.String())
	}

	// 10c: Valid returned mistake with showAnswers=false -> uses shared admin provider, hides reference answer in prompt, masks response!
	recOK := doAuthedJSON(t, h, "POST", "/api/student/mistakes/"+mistakeAID+"/corrections/check", stuATok, map[string]any{
		"answer": "1/2",
	})
	if recOK.Code != 200 {
		t.Fatalf("student correction check = %d %s", recOK.Code, recOK.Body.String())
	}
	if strings.Contains(lastSystemPrompt, "SECRET_MISTAKE_ANALYSIS") || !strings.Contains(lastSystemPrompt, "切勿直接复述参考解析") {
		t.Fatalf("hideReferenceAnswer prompt guard failed: %s", lastSystemPrompt)
	}
	if strings.Contains(recOK.Body.String(), "SECRET_MISTAKE_ANALYSIS") || strings.Contains(recOK.Body.String(), "SECRET_PART_ANSWER") {
		t.Fatalf("student correction response leaked answer: %s", recOK.Body.String())
	}
	var parsed struct {
		Review struct {
			Model string `json:"model"`
		} `json:"review"`
	}
	_ = json.Unmarshal(recOK.Body.Bytes(), &parsed)
	if parsed.Review.Model != "shared-admin-model" {
		t.Fatalf("expected shared admin fallback model, got %q", parsed.Review.Model)
	}
}

func TestM3ARouteRegistrationCoverage(t *testing.T) {
	env := setupPGEnv(t)
	// Boot full server with global route modules (which includes init() -> MountM3ARoutes)
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:  env.cfg,
		Pool:    env.pool,
		Box:     env.box,
		Storage: env.store,
		PyTools: env.pyClient,
	})
	if err != nil {
		t.Fatalf("httpx.NewServer: %v", err)
	}
	h := srv.Handler()
	routes := []string{
		"/api/tools/sort-pages",
		"/api/batches/test-batch-1/summary",
		"/api/mistakes/search",
		"/api/mistakes/search-by-image",
		"/api/mistakes/test-m-1/index",
		"/api/mistakes/test-m-1/corrections/check",
		"/api/mistakes/test-m-1/hint",
		"/api/mistakes/test-m-1/similar",
		"/api/student/mistakes/search-by-image",
		"/api/student/mistakes/test-m-1/corrections/check",
	}
	for _, path := range routes {
		rec := doAuthedJSON(t, h, "POST", path, "", map[string]any{})
		// Unauthenticated request to a mounted route MUST return 401 (never 404 or 405!)
		if rec.Code != 401 {
			t.Errorf("POST %s returned %d (want 401 mounted auth-protected): %s", path, rec.Code, rec.Body.String())
		}
	}
}

func TestPGMistakeIndex409Conflict(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	teacherID, teacherTok := seedUserAndSession(t, env, "teacher_idx409", "teacher")
	mistakeID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	_, err := env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, title, stem_latex, student_wrong_latex, analysis_latex, normalized_text, created_at, updated_at)
		VALUES ($1,$2,'并发冲突题','原题干 $x+1=2$','0','x=1','x+1=2',$3,$3)`, mistakeID, teacherID, now)
	if err != nil {
		t.Fatalf("insert mistake: %v", err)
	}

	// Simulate concurrent edit to mistakes.updated_at while /embed/local is in-flight
	embedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/embed/local" {
			_, _ = env.pool.Exec(ctx, `UPDATE mistakes SET stem_latex='已并发修改的题干', updated_at=$2 WHERE id=$1`,
				mistakeID, now.Add(5*time.Second))
			vec := make([]float64, 16)
			vec[0] = 1
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"embedding": vec, "engine": "local-test"})
			return
		}
		http.NotFound(w, r)
	}))
	defer embedSrv.Close()

	pyCli, err := pytools.NewClient(pytools.Config{BaseURL: embedSrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	defer pyCli.Close()
	env.pyClient = pyCli
	env.cfg.PyToolsURL = embedSrv.URL

	srv := newTestHTTPServer(t, env, nil)
	rec := doAuthedJSON(t, srv.Handler(), "POST", "/api/mistakes/"+mistakeID+"/index", teacherTok, nil)
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), "错题已更新，请重新索引") {
		t.Fatalf("expected 409 conflict on concurrent mistake update, got %d %s", rec.Code, rec.Body.String())
	}
}
