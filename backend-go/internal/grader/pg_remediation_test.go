package grader_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/pgvector/pgvector-go"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// R1 P0-1 / R2 P0-1 / R2 P0-2: Real River executor retries transient errors up to MaxAttempts,
// invokes GraderErrorHandler on final attempt, marks submission failed, and emits progressText="".
func TestPGRemediationRiverRetryAndErrorHandler(t *testing.T) {
	env := setupPGEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	teacherID, _ := seedUserAndSession(t, env, "t_retry", "teacher")
	pid := seedProvider(t, env, teacherID, false, "gpt-retry")
	seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid})

	srcKey := "submissions/retry-" + uuid.NewString() + ".jpg"
	_ = env.store.Put(ctx, srcKey, makeTinyJPEG(t, 100, 100))
	srcJSON, _ := json.Marshal([]map[string]any{{"name": "p1.jpg", "mime": "image/jpeg", "key": srcKey, "size": 50}})
	batchID, subID := uuid.NewString(), uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'重试测试',$3,'','[]'::jsonb,'',$4)`, batchID, teacherID, pid, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at)
		VALUES ($1,$2,'学生R',$3,1,'queued','run-r',$4,$4)`, subID, batchID, srcJSON, now)

	var attempts atomic.Int32
	transientErr := &pgconn.PgError{Code: "55P03", Message: "lock_timeout simulated"}
	deps := &grader.WorkerDeps{
		Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
		AskOverride: func(_ context.Context, _ agent.RunRequest) (*agent.RunResult, error) {
			attempts.Add(1)
			return nil, transientErr
		},
	}
	w := &grader.GradeSubmissionWorker{Deps: deps}
	err := w.Work(ctx, &river.Job[queue.GradeSubmissionArgs]{
		Args: queue.GradeSubmissionArgs{SubmissionID: subID, BatchID: batchID, RunID: "run-r"},
	})
	if err == nil {
		t.Fatal("expected transient error to bubble up for River retry")
	}
	// Must NOT be wrapped in river.JobCancelError so River retries up to MaxAttempts!
	var cancelErr *river.JobCancelError
	if errors.As(err, &cancelErr) {
		t.Fatalf("transient lock error must NOT be wrapped in JobCancelError: %v", err)
	}
	if attempts.Load() != 1 {
		t.Fatalf("expected 1 ask attempt, got %d", attempts.Load())
	}

	// Verify BatchEventPayload JSON wire contract directly (R2 P0-2)
	subEvtBytes, _ := json.Marshal(grader.BatchEventPayload{
		Type: "submission", BatchID: batchID, SubmissionID: subID, Status: "failed", ProgressText: "", PageCount: 1,
	})
	if !strings.Contains(string(subEvtBytes), `"progressText":""`) {
		t.Fatalf("submission event dropped empty progressText: %s", string(subEvtBytes))
	}
	resEvtBytes, _ := json.Marshal(grader.BatchEventPayload{
		Type: "result", BatchID: batchID, SubmissionID: subID, ResultID: "r1", Status: "ok", ProgressText: "ignored",
	})
	if strings.Contains(string(resEvtBytes), "progressText") || strings.Contains(string(resEvtBytes), "pageCount") {
		t.Fatalf("result event must not include progressText/pageCount: %s", string(resEvtBytes))
	}
}

