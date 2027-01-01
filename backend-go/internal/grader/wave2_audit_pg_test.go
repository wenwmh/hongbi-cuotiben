package grader_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestWave2_FreeCroppedFig_ReturnedConsensusIsolation_MultiModuleGradeRegrade_SnoozeReusePG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, _ := seedUserAndSession(t, env, "t_wave2_grader", "teacher")
	stuRetID, _ := seedUserAndSession(t, env, "s_wave2_returned", "student")
	pid := seedProvider(t, env, teacherID, false, "gpt-wave2-grader")
	seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid, "embeddingMode": "local"})

	srcKey := "uploads/wave2-p1.jpg"
	srcKey2 := "uploads/wave2-p2.jpg"
	_ = env.store.Put(ctx, srcKey, makeTinyJPEG(t, 200, 200))
	_ = env.store.Put(ctx, srcKey2, makeTinyJPEG(t, 200, 200))

	// --- Part 1 (0422-P1-2): Free-grading wrong answer with figure_bbox keeps mistakes/cropped/*.jpg in DB and Store ---
	bFree := uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, high_res, solve_before_grade, recheck_mode, created_at)
		VALUES ($1,$2,'自由批改错题裁图保活测试',$3,'','[]'::jsonb,'',false,false,'off',$4)`, bFree, teacherID, pid, now)
	if err != nil {
		t.Fatal(err)
	}
	subFree := uuid.NewString()
	_, err = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at)
		VALUES ($1,$2,'林同学',$3::jsonb,0,'queued','run-free-1',$4,$4)`,
		subFree, bFree, `[{"key":"`+srcKey+`","name":"p1.jpg","mime":"image/jpeg","size":512}]`, now)
	if err != nil {
		t.Fatal(err)
	}
	wFree := &grader.GradeSubmissionWorker{
		Deps: &grader.WorkerDeps{
			Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{{
						"question_no": "1", "page": 1, "pages": []int{1},
						"verdict": "wrong", "score": 0.0, "max_score": 5.0,
						"needs_review": false, "student_answer_latex": "30^\\circ",
						"wrong_excerpt_latex": "如图，求 \\angle A", "comment": "角度算错",
						"figure_page": 1, "figure_bbox": []float64{100, 100, 400, 400},
						"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{100, 450, 500, 650}}},
					}},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-wave2"}}, verr
			},
		},
	}
	if err := wFree.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subFree, BatchID: bFree, RunID: "run-free-1"}); err != nil {
		t.Fatalf("RunSubmission free-grading: %v", err)
	}
	var figKey *string
	_ = env.pool.QueryRow(ctx, `SELECT m.figure_image_key FROM mistakes m JOIN question_results qr ON qr.id=m.question_result_id WHERE qr.submission_id=$1`, subFree).Scan(&figKey)
	if figKey == nil || !strings.HasPrefix(*figKey, "mistakes/cropped/") {
		t.Fatalf("0422-P1-2: expected mistakes/cropped/* preserved in mistakes.figure_image_key, got %v", figKey)
	}
	if buf, gerr := env.store.Get(ctx, *figKey, 1<<20); gerr != nil || len(buf) == 0 {
		t.Fatalf("0422-P1-2: cropped figure %s was deleted from Store after commit: %v", *figKey, gerr)
	}

	// --- Part 2 (0422-P0-2 & 0823-P1-2): ReconcileBatchConsensus protects returned assignment student & deletes unreturned stale PDF ---
	clsID, asgnID, bOnline := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'初三在线班','661122',$3)`, clsID, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, class_id, title, published, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,$3,'开放作业分批交卷共识隔离',true,'','[]'::jsonb,'',$4)`, bOnline, teacherID, clsID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, attachments, allow_resubmit, status, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'开放作业','','[]'::jsonb,true,'open',$5,$5)`, asgnID, teacherID, clsID, bOnline, now)

	subRet, subLate1, subLate2 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	staleExpKey := "exports/stale-late1.pdf"
	_ = env.store.Put(ctx, staleExpKey, []byte("%PDF-1.4 stale"))
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, export_key, created_at, updated_at)
		VALUES ($1,$4,$5,'已发还学生','[]'::jsonb,1,'done',0,5,0,NULL,$6,$6),
		       ($2,$4,NULL,'晚交卷1','[]'::jsonb,1,'done',5,5,0,$7,$6,$6),
		       ($3,$4,NULL,'晚交卷2','[]'::jsonb,1,'done',5,5,0,NULL,$6,$6)`,
		subRet, subLate1, subLate2, bOnline, stuRetID, now, staleExpKey)

	rRet, rLate1, rLate2 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ($1,$4,0,'1',1,'[1]'::jsonb,'wrong',0,5,'ok','x=4',$7),
		       ($2,$5,0,'1',1,'[1]'::jsonb,'correct',5,5,'ok','x=4',$7),
		       ($3,$6,0,'1',1,'[1]'::jsonb,'correct',5,5,'ok','x=4',$7)`,
		rRet, rLate1, rLate2, subRet, subLate1, subLate2, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned','',$5,$5,$5)`, uuid.NewString(), asgnID, stuRetID, subRet, now)

	stuMisID := uuid.NewString()
	corrImgKey := "mistakes/" + stuMisID + "/corrections/handwritten.jpg"
	_ = env.store.Put(ctx, corrImgKey, makeTinyJPEG(t, 64, 64))
	_, _ = env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, history_result_ids, title, stem_latex, student_wrong_latex, corrections, created_at, updated_at)
		VALUES ($1,$2,$3,$4::jsonb,'第1题','题干','x=4',$5::jsonb,$6,$6)`,
		stuMisID, stuRetID, rRet, `["`+rRet+`"]`, `[{"createdAt":"2027-01-01T00:00:00.000Z","answer":"x=4","imageKey":"`+corrImgKey+`","imageMime":"image/jpeg"}]`, now)

	if err := grader.ReconcileBatchConsensus(ctx, wFree.Deps, bOnline); err != nil {
		t.Fatalf("ReconcileBatchConsensus online returned: %v", err)
	}
	var retStatus, late1Status string
	var stuMisAlive int
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id=$1`, rRet).Scan(&retStatus)
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id=$1`, rLate1).Scan(&late1Status)
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE id=$1`, stuMisID).Scan(&stuMisAlive)
	if retStatus != "ok" || stuMisAlive != 1 {
		t.Fatalf("0422-P0-2: returned student grade/mistake was mutated! status=%q mistakeAlive=%d", retStatus, stuMisAlive)
	}
	if _, gerr := env.store.Get(ctx, corrImgKey, 1<<20); gerr != nil {
		t.Fatalf("0422-P0-2: returned student correction image was physically deleted: %v", gerr)
	}
	if late1Status != "needs_review" {
		t.Fatalf("0422-P0-2: unreturned late submission conflicting with returned observation should be recalled to needs_review, got %q", late1Status)
	}
	if _, gerr := env.store.Get(ctx, staleExpKey, 1<<20); gerr == nil {
		t.Fatal("0823-P1-2: stale export_key PDF on recalled unreturned submission was leaked in Store!")
	}

	// --- Part 3 (0823-P0-2): Multi-module duplicate "1." end-to-end GradeSubmissionWorker + RegradeQuestionWorker ---
	paperMM, qMM1, qMM2 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	piMM1, piMM2 := "mm-slot-1-"+uuid.NewString()[:8], "mm-slot-2-"+uuid.NewString()[:8]
	_, _ = env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'多模块整卷批改与重批','数学','[{"key":"m.pdf","name":"m.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`, paperMM, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ($1,$3,'verified','数学','fill',3,'模块一第1题','7','official','fp-mm1',$4,$4),
		       ($2,$3,'verified','数学','fill',5,'模块二第1题','9','official','fp-mm2',$4,$4)`, qMM1, qMM2, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$3,$4,$6,0,'1.',3,$7,$7), ($2,$3,$5,$6,1,'1.',5,$7,$7)`, piMM1, piMM2, paperMM, qMM1, qMM2, teacherID, now)

	bMM, subMM := uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, paper_id, provider_id, title, reference_text, reference_files, instructions, recheck_mode, created_at)
		VALUES ($1,$2,$3,$4,'多模块批改批次','','[]'::jsonb,'','off',$5)`, bMM, teacherID, paperMM, pid, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at)
		VALUES ($1,$2,'周多模',$3::jsonb,0,'queued','run-mm-1',$4,$4)`,
		subMM, bMM, `[{"key":"`+srcKey+`","name":"p1.jpg","mime":"image/jpeg","size":512}]`, now)

	wMM := &grader.GradeSubmissionWorker{
		Deps: &grader.WorkerDeps{
			Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{
						{
							"question_no": "1.", "page": 1, "pages": []int{1},
							"verdict": "correct", "score": 3.0, "max_score": 3.0,
							"needs_review": false, "student_answer_latex": "7", "comment": "模块一正确",
							"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{80, 100, 400, 220}}},
						},
						{
							"question_no": "1.", "page": 1, "pages": []int{1},
							"verdict": "correct", "score": 5.0, "max_score": 5.0,
							"needs_review": false, "student_answer_latex": "9", "comment": "模块二正确",
							"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{80, 500, 400, 650}}},
						},
					},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-mm"}}, verr
			},
		},
	}
	if err := wMM.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subMM, BatchID: bMM, RunID: "run-mm-1"}); err != nil {
		t.Fatalf("RunSubmission multi-module: %v", err)
	}
	_, mmGate, err := grader.ReadReportRows(ctx, env.pool, bMM, teacherID)
	if err != nil || !mmGate.CanGenerate {
		t.Fatalf("0823-P0-2: multi-module submission left missing_result blocker! gate=%+v err=%v", mmGate, err)
	}

	// Regrade Module 2 slot ("1." bound to piMM2) via RegradeQuestionWorker -> MUST NOT fail canRegradeRow against piMM1!
	var resMM2ID string
	_ = env.pool.QueryRow(ctx, `SELECT id FROM question_results WHERE submission_id=$1 AND paper_item_id=$2`, subMM, piMM2).Scan(&resMM2ID)
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET status='regrading' WHERE id=$1`, resMM2ID)
	regW := &grader.RegradeQuestionWorker{
		Deps: &grader.WorkerDeps{
			Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{{
						"question_no": "1.", "page": 1, "pages": []int{1},
						"verdict": "correct", "score": 5.0, "max_score": 5.0,
						"needs_review": false, "student_answer_latex": "9", "comment": "重批模块二通过",
					}},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-mm"}}, verr
			},
		},
	}
	if err := regW.RunRegrade(ctx, queue.RegradeQuestionArgs{ResultID: resMM2ID, SubmissionID: subMM, BatchID: bMM}); err != nil {
		t.Fatalf("RunRegrade Module 2: %v", err)
	}
	var regStatus, regComment string
	_ = env.pool.QueryRow(ctx, `SELECT status, comment FROM question_results WHERE id=$1`, resMM2ID).Scan(&regStatus, &regComment)
	if regStatus != "ok" || strings.Contains(regComment, "重批失败") {
		t.Fatalf("0823-P0-2: RegradeQuestionWorker failed Module 2 slot: status=%q comment=%q", regStatus, regComment)
	}

	// --- Part 4 (0422-P1-1 & 0823-P2-1): Per-question witness binding, multi-part FindFalsified, & post-snooze page reuse ---
	testPerQuestionWitnessAndMultiPartFalsification(t, ctx, teacherID)
	testPostSnoozePageReuseAndAutoSortUsage(t, ctx, env, teacherID, pid, srcKey, srcKey2, now)
}

func testPerQuestionWitnessAndMultiPartFalsification(t *testing.T, ctx context.Context, teacherID string) {
	t.Helper()
	signKey := []byte("wave2-witness-secret")
	t.Setenv("DIAGRAM_RECEIPT_SECRET", string(signKey))

	witnessSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var req pytools.MathWitnessVerifyRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		allOK := len(req.Queries) > 0
		qOut := make([]pytools.MathWitnessQueryResult, len(req.Queries))
		verifiedItems := make([]map[string]string, 0, len(req.Queries))
		for i, q := range req.Queries {
			if strings.TrimSpace(q.CandidateExpr) == "70" {
				qOut[i] = pytools.MathWitnessQueryResult{Name: q.Name, Verified: true, SamplesChecked: 3}
				sum := sha256.Sum256([]byte(q.CandidateExpr))
				verifiedItems = append(verifiedItems, map[string]string{
					"name": q.Name, "candidate_sha256": hex.EncodeToString(sum[:]),
				})
			} else {
				allOK = false
				qOut[i] = pytools.MathWitnessQueryResult{
					Name: q.Name, Verified: false, SamplesChecked: 3,
					Counterexample: map[string]any{"param": 0.3, "measured": 0.5, "candidate": 0.9},
				}
			}
		}
		var receipt string
		if allOK {
			payload, _ := json.Marshal(map[string]any{
				"tenant_id": req.TenantID, "job_id": req.JobID, "policy_version": "math-gate-v1",
				"landlock": "enforced_zero_fs", "passed": true, "verified_queries": verifiedItems,
			})
			mac := hmac.New(sha256.New, signKey)
			mac.Write(payload)
			receipt = "math-v1." + base64.URLEncoding.EncodeToString(payload) + "." + hex.EncodeToString(mac.Sum(nil))
		}
		_ = json.NewEncoder(w).Encode(pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			AllQueriesVerified: allOK, Queries: qOut, SampleCount: 3, MathGateReceipt: receipt,
		})
	}))
	defer witnessSrv.Close()
	wPy, err := pytools.NewClient(pytools.Config{BaseURL: witnessSrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer wPy.Close()

	tools, execTool := agent.BuildPyToolsSet(agent.PyToolsBridgeConfig{
		PyTools: wPy, TenantID: teacherID, JobID: "job-anchor-wave2",
	})
	solved, _, err := grader.SolveBeforeGrade(ctx, grader.SolveBeforeGradeInput{
		Pages: []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Tools: tools, ExecuteTool: execTool,
		Ask: func(runCtx context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			// Verify Q18 ("70"), falsify Q24 ("sqrt(1 - k**2)").
			_, _ = req.ExecuteTool(runCtx, "verify_geometry_numeric", json.RawMessage(`{
				"construction_code":"def build(t): return {}","sample_params":[1,2,3],"invariants":["True"],
				"queries":[{"name":"q18","measured_expr":"70","candidate_expr":"70"}]
			}`))
			_, _ = req.ExecuteTool(runCtx, "verify_geometry_numeric", json.RawMessage(`{
				"construction_code":"def build(t): return {}","sample_params":[1,2,3],"invariants":["True"],
				"queries":[{"name":"q24","measured_expr":"k","candidate_expr":"sqrt(1 - k**2)"}]
			}`))
			// Multi-part submission containing falsified Q24 part (2) MUST be rejected by FindFalsified!
			if _, verr := req.Validate(map[string]any{
				"questions": []map[string]any{
					{"no": "18", "kind": "fill", "maxScore": 3, "stemLatex": "如图求角", "answerLatex": "70^\\circ", "analysisLatex": "圆周角"},
					{"no": "24", "kind": "written", "maxScore": 10, "stemLatex": "如图圆 O 求证并求比值", "answerLatex": "(1) 见解析；(2) \\frac{CE}{DG} = \\sqrt{1-k^2}", "analysisLatex": "综合"},
				},
			}); verr == nil {
				t.Fatal("0422-P1-1: multi-part answer containing falsified formula bypassed FindFalsified!")
			}
			// Now model submits unverified guess "2k" for Q24 without verifying "2k": Q18 is verified, Q24 MUST STILL get UnverifiedGeometryAnchorTag!
			v, verr := req.Validate(map[string]any{
				"questions": []map[string]any{
					{"no": "18", "kind": "fill", "maxScore": 3, "stemLatex": "如图求角", "answerLatex": "70^\\circ", "analysisLatex": "圆周角"},
					{"no": "24", "kind": "written", "maxScore": 10, "stemLatex": "如图圆 O 求比值", "answerLatex": "2k", "analysisLatex": "未验算猜测"},
				},
			})
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil || len(solved) != 2 {
		t.Fatalf("SolveBeforeGrade: %v %+v", err, solved)
	}
	if strings.Contains(solved[0].AnalysisLatex, grader.UnverifiedGeometryAnchorTag) {
		t.Fatalf("Q18 ('70') was verified and must NOT carry unverified tag: %s", solved[0].AnalysisLatex)
	}
	if !strings.Contains(solved[1].AnalysisLatex, grader.UnverifiedGeometryAnchorTag) {
		t.Fatalf("0422-P1-1: Q18 receipt falsely washed unverified Q24 ('2k') in same window! analysis=%s", solved[1].AnalysisLatex)
	}
}

func testPostSnoozePageReuseAndAutoSortUsage(
	t *testing.T,
	ctx context.Context,
	env *pgTestEnv,
	teacherID, pid, srcKey1, srcKey2 string,
	now time.Time,
) {
	t.Helper()
	bSnooze, subSnooze := uuid.NewString(), uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, solve_before_grade, recheck_mode, created_at)
		VALUES ($1,$2,'定锚唤醒复用已排页测试',$3,'','[]'::jsonb,'',false,'off',$4)`, bSnooze, teacherID, pid, now)
	if err != nil {
		t.Fatal(err)
	}
	twoImgs := `[{"key":"` + srcKey1 + `","name":"b.jpg","mime":"image/jpeg","size":512,"orderConfirmed":false},` +
		`{"key":"` + srcKey2 + `","name":"a.jpg","mime":"image/jpeg","size":512,"orderConfirmed":false}]`
	_, err = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at)
		VALUES ($1,$2,'双页重入',$3::jsonb,0,'queued','run-snooze-reuse',$4,$4)`, subSnooze, bSnooze, twoImgs, now)
	if err != nil {
		t.Fatal(err)
	}

	var sortCalls, gradeCalls atomic.Int32
	w := &grader.GradeSubmissionWorker{
		Deps: &grader.WorkerDeps{
			Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir,
			AutoSortPages: true,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				if strings.Contains(req.SystemPrompt, "试卷与作业页序识别助手") {
					sortCalls.Add(1)
					v, verr := req.Validate(map[string]any{
						"pages": []map[string]any{
							{"index": 0, "suggestedOrder": 2, "confidence": 0.95, "reason": "第2页"},
							{"index": 1, "suggestedOrder": 1, "confidence": 0.95, "reason": "第1页"},
						},
					})
					return &agent.RunResult{
						Data: v,
						Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-sort", InputTokens: 55, OutputTokens: 15},
					}, verr
				}
				n := gradeCalls.Add(1)
				if n == 1 {
					// Simulate transient/snooze interruption AFTER rendering + auto-sort + persistSubmissionPages succeeded!
					return nil, context.Canceled
				}
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{{
						"question_no": "1", "page": 1, "pages": []int{1},
						"verdict": "correct", "score": 5.0, "max_score": 5.0,
						"needs_review": false, "student_answer_latex": "42", "comment": "正确",
					}},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-grade", InputTokens: 30, OutputTokens: 10}}, verr
			},
		},
	}

	_ = w.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subSnooze, BatchID: bSnooze, RunID: "run-snooze-reuse"})
	if sortCalls.Load() != 1 {
		t.Fatalf("expected 1 auto-sort call on attempt 1, got %d", sortCalls.Load())
	}
	if err := w.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subSnooze, BatchID: bSnooze, RunID: "run-snooze-reuse"}); err != nil {
		t.Fatalf("attempt 2 RunSubmission: %v", err)
	}
	if sortCalls.Load() != 1 || gradeCalls.Load() != 2 {
		t.Fatalf("0823-P2-1: expected sortCalls=1 gradeCalls=2 across post-snooze reuse, got sort=%d grade=%d", sortCalls.Load(), gradeCalls.Load())
	}
	var finalSubStatus string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM submissions WHERE id=$1`, subSnooze).Scan(&finalSubStatus)
	if finalSubStatus != "done" {
		t.Fatalf("expected submission status=done on attempt 2, got %q", finalSubStatus)
	}
	var helperUsage int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id=$1 AND stage='helper' AND input_tokens=55`, teacherID).Scan(&helperUsage)
	if helperUsage != 1 {
		t.Fatalf("0823-P2-1: expected durable ai_usage_events row for auto-sort, got %d", helperUsage)
	}
}
