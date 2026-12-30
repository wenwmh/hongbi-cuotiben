package httpx_test

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestM3CrossLaneEndToEnd_FullLifecycle(t *testing.T) {
	pg := testpg.Open(t)
	ctx, cancelAll := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancelAll()

	workDir := t.TempDir()
	storeDir := t.TempDir()
	store, err := storage.NewLocalFS(storeDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	validJPG := makeValidTestJPEG(t, 160, 160)

	counters := &m3MockCounters{}
	upstream := newM3MockUpstream(counters)
	defer upstream.Close()
	pySrv := newM3MockPyTools(workDir, validJPG)
	defer pySrv.Close()

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	defer pyClient.Close()

	testNetOpts := netguard.Options{AllowLoopbackForTest: true}
	cfg := &config.Config{
		PublicOrigin:    testOrigin,
		CookieSecure:    true,
		Brand:           config.DefaultBrandConfig,
		StorageDriver:   "local",
		LocalStorageDir: storeDir,
		WorkDir:         workDir,
		PyToolsURL:      pySrv.URL,
		Port:            8083,
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:                 cfg,
		Pool:                   pg.Pool,
		Box:                    box,
		Storage:                store,
		PyTools:                pyClient,
		SkipGlobalRouteModules: true,
		RouteModules: []httpx.RouteRegistrar{
			httpx.MountM1ARoutesWithNetOpts(testNetOpts),
			httpx.MountM1BRoutes,
			httpx.MountM1CRoutes,
			httpx.MountM2ARoutesWithNetOpts(testNetOpts),
			httpx.MountM2BRoutesWithOptions(testNetOpts, nil),
			httpx.MountM2CRoutes,
			httpx.MountM3ARoutesWithOptions(testNetOpts, nil),
			httpx.MountM3BRoutes,
			httpx.MountM3CRoutes,
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer httpx.CloseM2CHubs(srv)
	defer httpx.CloseM3BHubs(srv)

	notifyBus, err := queue.NewNotifyBus(pg.Pool, nil, queue.NotifyChannelBatchEvents)
	if err != nil {
		t.Fatalf("NewNotifyBus: %v", err)
	}
	busCtx, stopBus := context.WithCancel(ctx)
	busDone := make(chan error, 1)
	go func() { busDone <- notifyBus.Run(busCtx) }()
	defer func() { stopBus(); <-busDone }()

	agentGW := agent.NewModelGateway(testNetOpts)
	reactEng := agent.NewReActEngine(agentGW)
	graderDeps := &grader.WorkerDeps{
		Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient,
		Engine: reactEng, NotifyBus: notifyBus, WorkDir: workDir,
		RecordAuxUsage: func(ownerID string, meta agent.AIMeta) {
			srv.AuxUsage().Record(ownerID, meta.CallID, meta.InputTokens, meta.OutputTokens, meta.CostUsd)
		},
	}
	vecWorker := &grader.VectorIndexWorker{
		ExtractWorker: &extract.IndexVectorsWorker{Pool: pg.Pool, Box: box, PyTools: pyClient, Gateway: agentGW},
		Pool:          pg.Pool, Box: box, PyTools: pyClient, Gateway: agentGW,
	}
	qMgr, err := queue.NewManager(ctx, pg.Pool, queue.Options{
		WorkersEnabled: true, DefaultConcurrency: 2, AnchorConcurrency: 2,
		ErrorHandler: grader.NewGraderErrorHandler(pg.Pool, nil),
		ExtraWorkers: func(w *river.Workers) {
			river.AddWorker(w, vecWorker)
			river.AddWorker(w, &grader.GradeSubmissionWorker{Deps: graderDeps})
			river.AddWorker(w, &grader.SolveAnchorWorker{Deps: graderDeps})
			river.AddWorker(w, &grader.RegradeQuestionWorker{Deps: graderDeps})
		},
	})
	if err != nil {
		t.Fatalf("queue.NewManager: %v", err)
	}
	graderDeps.RiverClient = qMgr.Client
	if err := qMgr.Start(ctx); err != nil {
		t.Fatalf("qMgr.Start: %v", err)
	}
	defer func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer stopCancel()
		_ = qMgr.Stop(stopCtx)
	}()

	f := &apiFixture{t: t, pg: pg, cfg: cfg, box: box, server: srv}
	f.seedUser("admin-e2e", "admin_m3", "admin", "AdminPass!2026", false, time.Time{})
	f.seedUser("teacher-e2e", "teacher_m3", "teacher", "TeacherPass!2026", false, time.Time{})
	f.seedUser("student-e2e", "student_m3", "student", "StudentPass!2026", false, time.Time{})
	tCookie := f.loginAs("teacher_m3", "TeacherPass!2026")
	sCookie := f.loginAs("student_m3", "StudentPass!2026")

	encKey, _ := box.Seal("sk-m3-e2e", "prov-m3-shared")
	_, err = pg.Pool.Exec(ctx,
		`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, input_cost, output_cost, created_at)
		 VALUES ('prov-m3-shared', 'admin-e2e', 'SharedM3', 'openai-completions', $1, 'gpt-4o-m3', $2, true, 1.0, 2.0, now())`,
		upstream.URL+"/v1", encKey,
	)
	if err != nil {
		t.Fatalf("seed provider: %v", err)
	}
	_, _ = pg.Pool.Exec(ctx, `UPDATE users SET prefs = '{"embeddingMode":"local"}'::jsonb WHERE id IN ('teacher-e2e','student-e2e')`)

	// 1. M3-C: Teacher creates class; Student joins with 6-digit code.
	clsBody := decodeJSON[struct {
		ID   string `json:"id"`
		Code string `json:"code"`
	}](t, f.do(http.MethodPost, "/classes", map[string]any{"name": "高三1班"}, tCookie, nil))
	if clsBody.ID == "" || len(clsBody.Code) != 6 {
		t.Fatalf("expected valid class + 6-digit code, got %+v", clsBody)
	}
	if rec := f.do(http.MethodPost, "/student/classes/join", map[string]any{"classCode": clsBody.Code}, sCookie, nil); rec.Code != http.StatusOK {
		t.Fatalf("student join class failed: %d %s", rec.Code, rec.Body.String())
	}

	// 2. M3-C: Teacher creates assignment (solveBeforeGrade=true, showAnswers=false).
	asgnRec := f.do(http.MethodPost, "/assignments", map[string]any{
		"classId": clsBody.ID, "title": "M3全链路测试作业", "solveBeforeGrade": true, "showAnswers": false,
	}, tCookie, nil)
	if asgnRec.Code != http.StatusCreated {
		t.Fatalf("create assignment failed: %d %s", asgnRec.Code, asgnRec.Body.String())
	}
	asgn := decodeJSON[struct {
		ID      string `json:"id"`
		BatchID string `json:"batchId"`
	}](t, asgnRec)

	// 3. M3-C: Student streams a real 50 MiB PDF via multipart over live HTTP server.
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	streamSubmit50MiB(t, ts, asgn.ID, sCookie, 50*1024*1024)

	// 4. M3-B SSE: Open Batch SSE stream BEFORE teacher clicks grade.
	sseCtx, cancelSSE := context.WithTimeout(ctx, 30*time.Second)
	defer cancelSSE()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/batches/"+asgn.BatchID+"/events", nil)
	sseReq.AddCookie(tCookie)
	sseResp, err := ts.Client().Do(sseReq)
	if err != nil {
		t.Fatalf("open batch SSE: %v", err)
	}
	defer sseResp.Body.Close()

	var sseMu sync.Mutex
	var gotSnapshot, sawSolving, sawReady, sawSubDone bool
	sseReadyCh := make(chan struct{})
	sseDoneCh := make(chan struct{})
	go func() {
		defer close(sseDoneCh)
		sc := bufio.NewScanner(sseResp.Body)
		sc.Buffer(make([]byte, 0, 64*1024), 512*1024)
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "event: snapshot") {
				sseMu.Lock()
				if !gotSnapshot {
					gotSnapshot = true
					close(sseReadyCh)
				}
				sseMu.Unlock()
			}
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var ev struct {
				Type   string `json:"type"`
				Status string `json:"status"`
			}
			if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ev) == nil {
				sseMu.Lock()
				if ev.Type == "batch_draft" && ev.Status == "solving" {
					sawSolving = true
				}
				if ev.Type == "batch_draft" && ev.Status == "ready" {
					sawReady = true
				}
				if ev.Type == "submission" && ev.Status == "done" {
					sawSubDone = true
				}
				done := sawSolving && sawReady && sawSubDone
				sseMu.Unlock()
				if done {
					cancelSSE()
					return
				}
			}
		}
	}()
	select {
	case <-sseReadyCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for initial M3-B Batch SSE snapshot")
	}

	// 5. M3-C -> M3-A River (GradeSubmissionWorker + SolveAnchorWorker on QueueAnchor) -> M3-B SSE.
	gradeRec := f.do(http.MethodPost, "/assignments/"+asgn.ID+"/grade", nil, tCookie, nil)
	if gradeRec.Code != http.StatusOK {
		t.Fatalf("POST /assignments/%s/grade failed: %d %s", asgn.ID, gradeRec.Code, gradeRec.Body.String())
	}
	<-sseDoneCh
	sseMu.Lock()
	if !sawSolving || !sawReady || !sawSubDone {
		t.Fatalf("missing M3-B Batch SSE frames: solving=%v ready=%v subDone=%v", sawSolving, sawReady, sawSubDone)
	}
	sseMu.Unlock()
	if counters.solveCalls.Load() < 1 || counters.gradeCalls.Load() < 1 {
		t.Fatalf("expected SolveAnchor + GradeSubmission LLM calls, got solve=%d grade=%d", counters.solveCalls.Load(), counters.gradeCalls.Load())
	}

	// 6. M3-B: Teacher overrides grade -> obtains X-Undo-Token.
	var subID, resultID string
	if err := pg.Pool.QueryRow(ctx, `SELECT id FROM submissions WHERE batch_id=$1 LIMIT 1`, asgn.BatchID).Scan(&subID); err != nil {
		t.Fatalf("query submission: %v", err)
	}
	if err := pg.Pool.QueryRow(ctx, `SELECT id FROM question_results WHERE submission_id=$1 AND recheck_status='agreed' LIMIT 1`, subID).Scan(&resultID); err != nil {
		t.Fatalf("query result: %v", err)
	}
	patchRec := f.do(http.MethodPatch, "/results/"+resultID, map[string]any{"score": 4.0, "verdict": "partial", "comment": "教师复核扣6分"}, tCookie, nil)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("PATCH /results/%s failed: %d %s", resultID, patchRec.Code, patchRec.Body.String())
	}
	undoToken := patchRec.Header().Get("X-Undo-Token")
	if undoToken == "" {
		t.Fatal("expected X-Undo-Token header from M3-B PATCH /results/{id}")
	}

	// 7. M3-C return -> Wiring 2 OnInvalidateUndo MUST invalidate undoToken immediately!
	retRec := f.do(http.MethodPost, "/assignments/"+asgn.ID+"/return", map[string]any{"teacherNote": "请认真订正"}, tCookie, nil)
	if retRec.Code != http.StatusOK {
		t.Fatalf("POST /assignments/%s/return failed: %d %s", asgn.ID, retRec.Code, retRec.Body.String())
	}
	undoRec := f.do(http.MethodPost, "/results/"+resultID+"/undo", map[string]any{"token": undoToken}, tCookie, nil)
	if undoRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 after return invalidated undoToken via OnInvalidateUndo, got %d %s", undoRec.Code, undoRec.Body.String())
	}

	var studentMistakeID string
	waitFor(t, 10*time.Second, func() bool {
		var hasEmb bool
		err := pg.Pool.QueryRow(ctx, `SELECT id, (embedding IS NOT NULL) FROM mistakes WHERE owner_id='student-e2e' LIMIT 1`).Scan(&studentMistakeID, &hasEmb)
		return err == nil && studentMistakeID != "" && hasEmb
	}, "student mistake auto-synced and pgvector-indexed")

	// 8. Anti-leak verification (showAnswers=false across M3-C & M3-A search-by-image).
	for _, path := range []string{"/student/assignments/" + asgn.ID, "/student/mistakes", "/student/mistakes/" + studentMistakeID} {
		rec := f.do(http.MethodGet, path, nil, sCookie, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s failed: %d %s", path, rec.Code, rec.Body.String())
		}
		assertNoSecretLeak(t, path, rec.Body.String())
	}
	imgB64 := base64.StdEncoding.EncodeToString(validJPG)
	imgSearchRec := f.do(http.MethodPost, "/student/mistakes/search-by-image", map[string]any{
		"imageData": imgB64, "imageMime": "image/jpeg", "limit": 5,
	}, sCookie, nil)
	if imgSearchRec.Code != http.StatusOK || !strings.Contains(imgSearchRec.Body.String(), studentMistakeID) {
		t.Fatalf("POST /student/mistakes/search-by-image failed: %d %s", imgSearchRec.Code, imgSearchRec.Body.String())
	}
	assertNoSecretLeak(t, "POST /student/mistakes/search-by-image", imgSearchRec.Body.String())

	// 9. M3-C photo correction upload + M3-A AI correction review via real ModelGateway.
	corrAddRec := f.do(http.MethodPost, "/student/mistakes/"+studentMistakeID+"/corrections", map[string]any{
		"answer": "$(x-2)(x+2)=0 \\Rightarrow x=2 \\text{ 或 } x=-2$",
		"image":  map[string]any{"mime": "image/jpeg", "data": imgB64},
	}, sCookie, nil)
	if corrAddRec.Code != http.StatusCreated {
		t.Fatalf("POST /student/mistakes/%s/corrections failed: %d %s", studentMistakeID, corrAddRec.Code, corrAddRec.Body.String())
	}
	if imgRec := f.do(http.MethodGet, "/student/mistakes/"+studentMistakeID+"/corrections/0/image", nil, sCookie, nil); imgRec.Code != http.StatusOK {
		t.Fatalf("GET correction image failed: %d", imgRec.Code)
	}
	corrCheckRec := f.do(http.MethodPost, "/student/mistakes/"+studentMistakeID+"/corrections/check", map[string]any{
		"correctionIndex": 0,
	}, sCookie, nil)
	if corrCheckRec.Code != http.StatusOK {
		t.Fatalf("POST /student/mistakes/%s/corrections/check failed: %d %s", studentMistakeID, corrCheckRec.Code, corrCheckRec.Body.String())
	}
	assertNoSecretLeak(t, "POST /student/mistakes/{id}/corrections/check", corrCheckRec.Body.String())
	corrCheckResp := decodeJSON[struct {
		Review struct {
			Verdict         string `json:"verdict"`
			SuggestMastered bool   `json:"suggestMastered"`
		} `json:"review"`
	}](t, corrCheckRec)
	if corrCheckResp.Review.Verdict != "correct" || !corrCheckResp.Review.SuggestMastered {
		t.Fatalf("unexpected AI correction review: %+v", corrCheckResp.Review)
	}
	if !counters.corrCheckPromptSawGuard.Load() || counters.corrCheckPromptLeaked.Load() || counters.corrCheckCalls.Load() < 1 || counters.imgSearchCalls.Load() < 1 {
		t.Fatalf("AI correction guard failed: sawGuard=%v leaked=%v checkCalls=%d searchCalls=%d",
			counters.corrCheckPromptSawGuard.Load(), counters.corrCheckPromptLeaked.Load(), counters.corrCheckCalls.Load(), counters.imgSearchCalls.Load())
	}

	// 10. Cross-paper student mistake aggregation (same student + shared pool questionId across 2 exams).
	verifyCrossPaperAggregation(t, f, pg, clsBody.ID, tCookie, sCookie, validJPG)
}