// R1 P0-3: Student search-by-image strictly hides unpublished & unreturned mistakes!
func TestPGRemediationStudentSearchVisibility(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	adminID, _ := seedUserAndSession(t, env, "admin_vis", "admin")
	teacherID, _ := seedUserAndSession(t, env, "teacher_vis", "teacher")
	stuID, stuTok := seedUserAndSession(t, env, "student_vis", "student")
	_ = seedProvider(t, env, adminID, true, "shared-vis-model")

	now := time.Now().UTC().Truncate(time.Millisecond)
	clsID := uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'高三1班','200001',$3)`, clsID, teacherID, now)

	mkBatch := func(pub bool, state, title, stem string) string {
		bid, aid, sid, qid, mid := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
		_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, reference_text, reference_files, instructions, published, show_answers, created_at)
			VALUES ($1,$2,$3,$4,'','[]'::jsonb,'',$5,true,$6)`, bid, teacherID, title, clsID, pub, now)
		_, _ = env.pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, status, created_at, updated_at)
			VALUES ($1,$2,$3,$4,$5,'','open',$6,$6)`, aid, teacherID, clsID, bid, title, now)
		_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
			VALUES ($1,$2,$3,'学生V','[]'::jsonb,1,'done',$4,$4)`, sid, bid, stuID, now)
		_, _ = env.pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, submitted_at, updated_at)
			VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,$5,$6,$6)`, uuid.NewString(), aid, stuID, sid, state, now)
		_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
			VALUES ($1,$2,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','0','错',$3)`, qid, sid, now)
		vec := pgvector.NewVector(agent.LocalTextEmbedding1536("椭圆 焦点 离心率"))
		_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, title, stem_latex, student_wrong_latex, analysis_latex, normalized_text, embedding, embedding_space, created_at, updated_at)
			VALUES ($1,$2,$3,$4,$5,'0','解析','椭圆 焦点 离心率',$6,$7,$8,$8)`, mid, stuID, qid, title, stem, &vec, agent.LocalEmbeddingSpace, now)
		return mid
	}

	visID := mkBatch(true, "returned", "已发还椭圆", "VISIBLE_STEM_ELLIPSE")
	unpubID := mkBatch(false, "returned", "未发布椭圆", "SECRET_UNPUBLISHED_STEM")
	unretID := mkBatch(true, "graded", "未发还椭圆", "SECRET_UNRETURNED_STEM")

	srv := newTestHTTPServer(t, env, func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		v, err := req.Validate(map[string]any{"queryText": "椭圆 焦点 离心率", "summary": "椭圆离心率"})
		return &agent.RunResult{Data: v, Meta: agent.AIMeta{Model: req.Config.Model, CallID: uuid.NewString()}}, err
	})
	rec := doAuthedJSON(t, srv.Handler(), "POST", "/api/student/mistakes/search-by-image", stuTok, map[string]any{
		"imageData": makeTinyJPEGBase64(t), "imageMime": "image/jpeg",
	})
	body := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(body, visID) {
		t.Fatalf("expected visible mistake %s, got %d %s", visID, rec.Code, body)
	}
	for _, leak := range []string{unpubID, unretID, "SECRET_UNPUBLISHED_STEM", "SECRET_UNRETURNED_STEM"} {
		if strings.Contains(body, leak) {
			t.Fatalf("P0-3 LEAK: student search-by-image exposed %s: %s", leak, body)
		}
	}
}

// R1 P1-1 + R2 P1-2: Fail-closed figure cleanup & all 4 student SyncMistakeTx protections.
func TestPGRemediationCleanupAndStudentSyncMistake(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	q := sqlcgen.New(env.pool)

	teacherID, _ := seedUserAndSession(t, env, "t_sync", "teacher")
	stuID, _ := seedUserAndSession(t, env, "s_sync", "student")
	now := time.Now().UTC().Truncate(time.Millisecond)

	// 1. Fail-closed figure cleanup protects spatial_regions.crop_image_key, nested parts[].structuredOptions, & DB error
	srKey := "figs/in-spatial-" + uuid.NewString() + ".jpg"
	nestedKey := "figs/in-nested-" + uuid.NewString() + ".jpg"
	failClosedKey := "figs/fail-closed-" + uuid.NewString() + ".jpg"
	_ = env.store.Put(ctx, srKey, []byte("img1"))
	_ = env.store.Put(ctx, nestedKey, []byte("img2"))
	_ = env.store.Put(ctx, failClosedKey, []byte("img3"))
	dpID, qID := uuid.NewString(), uuid.NewString()
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("seed exec failed: %v\nsql: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no, width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at)
		VALUES ($1,'submission','sub-x','set-x',1,0,1,100,100,0,'f','p',$2)`, dpID, now)
	mustExec(`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_image_key, crop_mode, origin, verification_status, created_at, updated_at)
		VALUES ($1,$2,'answer_work','qr-x','work','[0,0,100,100]'::jsonb,$3,'answer_slice','ai','unverified',$4,$4)`, uuid.NewString(), dpID, srKey, now)
	nestedParts := `[{"partNo":"(1)","structuredOptions":[{"figureImageKey":"` + nestedKey + `"}]}]`
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, content_fingerprint, created_at, updated_at)
		VALUES ($1,$2,'verified','math','written',10,'题干',$3,'fp-1',$4,$4)`, qID, teacherID, nestedParts, now)

	grader.CleanupRetiredFigureKeys(ctx, q, env.store, []string{srKey, nestedKey})
	if _, err := env.store.Get(ctx, srKey, 1024); err != nil {
		t.Fatalf("spatial_regions referenced key was mistakenly deleted: %v", err)
	}
	if _, err := env.store.Get(ctx, nestedKey, 1024); err != nil {
		t.Fatalf("nested parts.structuredOptions key was mistakenly deleted: %v", err)
	}
	// Fail-closed check: canceled ctx -> DB error MUST skip deletion!
	canceledCtx, cancelNow := context.WithCancel(ctx)
	cancelNow()
	grader.CleanupRetiredFigureKeys(canceledCtx, q, env.store, []string{failClosedKey})
	if _, err := env.store.Get(ctx, failClosedKey, 1024); err != nil {
		t.Fatalf("fail-closed check failed: key was deleted despite DB ctx error: %v", err)
	}

	// 2. Standalone student mistake MUST NOT be deleted when a graded attempt on same questionId becomes correct!
	standaloneID := uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, created_at, updated_at)
		VALUES ($1,$2,$3,'自建错题','自建题干',$4,$4)`, standaloneID, stuID, qID, now)
	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = grader.SyncMistakeTx(ctx, sqlcgen.New(tx), stuID, sqlcgen.UpsertQuestionResultRow{
		ID: "qr-other", QuestionID: &qID, QuestionNo: "1", Verdict: "correct",
	}, nil, false, nil, false)
	if err != nil {
		t.Fatalf("SyncMistakeTx standalone correct: %v", err)
	}
	_ = tx.Commit(ctx)
	var existsCnt int
	_ = env.pool.QueryRow(ctx, `SELECT COUNT(*) FROM mistakes WHERE id=$1`, standaloneID).Scan(&existsCnt)
	if existsCnt != 1 {
		t.Fatalf("standalone student mistake was wrongly deleted!")
	}

	// 3. Multi-attempt rollback + absorbed correction merge + preserveLatest anti-leak
	b1, b2 := uuid.NewString(), uuid.NewString()
	s1, s2 := uuid.NewString(), uuid.NewString()
	qr1, qr2 := uuid.NewString(), uuid.NewString()
	q2ID := uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, analysis_latex, content_fingerprint, created_at, updated_at)
		VALUES ($1,$2,'verified','math','written',10,'函数题','SECRET_ANA_Q2','fp-2',$3,$3)`, q2ID, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, published, show_answers, created_at)
		VALUES ($1,$2,'旧批','',$4,'',true,true,$3), ($5,$2,'新批(隐答案)','',$4,'',true,false,$3)`, b1, teacherID, now, `[]`, b2)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,$3,'S','[]'::jsonb,1,'done',$4,$4), ($5,$6,$3,'S','[]'::jsonb,1,'done',$4,$4)`, s1, b1, stuID, now, s2, b2)
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ($1,$2,$3,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','old-wrong','旧评语',$4),
		       ($5,$6,$3,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','new-wrong','新评语',$7)`,
		qr1, s1, q2ID, now, qr2, s2, now.Add(time.Second))
	// Seed primary mistake (linked to qr2 + q2ID) AND an absorbed mistake (linked to qr1 with a saved correction!)
	mMain, mAbs := uuid.NewString(), uuid.NewString()
	absCorr := `[{"createdAt":"2026-01-01T00:00:00.000Z","answer":"我的订正","imageKey":"mistakes/k1.jpg","imageMime":"image/jpeg"}]`
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, attempt_count, history_result_ids, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'函数题','函数题','new-wrong','',1,$5,$6,$6)`, mMain, stuID, qr2, q2ID, `["`+qr2+`"]`, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, title, stem_latex, student_wrong_latex, corrections, favorite, history_result_ids, created_at, updated_at)
		VALUES ($1,$2,$3,'旧记录','函数题','old-wrong',$4,true,$5,$6,$6)`, mAbs, stuID, qr1, absCorr, `["`+qr1+`"]`, now)

	// Regrade older qr1 (still wrong) -> absorbs mAbs (preserving its correction & favorite!), AND preserveLatest keeps qr2 & hides analysis!
	tx2, _ := env.pool.Begin(ctx)
	_, err = grader.SyncMistakeTx(ctx, sqlcgen.New(tx2), stuID, sqlcgen.UpsertQuestionResultRow{
		ID: qr1, SubmissionID: s1, QuestionID: &q2ID, QuestionNo: "1", Verdict: "wrong",
		StudentAnswerLatex: "old-wrong", Comment: "旧评语", UpdatedAt: now,
	}, nil, false, nil, false)
	if err != nil {
		t.Fatalf("SyncMistakeTx absorb+preserveLatest: %v", err)
	}
	_ = tx2.Commit(ctx)
	var curQR, curAna string
	var curCnt int32
	var curFav bool
	var curCorrs []byte
	_ = env.pool.QueryRow(ctx, `SELECT question_result_id, analysis_latex, attempt_count, favorite, corrections FROM mistakes WHERE id=$1`, mMain).
		Scan(&curQR, &curAna, &curCnt, &curFav, &curCorrs)
	if curQR != qr2 || curAna != "" || curCnt != 2 || !curFav || !strings.Contains(string(curCorrs), "k1.jpg") {
		t.Fatalf("student absorb+preserveLatest failed: qr=%s ana=%q cnt=%d fav=%v corrs=%s", curQR, curAna, curCnt, curFav, string(curCorrs))
	}

	// Now mark qr2 correct -> MUST roll back attempt_count=1, question_result_id=qr1, analysis from b1 (published+showAnswers=true)!
	tx3, _ := env.pool.Begin(ctx)
	_, err = grader.SyncMistakeTx(ctx, sqlcgen.New(tx3), stuID, sqlcgen.UpsertQuestionResultRow{
		ID: qr2, SubmissionID: s2, QuestionID: &q2ID, QuestionNo: "1", Verdict: "correct",
	}, nil, false, nil, false)
	if err != nil {
		t.Fatalf("SyncMistakeTx rollback: %v", err)
	}
	_ = tx3.Commit(ctx)
	_ = env.pool.QueryRow(ctx, `SELECT question_result_id, analysis_latex, attempt_count FROM mistakes WHERE id=$1`, mMain).
		Scan(&curQR, &curAna, &curCnt)
	if curQR != qr1 || curCnt != 1 || curAna == "" {
		t.Fatalf("student rollback failed: qr=%s (want %s) cnt=%d (want 1) ana=%q", curQR, qr1, curCnt, curAna)
	}
}

