package grader_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pgvector/pgvector-go"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestWave3_UnverifiedAIPartsIsolation_And_WorkerStudentMistakeSyncPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	adminID, _ := seedUserAndSession(t, env, "adm_w3_grader", "admin")
	teacherID, _ := seedUserAndSession(t, env, "t_w3_grader", "teacher")
	stuOffID, stuOffTok := seedUserAndSession(t, env, "s_w3_offline", "student")
	stuOnID, _ := seedUserAndSession(t, env, "s_w3_online", "student")

	_ = seedProvider(t, env, adminID, true, "shared-w3-model")
	pid := seedProvider(t, env, teacherID, false, "gpt-w3-grader")
	seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid, "embeddingMode": "local"})

	srcKey := "uploads/w3-sub-p1.jpg"
	_ = env.store.Put(ctx, srcKey, makeTinyJPEG(t, 200, 200))

	// --- Part 1 (1210-P0-2): candidate + answer_source='none' composite parts MUST strip analysisLatex & answerLatex on student search/correction views even when showAnswers=true ---
	clsID := uuid.NewString()
	paperCand, qCand := uuid.NewString(), uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'高三实验班','330011',$3)`, clsID, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,$4), ($5,$2,$6,$4)`,
		uuid.NewString(), clsID, stuOffID, now, uuid.NewString(), stuOnID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'候选题复合卷','数学','[]'::jsonb,'[]'::jsonb,1,'done','draft',$3,$3)`, paperCand, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}
	candParts := `[{"id":"p1","partNo":"(1)","stemLatex":"求证单调性","maxScore":5,"answerLatex":"CAND_NONE_PART_ANS_SECRET","analysisLatex":"CAND_NONE_PART_ANAL_SECRET","rubric":[{"id":"r1","step":"求导","points":5}]}]`
	_, err = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, normalized_text, content_fingerprint, created_at, updated_at)
		VALUES ($1,$2,'candidate','数学','written',10,'已知函数 $g(x)=e^x-x$',$3,'CAND_TOP_ANS','CAND_NONE_TOP_ANAL_SECRET','none','已知函数 g(x)=e^x-x','fp-cand-w3',$4,$4)`,
		qCand, teacherID, candParts, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$1,$3,0,'1',10,$4,$4)`, qCand, paperCand, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}

	bCand, subCand, qrCand, misCand := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, provider_id, published, show_answers, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'候选复合发布批',$3,$4,$5,true,true,'','[]'::jsonb,'',$6)`, bCand, teacherID, clsID, paperCand, pid, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,$3,'离线生',$4::jsonb,1,'done',$5,$5)`,
		subCand, bCand, stuOffID, `[{"key":"`+srcKey+`","name":"p1.jpg","mime":"image/jpeg","size":512}]`, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ($1,$2,$3,$3,$3,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','g(x)<0',$4)`, qrCand, subCand, qCand, now)
	pv := pgvector.NewVector(agent.LocalTextEmbedding1536("已知函数 g(x)=e^x-x"))
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, normalized_text, embedding, embedding_space, created_at, updated_at)
		VALUES ($1,$2,$3,$4,$4,$5::jsonb,'第 1 题','已知函数 $g(x)=e^x-x$','g(x)<0','STALE_CACHED_ANAL_SECRET','已知函数 g(x)=e^x-x',$6,$7,$8,$8)`,
		misCand, stuOffID, qrCand, qCand, `["`+qrCand+`"]`, &pv, agent.LocalEmbeddingSpace, now)

	askStub := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		meta := agent.AIMeta{Model: req.Config.Model, CallID: uuid.NewString(), InputTokens: 10, OutputTokens: 10}
		if strings.Contains(req.SystemPrompt, "拍照搜题助手") {
			v, verr := req.Validate(map[string]any{"queryText": "已知函数 g(x)=e^x-x", "summary": "导数单调性"})
			return &agent.RunResult{Data: v, Meta: meta}, verr
		}
		v, verr := req.Validate(map[string]any{"verdict": "partial", "summary": "需补充求导符号判断", "missingPoints": []string{"导数正负"}, "suggestMastered": false})
		return &agent.RunResult{Data: v, Meta: meta}, verr
	}
	srv := newTestHTTPServer(t, env, askStub)
	h := srv.Handler()
	imgB64 := makeTinyJPEGBase64(t)

	recSearch := doAuthedJSON(t, h, "POST", "/api/student/mistakes/search-by-image", stuOffTok, map[string]any{
		"imageData": imgB64, "imageMime": "image/jpeg", "limit": 5,
	})
	if recSearch.Code != 200 || !strings.Contains(recSearch.Body.String(), misCand) {
		t.Fatalf("search-by-image failed: %d %s", recSearch.Code, recSearch.Body.String())
	}
	for _, secret := range []string{"CAND_NONE_TOP_ANAL_SECRET", "CAND_NONE_PART_ANS_SECRET", "CAND_NONE_PART_ANAL_SECRET", "STALE_CACHED_ANAL_SECRET"} {
		if strings.Contains(recSearch.Body.String(), secret) {
			t.Fatalf("search-by-image leaked unverified AI %s despite candidate+none: %s", secret, recSearch.Body.String())
		}
	}

	recCorr := doAuthedJSON(t, h, "POST", "/api/student/mistakes/"+misCand+"/corrections/check", stuOffTok, map[string]any{
		"answer": "g'(x)=e^x-1",
	})
	if recCorr.Code != 200 {
		t.Fatalf("post correction check failed: %d %s", recCorr.Code, recCorr.Body.String())
	}
	for _, secret := range []string{"CAND_NONE_TOP_ANAL_SECRET", "CAND_NONE_PART_ANS_SECRET", "CAND_NONE_PART_ANAL_SECRET", "STALE_CACHED_ANAL_SECRET"} {
		if strings.Contains(recCorr.Body.String(), secret) {
			t.Fatalf("post correction response leaked unverified AI %s: %s", secret, recCorr.Body.String())
		}
	}

	// --- Part 2 (1210-P1-1): RegradeQuestionWorker & GradeSubmissionWorker sync student mistakes on published offline & returned online batches ---
	qMgr, err := queue.NewManager(ctx, env.pool, queue.Options{WorkersEnabled: false})
	if err != nil {
		t.Fatalf("queue.NewManager: %v", err)
	}
	riverClient := qMgr.Client
	paperVer, qVer1, qVer2 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'正式重批同步卷','数学','[{"key":"v.pdf","name":"v.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`, paperVer, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ($1,$3,'verified','数学','fill',5,'计算 2+3','5','加法得5','official','fp-v1',$4,$4),
		       ($2,$3,'verified','数学','fill',5,'计算 4*5','20','乘法得20','official','fp-v2',$4,$4)`, qVer1, qVer2, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$3,$1,$4,0,'1',5,$5,$5), ($2,$3,$2,$4,1,'2',5,$5,$5)`, qVer1, qVer2, paperVer, teacherID, now)

	// Case A: Returned online assignment -> Regrade Q1 wrong->correct withdraws student mistake; Regrade Q2 correct->wrong creates student mistake + enqueues index_vectors!
	bOn, asgnOn, subOn, rOn1, rOn2 := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, class_id, paper_id, provider_id, title, published, show_answers, recheck_mode, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,$3,$4,$5,'在线已发还重批同步',true,true,'off','','[]'::jsonb,'',$6)`, bOn, teacherID, clsID, paperVer, pid, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, status, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'在线发还作业','','closed',$5,$5)`, asgnOn, teacherID, clsID, bOn, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,$3,'在线生',$4::jsonb,1,'done',$5,$5)`,
		subOn, bOn, stuOnID, `[{"key":"`+srcKey+`","name":"p1.jpg","mime":"image/jpeg","size":512}]`, now)
	pageKey := grader.SubmissionPageKey(subOn, 1, "preview")
	fullKey := grader.SubmissionPageKey(subOn, 1, "full")
	_ = env.store.Put(ctx, pageKey, makeTinyJPEG(t, 200, 200))
	_ = env.store.Put(ctx, fullKey, makeTinyJPEG(t, 200, 200))
	_, _ = env.pool.Exec(ctx, `INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no, width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at)
		VALUES ($1,'submission',$2,$2,1,0,1,200,200,0,$3,$4,$5)`, uuid.NewString(), subOn, fullKey, pageKey, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, submitted_at, returned_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned',$5,$5,$5)`, uuid.NewString(), asgnOn, stuOnID, subOn, now)

	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, regrade_options, updated_at)
		VALUES ($1,$3,$4,$4,$4,0,'1',1,'[1]'::jsonb,'wrong',0,5,'regrading','5','{"requestId":"req-on-1"}'::jsonb,$6),
		       ($2,$3,$5,$5,$5,1,'2',1,'[1]'::jsonb,'correct',5,5,'regrading','18','{"requestId":"req-on-2"}'::jsonb,$6)`,
		rOn1, rOn2, subOn, qVer1, qVer2, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at)
		VALUES ($1,$2,$3,$4,$4,$5::jsonb,'第 1 题','计算 2+3','4','加法得5',$6,$6)`,
		uuid.NewString(), stuOnID, rOn1, qVer1, `["`+rOn1+`"]`, now)

	nextQNo, nextVerdict, nextScore, nextAns, nextNeedsRev := "1", "correct", 5.0, "5", false
	regradeWorker := &grader.RegradeQuestionWorker{
		Deps: &grader.WorkerDeps{
			Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir, RiverClient: riverClient,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{{
						"question_no": nextQNo, "page": 1, "pages": []int{1},
						"verdict": nextVerdict, "score": nextScore, "max_score": 5.0,
						"needs_review": nextNeedsRev, "student_answer_latex": nextAns, "comment": "重批完成",
						"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{50, 50, 300, 200}}},
					}},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-w3"}}, verr
			},
		},
	}

	if err := regradeWorker.Work(ctx, &river.Job[queue.RegradeQuestionArgs]{
		Args: queue.RegradeQuestionArgs{ResultID: rOn1, BatchID: bOn, SubmissionID: subOn, RequestID: "req-on-1"},
	}); err != nil {
		t.Fatalf("RegradeQuestionWorker rOn1: %v", err)
	}
	var cntQ1 int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1 AND question_id = $2`, stuOnID, qVer1).Scan(&cntQ1)
	if cntQ1 != 0 {
		t.Fatalf("expected student mistake for Q1 withdrawn when regraded to correct, got %d", cntQ1)
	}

	nextQNo, nextVerdict, nextScore, nextAns, nextNeedsRev = "2", "wrong", 0.0, "18", false
	if err := regradeWorker.Work(ctx, &river.Job[queue.RegradeQuestionArgs]{
		Args: queue.RegradeQuestionArgs{ResultID: rOn2, BatchID: bOn, SubmissionID: subOn, RequestID: "req-on-2"},
	}); err != nil {
		t.Fatalf("RegradeQuestionWorker rOn2: %v", err)
	}
	var stuQ2Anal string
	if err := env.pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE owner_id = $1 AND question_id = $2`, stuOnID, qVer2).Scan(&stuQ2Anal); err != nil {
		t.Fatalf("expected student mistake for Q2 created on wrong regrade: %v", err)
	}
	if stuQ2Anal != "乘法得20" {
		t.Fatalf("expected verified analysis '乘法得20' synced when showAnswers=true, got %q", stuQ2Anal)
	}
	var vecJobs int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind = 'index_vectors' AND args->>'ownerId' = $1`, stuOnID).Scan(&vecJobs)
	if vecJobs < 1 {
		t.Fatalf("expected index_vectors River job enqueued for student %s, got %d", stuOnID, vecJobs)
	}

	// Regrading Q2 again into needs_review MUST immediately quarantine/withdraw it from student mistakes!
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET status = 'regrading', regrade_options = '{"requestId":"req-on-2b"}'::jsonb WHERE id = $1`, rOn2)
	nextQNo, nextVerdict, nextScore, nextAns, nextNeedsRev = "2", "review", 0.0, "20?", true
	if err := regradeWorker.Work(ctx, &river.Job[queue.RegradeQuestionArgs]{
		Args: queue.RegradeQuestionArgs{ResultID: rOn2, BatchID: bOn, SubmissionID: subOn, RequestID: "req-on-2b"},
	}); err != nil {
		t.Fatalf("RegradeQuestionWorker rOn2 needs_review: %v", err)
	}
	var cntQ2AfterRev int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1 AND question_id = $2`, stuOnID, qVer2).Scan(&cntQ2AfterRev)
	if cntQ2AfterRev != 0 {
		t.Fatalf("expected student mistake for Q2 withdrawn when regraded to needs_review, got %d", cntQ2AfterRev)
	}

	// Case B: Published offline class-bound batch -> GradeSubmissionWorker whole-submission re-run updates student mistakes!
	bOff, subOff, rOffOld := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, class_id, paper_id, provider_id, title, published, show_answers, recheck_mode, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,$3,$4,$5,'离线已发布整卷重跑',true,false,'off','','[]'::jsonb,'',$6)`, bOff, teacherID, clsID, paperVer, pid, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at)
		VALUES ($1,$2,$3,'离线整卷生',$4::jsonb,0,'queued','run-off-w3',$5,$5)`,
		subOff, bOff, stuOffID, `[{"key":"`+srcKey+`","name":"p1.jpg","mime":"image/jpeg","size":512}]`, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ($1,$2,$3,$3,$3,0,'1',1,'[1]'::jsonb,'wrong',0,5,'ok','4',$4)`, rOffOld, subOff, qVer1, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at)
		VALUES ($1,$2,$3,$4,$4,$5::jsonb,'第 1 题','计算 2+3','4','',$6,$6)`,
		uuid.NewString(), stuOffID, rOffOld, qVer1, `["`+rOffOld+`"]`, now)

	gradeWorker := &grader.GradeSubmissionWorker{
		Deps: &grader.WorkerDeps{
			Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir, RiverClient: riverClient,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{
						{
							"question_no": "1", "page": 1, "pages": []int{1},
							"verdict": "correct", "score": 5.0, "max_score": 5.0,
							"needs_review": false, "student_answer_latex": "5", "comment": "订正后全对",
							"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{50, 50, 300, 200}}},
						},
						{
							"question_no": "2", "page": 1, "pages": []int{1},
							"verdict": "wrong", "score": 0.0, "max_score": 5.0,
							"needs_review": false, "student_answer_latex": "19", "comment": "乘法错",
							"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{50, 250, 300, 400}}},
						},
					},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-w3"}}, verr
			},
		},
	}
	if err := gradeWorker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subOff, BatchID: bOff, RunID: "run-off-w3"}); err != nil {
		t.Fatalf("GradeSubmissionWorker offline published re-run: %v", err)
	}
	var offQ1Cnt, offQ2Cnt int
	var offQ2Anal string
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1 AND question_id = $2`, stuOffID, qVer1).Scan(&offQ1Cnt)
	_ = env.pool.QueryRow(ctx, `SELECT count(*), coalesce(max(analysis_latex), '') FROM mistakes WHERE owner_id = $1 AND question_id = $2`, stuOffID, qVer2).Scan(&offQ2Cnt, &offQ2Anal)
	if offQ1Cnt != 0 || offQ2Cnt != 1 || offQ2Anal != "" {
		t.Fatalf("offline whole-sub re-run student sync mismatch: q1=%d (want 0), q2=%d (want 1), q2Anal=%q (want empty since show_answers=false)", offQ1Cnt, offQ2Cnt, offQ2Anal)
	}
}
