package grader

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func newShiftLeftTestWorkerEnv(t *testing.T) (*testpg.Harness, *crypto.SecretBox, storage.Store, *pytools.Client, string, []byte) {
	t.Helper()
	pg := testpg.Open(t)
	box, err := crypto.NewSecretBox(strings.Repeat("a", 64))
	if err != nil {
		t.Fatal(err)
	}
	tmpDir := t.TempDir()
	workDir := filepath.Join(tmpDir, "work")
	_ = os.MkdirAll(workDir, 0o755)
	store, err := storage.NewLocalFS(filepath.Join(tmpDir, "store"))
	if err != nil {
		t.Fatal(err)
	}
	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9}
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v2/pdf/render-to-dir" {
			var req pytools.PDFRenderToDirRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			absDir := filepath.Join(workDir, filepath.FromSlash(req.OutputDir))
			_ = os.MkdirAll(absDir, 0o755)
			_ = os.WriteFile(filepath.Join(absDir, "p1_full.jpg"), jpegBytes, 0o644)
			_ = os.WriteFile(filepath.Join(absDir, "p1_preview.jpg"), jpegBytes, 0o644)
			_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
				PageCount: 1,
				Pages: []pytools.RenderedPageMeta{{
					Page: 1, WidthPx: 200, HeightPx: 200,
					FullRelPath:    filepath.ToSlash(filepath.Join(req.OutputDir, "p1_full.jpg")),
					PreviewRelPath: filepath.ToSlash(filepath.Join(req.OutputDir, "p1_preview.jpg")),
				}},
			})
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(pySrv.Close)
	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pyClient.Close)
	return pg, box, store, pyClient, workDir, jpegBytes
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeftPG_PersistMistakeWithdrawBeforeDeleteAndNoConcurrentDeadlock(t *testing.T) {
	pg, box, store, pyClient, workDir, jpegBytes := newShiftLeftTestWorkerEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, stmt)
		}
	}

	teacherID, studentID, provID, clsID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	encKey, _ := box.Seal("sk-sl-pg2", provID)
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'sl2_t','teacher','h',$3::jsonb,$4), ($2,'sl2_s','student','h','{}'::jsonb,$4)`,
		teacherID, studentID, `{"providerId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-sl2',$3,false,'off',$4)`,
		provID, teacherID, encKey, now)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'并发班','889900',$3)`, clsID, teacherID, now)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,$4)`, uuid.NewString(), clsID, studentID, now)

	// Part A: Obsolete removedOlds must delete teacher & student mistakes BEFORE DeleteQuestionResultByID sets question_result_id=NULL.
	batchA, subA, oldQR1, oldQR2 := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	tMistakeOld, sMistakeOld := uuid.NewString(), uuid.NewString()
	retiredFigKey := "mistakes/cropped/old-q2-fig.jpg"
	_ = store.Put(ctx, retiredFigKey, jpegBytes)
	srcKeyA := "uploads/sl2-a.jpg"
	_ = store.Put(ctx, srcKeyA, jpegBytes)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, provider_id, published, show_answers, reference_text, reference_files, instructions, solve_before_grade, recheck_mode, created_at) VALUES ($1,$2,'删题撤错',$3,$4,true,true,'','[]'::jsonb,'',false,'off',$5)`,
		batchA, teacherID, clsID, provID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at) VALUES ($1,$2,$3,'学生A',$4::jsonb,0,'queued','run-a',$5,$5)`,
		subA, batchA, studentID, `[{"key":"`+srcKeyA+`","name":"p1.jpg","mime":"image/jpeg","size":22}]`, now)
	mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		($1,$3,0,'1',1,'[1]'::jsonb,'wrong',0,5,'ok','错1',$4),
		($2,$3,1,'2',1,'[1]'::jsonb,'wrong',0,5,'ok','错2',$4)`, oldQR1, oldQR2, subA, now)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, history_result_ids, title, stem_latex, student_wrong_latex, figure_image_key, created_at, updated_at) VALUES
		($1,$3,$5,$6::jsonb,'第 2 题','旧题2','错2',$7,$8,$8),
		($2,$4,$5,$6::jsonb,'第 2 题','旧题2','错2',$7,$8,$8)`,
		tMistakeOld, sMistakeOld, teacherID, studentID, oldQR2, `["`+oldQR2+`"]`, retiredFigKey, now)

	worker := &GradeSubmissionWorker{
		Deps: &WorkerDeps{
			Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient, WorkDir: workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{{
						"question_no": "1", "page": 1, "pages": []int{1},
						"verdict": "wrong", "score": 0.0, "max_score": 5.0,
						"student_answer_latex": "错1", "comment": "错了",
					}},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-sl2", InputTokens: 50, OutputTokens: 10}}, verr
			},
		},
	}
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subA, BatchID: batchA, RunID: "run-a"}); err != nil {
		t.Fatalf("RunSubmission Part A failed: %v", err)
	}
	var remQR, remTeacherM, remStudentM int
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM question_results WHERE id = $1`, oldQR2).Scan(&remQR)
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE id = $1`, tMistakeOld).Scan(&remTeacherM)
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE id = $1`, sMistakeOld).Scan(&remStudentM)
	if remQR != 0 || remTeacherM != 0 || remStudentM != 0 {
		t.Fatalf("obsolete Q2 and its teacher/student mistakes must all be deleted: qr=%d teacherM=%d studentM=%d", remQR, remTeacherM, remStudentM)
	}
	if _, err := store.Get(ctx, retiredFigKey, 1024); err == nil {
		t.Fatalf("expected retired figure key %q cleaned up from storage", retiredFigKey)
	}

	// Part B: 6 concurrent free-grading submissions for the SAME teacher (auto draft paper + ai_usage_events + mistakes) -> zero 40P01 deadlock!
	const conc = 6
	type jobSpec struct {
		batchID string
		subID   string
		runID   string
	}
	specs := make([]jobSpec, conc)
	for i := 0; i < conc; i++ {
		bid, sid, rid := uuid.NewString(), uuid.NewString(), "run-conc-"+uuid.NewString()
		srcKey := "uploads/sl2-c-" + sid + ".jpg"
		_ = store.Put(ctx, srcKey, jpegBytes)
		mustExec(`INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, solve_before_grade, recheck_mode, created_at) VALUES ($1,$2,'并发自由直批',$3,'','[]'::jsonb,'',false,'off',$4)`,
			bid, teacherID, provID, now)
		mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at) VALUES ($1,$2,'生',$3::jsonb,0,'queued',$4,$5,$5)`,
			sid, bid, `[{"key":"`+srcKey+`","name":"p1.jpg","mime":"image/jpeg","size":22}]`, rid, now)
		specs[i] = jobSpec{batchID: bid, subID: sid, runID: rid}
	}
	startCh := make(chan struct{})
	var wg sync.WaitGroup
	errs := make([]error, conc)
	for i := 0; i < conc; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startCh
			errs[idx] = worker.RunSubmission(ctx, queue.GradeSubmissionArgs{
				SubmissionID: specs[idx].subID, BatchID: specs[idx].batchID, RunID: specs[idx].runID,
			})
		}(i)
	}
	close(startCh)
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("concurrent free-grading submission %d failed (deadlock/error): %v", i, err)
		}
	}
	var usageCnt int
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id = $1`, teacherID).Scan(&usageCnt)
	if usageCnt < conc+1 {
		t.Fatalf("expected at least %d ai_usage_events persisted, got %d", conc+1, usageCnt)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeftPG_RecheckRetryPreservesHardGateAndPrimaryNeedsReview(t *testing.T) {
	pg, box, store, pyClient, workDir, jpegBytes := newShiftLeftTestWorkerEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	teacherID, provID, batchID, subID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	encKey, _ := box.Seal("sk-sl-pg4", provID)
	srcKey := "uploads/sl4.jpg"
	_ = store.Put(ctx, srcKey, jpegBytes)
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'sl4_t','teacher','h',$2::jsonb,$3)`,
		teacherID, `{"providerId":"`+provID+`","helperProviderId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-sl4',$3,false,'off',$4)`,
		provID, teacherID, encKey, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, solve_before_grade, recheck_mode, created_at) VALUES ($1,$2,'补跑盲审防洗白',$3,'','[]'::jsonb,'',false,'smart',$4)`,
		batchID, teacherID, provID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at) VALUES ($1,$2,'生4',$3::jsonb,0,'queued','run-sl4',$4,$4)`,
		subID, batchID, `[{"key":"`+srcKey+`","name":"p1.jpg","mime":"image/jpeg","size":22}]`, now)

	deps := &WorkerDeps{
		Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient, WorkDir: workDir,
		AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			v, verr := req.Validate(map[string]any{
				"results": []map[string]any{
					{"question_no": "1", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4.0, "max_score": 4.0, "student_answer_latex": "x=9", "comment": "初审存疑", "needs_review": true},
					{"question_no": "2", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4.0, "max_score": 4.0, "student_answer_latex": "y=3", "comment": "ok", "needs_review": false},
					{"question_no": "2", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4.0, "max_score": 4.0, "student_answer_latex": "y=3", "comment": "ok", "needs_review": false},
				},
			})
			return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-sl4"}}, verr
		},
		RecheckAskOverride: func(context.Context, agent.RunRequest) (*agent.RunResult, error) {
			return nil, context.DeadlineExceeded
		},
	}
	if err := (&GradeSubmissionWorker{Deps: deps}).RunSubmission(ctx, queue.GradeSubmissionArgs{
		SubmissionID: subID, BatchID: batchID, RunID: "run-sl4",
	}); err != nil {
		t.Fatalf("pass 1 grade failed: %v", err)
	}

	var qr1ID, qr2ID string
	var ev1Raw, ev2Raw []byte
	_ = pg.Pool.QueryRow(ctx, `SELECT id, review_evidence FROM question_results WHERE submission_id = $1 AND question_no = '1'`, subID).Scan(&qr1ID, &ev1Raw)
	_ = pg.Pool.QueryRow(ctx, `SELECT id, review_evidence FROM question_results WHERE submission_id = $1 AND question_no = '2'`, subID).Scan(&qr2ID, &ev2Raw)
	var ev1, ev2 ReviewEvidence
	_ = json.Unmarshal(ev1Raw, &ev1)
	_ = json.Unmarshal(ev2Raw, &ev2)
	if !ev1.PrimaryNeedsReview || ev2.HardGateReason != "same_window_duplicate" {
		t.Fatalf("expected persisted flags before retry: ev1=%+v ev2=%+v", ev1, ev2)
	}

	// Pass 2: recheck-incomplete retry with agreeing blind recheck MUST NOT wash Q1 or Q2 to ok!
	for _, tc := range []struct {
		id  string
		ans string
	}{{qr1ID, "x=9"}, {qr2ID, "y=3"}} {
		reqID := "retry-" + tc.id
		mustExec(`UPDATE question_results SET status = 'regrading', regrade_options = $2::jsonb WHERE id = $1`,
			tc.id, mustMarshalNoEscape(RegradeOptions{RecheckOnly: true, RequestID: &reqID}))
		ans := tc.ans
		deps.RecheckAskOverride = func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			v, verr := req.Validate(map[string]any{
				"reading": ans, "verdict": "correct", "score": 4.0, "max_score": 4.0,
				"issues": []string{}, "comment": "同意", "step_scores": []any{}, "part_results": []any{},
				"intentSummary": "", "questionToTeacher": "",
			})
			return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-sl4"}}, verr
		}
		if err := (&RegradeQuestionWorker{Deps: deps}).RunRegrade(ctx, queue.RegradeQuestionArgs{
			ResultID: tc.id, RequestID: reqID,
		}); err != nil {
			t.Fatalf("retry recheck failed for %s: %v", tc.id, err)
		}
		var st, rcSt string
		_ = pg.Pool.QueryRow(ctx, `SELECT status, recheck_status FROM question_results WHERE id = $1`, tc.id).Scan(&st, &rcSt)
		if st != "needs_review" || rcSt != "agreed" {
			t.Fatalf("retry recheck washed protected row %s: status=%q recheck_status=%q", tc.id, st, rcSt)
		}
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeftPG_FailRegradeTxTriggersBatchConsensusRecall(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	teacherID, batchID := uuid.NewString(), uuid.NewString()
	subA, subB, qrA, qrB := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	reqID := "fail-consensus-req"
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'sl5_t','teacher','h','{}'::jsonb,$2)`, teacherID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, created_at) VALUES ($1,$2,'失败重批共识',$3,'[]'::jsonb,'',$4)`, batchID, teacherID, "", now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		($1,$3,'生A','[]'::jsonb,1,'done',$4,$4),
		($2,$3,'生B','[]'::jsonb,1,'done',$4,$4)`, subA, subB, batchID, now)
	mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, regrade_options, updated_at) VALUES
		($1,$3,0,'1',1,'[1]'::jsonb,'wrong',0,5,'regrading','x=5',$5::jsonb,$6),
		($2,$4,0,'1',1,'[1]'::jsonb,'correct',5,5,'ok','x=5',NULL,$6)`,
		qrA, qrB, subA, subB, mustMarshalNoEscape(RegradeOptions{RequestID: &reqID}), now)

	if err := FailRegradeTx(ctx, pg.Pool, nil, qrA, reqID, "upstream timeout"); err != nil {
		t.Fatalf("FailRegradeTx failed: %v", err)
	}
	var stA, stB string
	var evBRaw []byte
	_ = pg.Pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id = $1`, qrA).Scan(&stA)
	_ = pg.Pool.QueryRow(ctx, `SELECT status, review_evidence FROM question_results WHERE id = $1`, qrB).Scan(&stB, &evBRaw)
	if stA != "needs_review" || stB != "needs_review" {
		t.Fatalf("expected FailRegradeTx to revert qrA and recall conflicting qrB: stA=%q stB=%q", stA, stB)
	}
	var evB ReviewEvidence
	_ = json.Unmarshal(evBRaw, &evB)
	if evB.DecisionSource != "cohort_consensus" {
		t.Fatalf("expected qrB recalled via cohort_consensus, got %+v", evB)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestShiftLeftPG_SingleRegradePreservesSiblingWarningsWithoutUUIDLeak(t *testing.T) {
	pg, box, store, pyClient, workDir, jpegBytes := newShiftLeftTestWorkerEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	teacherID, provID, paperID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	pi1, pi2, pi3 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	batchID, subID := uuid.NewString(), uuid.NewString()
	qr1, qr2, qr3 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	reqID := "regrade-slotkey-req"
	encKey, _ := box.Seal("sk-sl-pg6", provID)

	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'sl6_t','teacher','h',$2::jsonb,$3)`,
		teacherID, `{"providerId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-sl6',$3,false,'off',$4)`,
		provID, teacherID, encKey, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at) VALUES ($1,$2,'空间护栏卷','math','[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`,
		paperID, teacherID, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, created_at, updated_at) VALUES
		($1,$4,'verified','math','fill',5,'题1','1','official',$5,$5),
		($2,$4,'verified','math','fill',5,'题2','2','official',$5,$5),
		($3,$4,'verified','math','fill',5,'题3','3','official',$5,$5)`, pi1, pi2, pi3, teacherID, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		($1,$4,$1,$5,0,'1',5,$6,$6), ($2,$4,$2,$5,1,'2',5,$6,$6), ($3,$4,$3,$5,2,'3',5,$6,$6)`, pi1, pi2, pi3, paperID, teacherID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, paper_id, provider_id, reference_text, reference_files, instructions, recheck_mode, created_at) VALUES ($1,$2,'单题重批护栏',$3,$4,'','[]'::jsonb,'','off',$5)`,
		batchID, teacherID, paperID, provID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, created_at, updated_at) VALUES ($1,$2,'生6','[]'::jsonb,1,'done',$3,$3)`,
		subID, batchID, now)
	_ = store.Put(ctx, SubmissionPageKey(subID, 1, "full"), jpegBytes)
	_ = store.Put(ctx, SubmissionPageKey(subID, 1, "preview"), jpegBytes)

	// Q2 and Q3 overlap on page 1; Q1 is being regraded and will overlap Q2.
	reg2 := mustMarshalNoEscape([]AnswerRegion{{Page: 1, BBox: [4]float64{100, 400, 900, 650}, Kind: "work", Warning: "与第 3 题在第 1 页作答框高度重叠，切片可能包含邻题内容"}})
	reg3 := mustMarshalNoEscape([]AnswerRegion{{Page: 1, BBox: [4]float64{100, 420, 900, 670}, Kind: "work", Warning: "与第 2 题在第 1 页作答框高度重叠，切片可能包含邻题内容"}})
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, answer_regions, regrade_options, updated_at) VALUES
		($1,$4,$5,$5,$5,0,'1',1,'[1]'::jsonb,'correct',5,5,'regrading','1','[]'::jsonb,$10::jsonb,$11),
		($2,$4,$6,$6,$6,1,'2',1,'[1]'::jsonb,'correct',5,5,'ok','2',$8::jsonb,NULL,$11),
		($3,$4,$7,$7,$7,2,'3',1,'[1]'::jsonb,'correct',5,5,'ok','3',$9::jsonb,NULL,$11)`,
		qr1, qr2, qr3, subID, pi1, pi2, pi3, reg2, reg3, mustMarshalNoEscape(RegradeOptions{RequestID: &reqID}), now)

	worker := &RegradeQuestionWorker{
		Deps: &WorkerDeps{
			Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient, WorkDir: workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{{
						"question_no": "1", "page": 1, "pages": []int{1},
						"verdict": "correct", "score": 5.0, "max_score": 5.0, "student_answer_latex": "1",
						"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{100, 410, 900, 660}, "kind": "work"}},
					}},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-sl6"}}, verr
			},
		},
	}
	if err := worker.RunRegrade(ctx, queue.RegradeQuestionArgs{ResultID: qr1, RequestID: reqID}); err != nil {
		t.Fatalf("RunRegrade failed: %v", err)
	}
	readWarn := func(id string) string {
		var raw []byte
		_ = pg.Pool.QueryRow(ctx, `SELECT answer_regions FROM question_results WHERE id = $1`, id).Scan(&raw)
		var regs []AnswerRegion
		_ = json.Unmarshal(raw, &regs)
		if len(regs) == 0 {
			return ""
		}
		return regs[0].Warning
	}
	w1, w2, w3 := readWarn(qr1), readWarn(qr2), readWarn(qr3)
	if w1 == "" || w2 == "" || w3 == "" {
		t.Fatalf("single regrade erased sibling or target warnings: w1=%q w2=%q w3=%q", w1, w2, w3)
	}
	for _, w := range []string{w1, w2, w3} {
		if strings.Contains(w, pi1) || strings.Contains(w, pi2) || strings.Contains(w, pi3) {
			t.Fatalf("UUID leaked into warning message: %q", w)
		}
	}
	if !strings.Contains(w1, "第 2 题") || !strings.Contains(w3, "第 2 题") {
		t.Fatalf("expected human-readable question numbers in warnings: w1=%q w3=%q", w1, w3)
	}
}