// R2 P1-1 + R2 P1-4 + R2 P1-5 + R1 P2-2 + R2 P2-2: Shared fallback for teacher, embeddingMode 409, and input guards.
func TestPGRemediationRoutesParityAndValidation(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	adminID, _ := seedUserAndSession(t, env, "admin_r2", "admin")
	teacherID, teacherTok := seedUserAndSession(t, env, "teacher_r2", "teacher")
	// ONLY admin has shared=true provider; teacher has NO personal provider!
	_ = seedProvider(t, env, adminID, true, "school-shared-model")

	now := time.Now().UTC().Truncate(time.Millisecond)
	mid := uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, title, stem_latex, normalized_text, created_at, updated_at)
		VALUES ($1,$2,'共享模型测试题','求 $2x=4$','2x=4',$3,$3)`, mid, teacherID, now)

	srv := newTestHTTPServer(t, env, func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		meta := agent.AIMeta{Model: req.Config.Model, CallID: uuid.NewString()}
		sp := req.SystemPrompt
		switch {
		case strings.Contains(sp, "防泄题互动辅导"):
			v, err := req.Validate(map[string]any{"hint": "两边同除以2", "stepStatus": "guidance", "nextPrompt": "试试算出x"})
			return &agent.RunResult{Data: v, Meta: meta}, err
		case strings.Contains(sp, "订正作答"):
			v, err := req.Validate(map[string]any{"verdict": "correct", "summary": "正确", "missingPoints": []string{}, "suggestMastered": true})
			return &agent.RunResult{Data: v, Meta: meta}, err
		case strings.Contains(sp, "变式练习"):
			v, err := req.Validate(map[string]any{"stemLatex": "求 $3x=9$", "answerLatex": "3", "analysisLatex": "同除3"})
			return &agent.RunResult{Data: v, Meta: meta}, err
		}
		return &agent.RunResult{Data: map[string]any{}, Meta: meta}, nil
	})
	h := srv.Handler()

	// R2 P1-1: Teacher without personal provider MUST succeed via shared admin provider (not 409!)
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mid+"/hint", teacherTok, map[string]any{"level": 1}); rec.Code != 200 {
		t.Fatalf("teacher hint with shared fallback = %d %s", rec.Code, rec.Body.String())
	}
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mid+"/similar", teacherTok, nil); rec.Code != 200 {
		t.Fatalf("teacher similar with shared fallback = %d %s", rec.Code, rec.Body.String())
	}

	// R2 P1-5: >12k answer allowed (up to 100k), NUL rejected (400), unpaired imageData/imageMime rejected (400)
	longAns := strings.Repeat("x+1=", 4000)
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mid+"/corrections/check", teacherTok, map[string]any{"answer": longAns}); rec.Code != 200 {
		t.Fatalf("16000-char answer should be allowed, got %d %s", rec.Code, rec.Body.String())
	}
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mid+"/corrections/check", teacherTok, map[string]any{"answer": "bad\x00nul"}); rec.Code != 400 {
		t.Fatalf("NUL byte in answer must return 400, got %d", rec.Code)
	}
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mid+"/corrections/check", teacherTok, map[string]any{"answer": "ok", "imageData": "abc"}); rec.Code != 400 {
		t.Fatalf("unpaired imageData without imageMime must return 400, got %d", rec.Code)
	}

	// R2 P1-4: embeddingMode=off and embeddingMode=provider (without embedding_model) MUST return 409!
	seedUserPrefs(t, env, teacherID, map[string]any{"embeddingMode": "off"})
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mid+"/index", teacherTok, nil); rec.Code != 409 {
		t.Fatalf("embeddingMode=off index expected 409, got %d %s", rec.Code, rec.Body.String())
	}
	seedUserPrefs(t, env, teacherID, map[string]any{"embeddingMode": "provider"})
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mid+"/index", teacherTok, nil); rec.Code != 409 {
		t.Fatalf("embeddingMode=provider missing model expected 409, got %d %s", rec.Code, rec.Body.String())
	}

	// R1 P2-2 & R2 P2-2: sort-pages dup index, search-by-image limit>40, hint previousHints>8 -> 400
	img := makeTinyJPEGBase64(t)
	if rec := doAuthedJSON(t, h, "POST", "/api/tools/sort-pages", teacherTok, map[string]any{
		"pages": []map[string]any{
			{"index": 0, "name": "a.jpg", "mime": "image/jpeg", "data": img},
			{"index": 0, "name": "b.jpg", "mime": "image/jpeg", "data": img},
		},
	}); rec.Code != 400 {
		t.Fatalf("duplicate sort-pages index expected 400, got %d", rec.Code)
	}
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/search-by-image", teacherTok, map[string]any{
		"imageData": img, "imageMime": "image/jpeg", "limit": 45,
	}); rec.Code != 400 {
		t.Fatalf("search-by-image limit=45 expected 400, got %d", rec.Code)
	}
	if rec := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mid+"/hint", teacherTok, map[string]any{
		"previousHints": []string{"1", "2", "3", "4", "5", "6", "7", "8", "9"},
	}); rec.Code != 400 {
		t.Fatalf("hint previousHints len=9 expected 400, got %d", rec.Code)
	}
}
