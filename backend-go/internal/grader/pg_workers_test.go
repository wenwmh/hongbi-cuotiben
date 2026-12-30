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
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func TestPGGradeSubmissionAndSolveAnchorWorkers(t *testing.T) {
	env := setupPGEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	teacherID, _ := seedUserAndSession(t, env, "teacher_w1", "teacher")
	studentID, _ := seedUserAndSession(t, env, "student_w1", "student")
	pid := seedProvider(t, env, teacherID, false, "gpt-test-main")
	seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid, "embeddingMode": "local"})

	// Store a source submission PDF/image file in local storage
	srcKey := "submissions/src-" + uuid.NewString() + ".jpg"
	if err := env.store.Put(ctx, srcKey, makeTinyJPEG(t, 200, 200)); err != nil {
		t.Fatalf("store.Put source: %v", err)
	}
	srcFilesJSON, _ := json.Marshal([]map[string]any{{"name": "p1.jpg", "mime": "image/jpeg", "key": srcKey, "size": 100}})

	clsID := uuid.NewString()
	batchID := uuid.NewString()
	asgnID := uuid.NewString()
	subID := uuid.NewString()
	asSubID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)

	_, err := env.pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'高一1班','100001',$3)`, clsID, teacherID, now)
	if err != nil {
		t.Fatalf("insert class: %v", err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, provider_id, reference_text, reference_files, instructions, published, show_answers, high_res, solve_before_grade, recheck_mode, created_at)
		VALUES ($1,$2,'期中联考',$3,$4,'','[]'::jsonb,'',true,true,false,true,'off',$5)`, batchID, teacherID, clsID, pid, now)
	if err != nil {
		t.Fatalf("insert batch: %v", err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, status, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'期中作业','','open',$5,$5)`, asgnID, teacherID, clsID, batchID, now)
	if err != nil {
		t.Fatalf("insert assignment: %v", err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, progress_text, grading_run_id, created_at, updated_at)
		VALUES ($1,$2,$3,'学生甲',$4,1,'queued','','run-1',$5,$5)`, subID, batchID, studentID, srcFilesJSON, now)
	if err != nil {
		t.Fatalf("insert submission: %v", err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, submitted_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'grading',$5,$5)`, asSubID, asgnID, studentID, subID, now)
	if err != nil {
		t.Fatalf("insert assignment_submission: %v", err)
	}

	notifyBus, err := queue.NewNotifyBus(env.pool, nil, queue.NotifyChannelBatchEvents)
	if err != nil {
		t.Fatalf("NewNotifyBus: %v", err)
	}
	busCtx, stopBus := context.WithCancel(ctx)
	defer stopBus()
	go func() { _ = notifyBus.Run(busCtx) }()

	// Observe batch events to verify payload <= 7500B, exact "type" field, "solving" enum, and progressText presence
	eventCh, unsub := notifyBus.Subscribe(queue.NotifyChannelBatchEvents, 64)
	defer unsub()
	var sawBatchSolving, sawBatchReady, sawSubDone atomic.Bool
	go func() {
		for n := range eventCh {
			raw := n.Payload
			if len(raw) > grader.MaxBatchNotifyBytes {
				t.Errorf("NOTIFY payload exceeded %dB: len=%d", grader.MaxBatchNotifyBytes, len(raw))
			}
			var rawMap map[string]any
			if err := json.Unmarshal([]byte(raw), &rawMap); err != nil {
				t.Errorf("invalid NOTIFY JSON: %v", err)
				continue
			}
			evType, _ := rawMap["type"].(string)
			evStatus, _ := rawMap["status"].(string)
			switch evType {
			case "batch_draft":
				if evStatus == "generating" {
					t.Errorf("batch_draft emitted invalid status 'generating' instead of 'solving': %s", raw)
				}
				if _, ok := rawMap["progressText"]; !ok {
					t.Errorf("batch_draft missing required progressText field: %s", raw)
				}
				if evStatus == "solving" {
					sawBatchSolving.Store(true)
				}
				if evStatus == "ready" {
					sawBatchReady.Store(true)
				}
			case "submission":
				if _, ok := rawMap["progressText"]; !ok {
					t.Errorf("submission event missing required progressText field: %s", raw)
				}
				if evStatus == "done" {
					sawSubDone.Store(true)
				}
			case "result":
				if _, hasPT := rawMap["progressText"]; hasPT {
					t.Errorf("result event must not include progressText: %s", raw)
				}
			}
		}
	}()
	// Brief wait so LISTEN connection is subscribed before inserting job
	time.Sleep(150 * time.Millisecond)

	var solveCalls, gradeCalls atomic.Int32
	askStub := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		if strings.Contains(req.SystemPrompt, "独立求解") {
			solveCalls.Add(1)
			raw := map[string]any{
				"questions": []map[string]any{{
					"no": "1", "kind": "written", "maxScore": 10,
					"stemLatex": "解方程 $x^2 - 4 = 0$", "answerLatex": "$x = \\pm 2$",
					"analysisLatex": "因式分解 $(x-2)(x+2)=0$",
					"rubric":        []map[string]any{{"id": "r1", "step": "分解", "points": 5}, {"id": "r2", "step": "求解", "points": 5}},
				}},
			}
			if req.Validate != nil {
				v, err := req.Validate(raw)
				if err != nil {
					return nil, err
				}
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{Model: "gpt-test-main", CallID: "c-solve", InputTokens: 50, OutputTokens: 30}}, nil
			}
			return &agent.RunResult{Data: raw}, nil
		}
		gradeCalls.Add(1)
		raw := map[string]any{
			"results": []map[string]any{{
				"question_no": "1", "page": 1, "pages": []int{1},
				"verdict": "partial", "score": 5.0, "max_score": 10.0,
				"needs_review": false, "student_answer_latex": "$x=2$",
				"wrong_excerpt_latex": "漏掉负根 $x=-2$",
				"comment":             "缺少负根，扣 5 分",
				"error_tag":           "case_miss",
				"student_steps":       []string{"(x-2)(x+2)=0", "x=2"},
				"step_scores": []map[string]any{
					{"stepId": "r1", "step": "分解", "score": 5.0, "maxScore": 5.0, "note": "正确"},
					{"stepId": "r2", "step": "求解", "score": 0.0, "maxScore": 5.0, "note": "漏负根"},
				},
				"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{100, 200, 800, 450}}},
			}},
		}
		if req.Validate != nil {
			v, err := req.Validate(raw)
			if err != nil {
				return nil, err
			}
			return &agent.RunResult{Data: v, Meta: agent.AIMeta{Model: "gpt-test-main", CallID: "c-grade", InputTokens: 80, OutputTokens: 40}}, nil
		}
		return &agent.RunResult{Data: raw}, nil
	}

	deps := &grader.WorkerDeps{
		Pool:        env.pool,
		Box:         env.box,
		Store:       env.store,
		PyTools:     env.pyClient,
		NotifyBus:   notifyBus,
		WorkDir:     env.workDir,
		AskOverride: askStub,
	}
	vecWorker := &grader.VectorIndexWorker{Pool: env.pool, Box: env.box, PyTools: env.pyClient}

	qMgr, err := queue.NewManager(ctx, env.pool, queue.Options{
		WorkersEnabled:     true,
		DefaultConcurrency: 2,
		AnchorConcurrency:  2,
		ErrorHandler:       grader.NewGraderErrorHandler(env.pool, nil),
		ExtraWorkers: func(w *river.Workers) {
			river.AddWorker(w, &grader.GradeSubmissionWorker{Deps: deps})
			river.AddWorker(w, &grader.SolveAnchorWorker{Deps: deps})
			river.AddWorker(w, &grader.RegradeQuestionWorker{Deps: deps})
			river.AddWorker(w, vecWorker)
		},
	})
	if err != nil {
		t.Fatalf("queue.NewManager: %v", err)
	}
	deps.RiverClient = qMgr.Client
	if err := qMgr.Start(ctx); err != nil {
		t.Fatalf("qMgr.Start: %v", err)
	}
	defer func() {
		sCtx, sCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer sCancel()
		_ = qMgr.Stop(sCtx)
	}()

	// Enqueue grade_submission -> triggers solve_anchor on QueueAnchor -> completes without deadlock!
	_, err = qMgr.Client.Insert(ctx, queue.GradeSubmissionArgs{SubmissionID: subID, BatchID: batchID, RunID: "run-1"}, nil)
	if err != nil {
		t.Fatalf("Insert grade_submission: %v", err)
	}

	// Poll until submission is done
	deadline := time.Now().Add(20 * time.Second)
	var subStatus string
	var subErr *string
	var totalScore, maxScore *float64
	for time.Now().Before(deadline) {
		_ = env.pool.QueryRow(ctx, `SELECT status, error, total_score, max_score FROM submissions WHERE id=$1`, subID).Scan(&subStatus, &subErr, &totalScore, &maxScore)
		if subStatus == "done" || subStatus == "failed" {
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if subStatus != "done" || totalScore == nil || *totalScore != 5 || maxScore == nil || *maxScore != 10 {
		errTxt := ""
		if subErr != nil {
			errTxt = *subErr
		}
		t.Fatalf("submission final state = %s err=%q score=%v/%v, want done 5/10", subStatus, errTxt, totalScore, maxScore)
	}
	if solveCalls.Load() != 1 || gradeCalls.Load() != 1 {
		t.Fatalf("expected 1 solve + 1 grade call, got solve=%d grade=%d", solveCalls.Load(), gradeCalls.Load())
	}

	// Verify assignment_submissions transitioned to 'graded'
	var asState string
	if err := env.pool.QueryRow(ctx, `SELECT state FROM assignment_submissions WHERE id=$1`, asSubID).Scan(&asState); err != nil || asState != "graded" {
		t.Fatalf("assignment_submission state = %q err=%v, want graded", asState, err)
	}

	// Verify document_pages, spatial_regions, and answer_slice_key written
	var docPageCount, spatialCount int
	_ = env.pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_pages WHERE owner_id=$1`, subID).Scan(&docPageCount)
	_ = env.pool.QueryRow(ctx, `SELECT COUNT(*) FROM spatial_regions`).Scan(&spatialCount)
	if docPageCount < 1 || spatialCount < 1 {
		t.Fatalf("expected document_pages>=1 & spatial_regions>=1, got %d / %d", docPageCount, spatialCount)
	}

	// Verify teacher mistake synced & indexed by VectorIndexWorker (wait briefly for async vector job)
	var mistakeID string
	var hasEmb bool
	for time.Now().Before(deadline) {
		err = env.pool.QueryRow(ctx, `SELECT id, (embedding IS NOT NULL) FROM mistakes WHERE owner_id=$1 LIMIT 1`, teacherID).Scan(&mistakeID, &hasEmb)
		if err == nil && hasEmb {
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if mistakeID == "" || !hasEmb {
		t.Fatalf("expected synced mistake with pgvector embedding, got id=%q hasEmb=%v", mistakeID, hasEmb)
	}
	// Wait briefly for LISTEN events to drain and assert wire contract!
	for i := 0; i < 20 && (!sawBatchReady.Load() || !sawSubDone.Load()); i++ {
		time.Sleep(50 * time.Millisecond)
	}
	if !sawBatchSolving.Load() || !sawBatchReady.Load() || !sawSubDone.Load() {
		t.Fatalf("missing expected hongbi_batch_events: solving=%v ready=%v subDone=%v",
			sawBatchSolving.Load(), sawBatchReady.Load(), sawSubDone.Load())
	}
}

func TestPGRegradeQuestionAndErrorHandler(t *testing.T) {
	env := setupPGEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	teacherID, _ := seedUserAndSession(t, env, "teacher_w2", "teacher")
	pid := seedProvider(t, env, teacherID, false, "gpt-regrade")
	seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid, "embeddingMode": "local"})

	batchID, subID, qrID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	pageSetID := subID
	now := time.Now().UTC().Truncate(time.Millisecond)
	previewKey := grader.SubmissionPageKey(pageSetID, 1, "preview")
	fullKey := grader.SubmissionPageKey(pageSetID, 1, "full")
	_ = env.store.Put(ctx, previewKey, makeTinyJPEG(t, 200, 200))
	_ = env.store.Put(ctx, fullKey, makeTinyJPEG(t, 200, 200))

	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'重批测试',$3,'','[]'::jsonb,'',$4)`, batchID, teacherID, pid, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, total_score, max_score, export_key, export_detailed_key, rendered_page_set_id, created_at, updated_at)
		VALUES ($1,$2,'学生乙','[]'::jsonb,1,'done',0,10,'old-exp.pdf','old-det.pdf',$3,$4,$4)`, subID, batchID, pageSetID, now)
	docPageID := uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no, width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at)
		VALUES ($1,'submission',$2,$3,1,0,1,200,200,0,$4,$5,$6)`, docPageID, subID, pageSetID, fullKey, previewKey, now)
	reqID := "regrade-req-1"
	regradeOptsB, _ := json.Marshal(map[string]any{"requestId": reqID, "instructions": "重新核查步骤"})
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, regrade_options, updated_at)
		VALUES ($1,$2,0,'1',1,'[1]'::jsonb,'wrong',0,10,'regrading','x=1','初判0分',$3,$4)`, qrID, subID, regradeOptsB, now)

	askStub := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		raw := map[string]any{
			"results": []map[string]any{{
				"question_no": "1", "page": 1, "pages": []int{1},
				"verdict": "partial", "score": 6.0, "max_score": 10.0,
				"needs_review": false, "student_answer_latex": "$x=2$",
				"comment": "重批确认部分得分", "wrong_excerpt_latex": "漏写步骤",
				"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{100, 150, 850, 400}}},
			}},
		}
		v, err := req.Validate(raw)
		if err != nil {
			return nil, err
		}
		return &agent.RunResult{Data: v, Meta: agent.AIMeta{Model: "gpt-regrade", CallID: "rc-regrade", InputTokens: 60, OutputTokens: 30}}, nil
	}

	deps := &grader.WorkerDeps{Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir, AskOverride: askStub}
	deps.RecheckAskOverride = func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		grade, err := req.Validate(map[string]any{
			"reading": "$x=2$", "verdict": "partial", "score": 6, "max_score": 10,
			"comment": "漏写步骤", "issues": []string{}, "step_scores": []any{}, "part_results": []any{},
			"intentSummary": "列式求解", "questionToTeacher": "",
		})
		return &agent.RunResult{Data: grade, Meta: agent.AIMeta{Model: "gpt-recheck", CallID: "blind-regrade"}}, err
	}
	w := &grader.RegradeQuestionWorker{Deps: deps}
	job := &river.Job[queue.RegradeQuestionArgs]{
		Args: queue.RegradeQuestionArgs{
			ResultID: qrID, BatchID: batchID, SubmissionID: subID,
			RequestID: reqID, Instructions: "重新核查步骤",
		},
	}
	if err := w.Work(ctx, job); err != nil {
		t.Fatalf("RegradeQuestionWorker.Work err: %v", err)
	}

	var verdict, status string
	var score float64
	var expKey *string
	var srCount int
	var execution string
	if err := env.pool.QueryRow(ctx, `SELECT verdict, status, score, recheck_status FROM question_results WHERE id=$1`, qrID).Scan(&verdict, &status, &score, &execution); err != nil || execution != "agreed" {
		t.Fatalf("expected blind recheck agreement, got %q: %v", execution, err)
	}
	_ = env.pool.QueryRow(ctx, `SELECT export_key FROM submissions WHERE id=$1`, subID).Scan(&expKey)
	_ = env.pool.QueryRow(ctx, `SELECT COUNT(*) FROM spatial_regions WHERE target_id=$1`, qrID).Scan(&srCount)
	if verdict != "partial" || status != "ok" || score != 6 || expKey != nil || srCount < 1 {
		t.Fatalf("after regrade: verdict=%s status=%s score=%v exportKey=%v srCount=%d, want partial/ok/6/nil/>=1", verdict, status, score, expKey, srCount)
	}

	// Test GraderErrorHandler terminal failure for all 3 job kinds
	eh := grader.NewGraderErrorHandler(env.pool, nil)
	// 1. grade_submission terminal failure -> submissions.status='failed'
	_, _ = env.pool.Exec(ctx, `UPDATE submissions SET status='grading' WHERE id=$1`, subID)
	gradeArgsB, _ := json.Marshal(queue.GradeSubmissionArgs{SubmissionID: subID, BatchID: batchID})
	eh.HandleError(ctx, &rivertype.JobRow{Kind: queue.GradeSubmissionArgs{}.Kind(), Attempt: 3, MaxAttempts: 3, EncodedArgs: gradeArgsB}, errors.New("upstream 502"))
	var subSt string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM submissions WHERE id=$1`, subID).Scan(&subSt)
	if subSt != "failed" {
		t.Fatalf("expected submission status=failed after terminal failure, got %q", subSt)
	}

	// 2. solve_anchor terminal failure -> batches.draft_standard.status='failed'
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET draft_standard=$2 WHERE id=$1`, batchID, `{"status":"solving","solvingToken":"tok-1","questions":[]}`)
	anchorArgsB, _ := json.Marshal(queue.SolveAnchorArgs{BatchID: batchID, SubmissionID: subID, Token: "tok-1"})
	eh.HandleError(ctx, &rivertype.JobRow{Kind: queue.SolveAnchorArgs{}.Kind(), Attempt: 2, MaxAttempts: 2, EncodedArgs: anchorArgsB}, errors.New("anchor timeout"))
	var dsRaw []byte
	_ = env.pool.QueryRow(ctx, `SELECT draft_standard FROM batches WHERE id=$1`, batchID).Scan(&dsRaw)
	var dsCheck struct {
		Status string `json:"status"`
		Error  string `json:"error"`
	}
	if err := json.Unmarshal(dsRaw, &dsCheck); err != nil || dsCheck.Status != "failed" || dsCheck.Error != "anchor timeout" {
		t.Fatalf("expected draft_standard failed/anchor timeout, got %s", string(dsRaw))
	}

	// 3. regrade_question terminal failure -> question_results.status='needs_review'
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET status='regrading', regrade_options=$2 WHERE id=$1`, qrID, regradeOptsB)
	regradeArgsB, _ := json.Marshal(queue.RegradeQuestionArgs{ResultID: qrID, BatchID: batchID, SubmissionID: subID, RequestID: reqID})
	eh.HandleError(ctx, &rivertype.JobRow{Kind: queue.RegradeQuestionArgs{}.Kind(), Attempt: 2, MaxAttempts: 2, EncodedArgs: regradeArgsB}, errors.New("model failed"))
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id=$1`, qrID).Scan(&status)
	if status != "needs_review" {
		t.Fatalf("expected qr status=needs_review after terminal failure, got %q", status)
	}
}
