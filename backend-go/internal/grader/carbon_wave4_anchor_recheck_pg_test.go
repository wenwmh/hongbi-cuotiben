package grader

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_CorrectionProtectionOnWorkerRollbackPG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, studentID := uuid.NewString(), uuid.NewString()
	clsID, paperID, q1ID, q2ID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	batchHideID, subHideID, qr1ID, qr2ID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	mWithCorrID, mNoCorrID := uuid.NewString(), uuid.NewString()

	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, stmt)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w4_rb_t','teacher','h','{}'::jsonb,$3), ($2,'w4_rb_s','student','h','{}'::jsonb,$3)`,
		teacherID, studentID, now)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'订正保护班','667788',$3)`, clsID, teacherID, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at) VALUES ($1,$2,'卷','math','[]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`,
		paperID, teacherID, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, created_at, updated_at) VALUES
		($1,$3,'verified','math','fill',5,'题1','5','解析1','official',$4,$4),
		($2,$3,'verified','math','fill',5,'题2','6','解析2','official',$4,$4)`, q1ID, q2ID, teacherID, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		($1,$3,$1,$4,0,'1',5,$5,$5), ($2,$3,$2,$4,1,'2',5,$5,$5)`, q1ID, q2ID, paperID, teacherID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, reference_text, reference_files, instructions, created_at) VALUES
		($1,$2,'隐答批',$3,$4,true,false,'','[]'::jsonb,'',$5)`, batchHideID, teacherID, clsID, paperID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		($1,$2,$3,'生','[]'::jsonb,1,'done',$4,$4)`, subHideID, batchHideID, studentID, now)
	// Both question_results rolled back to correct -> triggers rollbackStudentMistakesOnCorrectTx!
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		($1,$3,$4,$4,$4,0,'1',1,'[1]'::jsonb,'correct',5,5,'ok','5',$6),
		($2,$3,$5,$5,$5,1,'2',1,'[1]'::jsonb,'correct',5,5,'ok','6',$6)`, qr1ID, qr2ID, subHideID, q1ID, q2ID, now)

	corrsJSON := `[{"createdAt":"2027-01-01T00:00:00.000Z","answer":"重新计算得5","note":"我懂了","imageKey":"mistakes/corr-keep.jpg","imageMime":"image/jpeg","aiReview":{"verdict":"correct","summary":"秘密解析总结","missingPoints":["要点1"],"suggestMastered":true,"model":"m","checkedAt":"2027-01-01T00:01:00.000Z"}}]`
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, figure_image_key, corrections, created_at, updated_at) VALUES
		($1,$3,$4,$6,$6,$8::jsonb,'第 1 题','题1原题干','错','SECRET_OLD_ANAL','figs/keep1.jpg',$10::jsonb,$11,$11),
		($2,$3,$5,$7,$7,$9::jsonb,'第 2 题','题2原题干','错','SECRET_OLD_ANAL','figs/retire2.jpg','[]'::jsonb,$11,$11)`,
		mWithCorrID, mNoCorrID, studentID, qr1ID, qr2ID, q1ID, q2ID, `["`+qr1ID+`"]`, `["`+qr2ID+`"]`, corrsJSON, now)

	q := sqlcgen.New(pg.Pool)
	r1, _ := q.GetQuestionResultByID(ctx, qr1ID)
	r2, _ := q.GetQuestionResultByID(ctx, qr2ID)

	out1, err := SyncMistakeTx(ctx, q, studentID, r1, nil, false, nil, true)
	if err != nil {
		t.Fatalf("SyncMistakeTx rollback with corrections: %v", err)
	}
	if len(out1.RetiredCorrectionKeys) != 0 || len(out1.RetiredFigureKeys) != 0 {
		t.Fatalf("must NOT retire correction or figure keys when student has corrections: %+v", out1)
	}
	var qrPtr, pqPtr *string
	var ana, stem string
	var histRaw, corrsRaw []byte
	if err := pg.Pool.QueryRow(ctx, `SELECT question_result_id, paper_question_id, stem_latex, analysis_latex, history_result_ids, corrections FROM mistakes WHERE id = $1`, mWithCorrID).
		Scan(&qrPtr, &pqPtr, &stem, &ana, &histRaw, &corrsRaw); err != nil {
		t.Fatalf("student mistake with corrections was deleted: %v", err)
	}
	if qrPtr != nil || pqPtr != nil || stem != "题1原题干" || ana != "" || string(histRaw) != "[]" {
		t.Fatalf("unexpected retained mistake fields: qr=%v pq=%v stem=%q ana=%q hist=%s", qrPtr, pqPtr, stem, ana, string(histRaw))
	}
	parsedCorrs := parseCorrectionsJSON(corrsRaw)
	if len(parsedCorrs) != 1 || derefStr(parsedCorrs[0].ImageKey) != "mistakes/corr-keep.jpg" || parsedCorrs[0].AIReview == nil {
		t.Fatalf("student correction image/entry lost: %s", string(corrsRaw))
	}
	rev := parsedCorrs[0].AIReview
	if rev.Verdict != "partial" || rev.Summary != "" || len(rev.MissingPoints) != 0 || rev.SuggestMastered {
		t.Fatalf("expected aiReview scrubbed when !batchShowAnswers, got %+v", rev)
	}

	// Mistake without corrections is still deleted and its figure retired.
	out2, err := SyncMistakeTx(ctx, q, studentID, r2, nil, false, nil, true)
	if err != nil {
		t.Fatalf("SyncMistakeTx rollback without corrections: %v", err)
	}
	if len(out2.RetiredFigureKeys) != 1 || out2.RetiredFigureKeys[0] != "figs/retire2.jpg" {
		t.Fatalf("expected figure key retired for correction-less mistake: %+v", out2)
	}
	var cnt2 int
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE id = $1`, mNoCorrID).Scan(&cnt2)
	if cnt2 != 0 {
		t.Fatalf("expected correction-less mistake deleted, got %d", cnt2)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_PlaceholderQuestionNoNeedsReviewCountAndReportGatePG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, batchID, subID, qr1ID, qrPhID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w4_ph_t','teacher','h','{}'::jsonb,$2)`, teacherID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, created_at) VALUES ($1,$2,'占位题号门禁','','[]'::jsonb,'',$3)`, batchID, teacherID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, needs_review_count, created_at, updated_at) VALUES ($1,$2,'答卷A','[]'::jsonb,1,'done',0,$3,$3)`, subID, batchID, now)
	mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		($1,$3,0,'1',1,'[1]'::jsonb,'correct',5,5,'ok','5',$4),
		($2,$3,1,'未识别题号',1,'[1]'::jsonb,'correct',5,5,'ok','x=1',$4)`, qr1ID, qrPhID, subID, now)

	q := sqlcgen.New(pg.Pool)
	sub, err := q.GetSubmissionByID(ctx, subID)
	if err != nil {
		t.Fatal(err)
	}
	updated, _, _, err := RecomputeSubmissionTx(ctx, q, sub, "done", "批改完成", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if updated.NeedsReviewCount != 1 {
		t.Fatalf("expected placeholder question_no counted in needs_review_count=1, got %d", updated.NeedsReviewCount)
	}
	settled, gate, err := ReadReportRows(ctx, pg.Pool, batchID, teacherID)
	if err != nil {
		t.Fatal(err)
	}
	if gate.CanGenerate || len(gate.Blockers) != 1 || gate.Blockers[0].ResultID != qrPhID || gate.Blockers[0].QuestionNo != "未识别题号" {
		t.Fatalf("ReadReportRows must block placeholder question_no: canGen=%v blockers=%+v settled=%+v", gate.CanGenerate, gate.Blockers, settled)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_FormalPaperMissingTruthAnchorAndBlindRecheckPG16(t *testing.T) {
	// 1. Unit checks: ShouldAdversarialRecheck & SelectRecheckCandidates (truth-less objective + multi-module slot lookup).
	truthlessChoice := &StandardItem{PaperItemID: "slot-1", No: "1", Kind: "choice", MaxScore: 3, AnswerLatex: ""}
	if !ShouldAdversarialRecheck(GradedQuestion{PaperItemID: "slot-1", QuestionNo: "1", Verdict: "correct", Score: floatPtr(3), MaxScore: 3, Status: "ok"}, truthlessChoice) {
		t.Fatal("truth-less 3-pt choice non-blank row MUST trigger adversarial recheck")
	}
	if ShouldAdversarialRecheck(GradedQuestion{PaperItemID: "slot-1", QuestionNo: "1", Verdict: "blank", Score: floatPtr(0), MaxScore: 3, Status: "ok"}, truthlessChoice) {
		t.Fatal("blank row on 3-pt choice should not trigger truth-less recheck")
	}
	if !ShouldAdversarialRecheck(GradedQuestion{QuestionNo: "2", Verdict: "correct", Score: floatPtr(2), MaxScore: 2, Status: "ok"}, nil) {
		t.Fatal("nil standard non-blank 2-pt row MUST trigger adversarial recheck")
	}
	withTruthChoice := &StandardItem{PaperItemID: "slot-m1", No: "1", Kind: "choice", MaxScore: 3, AnswerLatex: "A"}
	writtenM2 := &StandardItem{PaperItemID: "slot-m2", No: "1", Kind: "written", MaxScore: 4, AnswerLatex: "8", Rubric: []RubricItem{{ID: "r1", Step: "解", Points: 4}}}
	stdMap := map[string]*StandardItem{
		"1":            withTruthChoice,
		"slot:slot-m1": withTruthChoice,
		"slot:slot-m2": writtenM2,
	}
	cands := SelectRecheckCandidates([]GradedQuestion{
		{PaperItemID: "slot-m1", QuestionNo: "1", Verdict: "correct", Score: floatPtr(3), MaxScore: 3, Status: "ok"},
		{PaperItemID: "slot-m2", QuestionNo: "1", Verdict: "correct", Score: floatPtr(4), MaxScore: 4, Status: "ok"},
	}, stdMap, 10)
	if len(cands) != 1 || cands[0].Row.PaperItemID != "slot-m2" {
		t.Fatalf("SelectRecheckCandidates must match by PaperItemID first without stdByNorm['1'] collision: %+v", cands)
	}

	// 2. PG16 end-to-end: Formal paper with Q1 (official answer "A") + Q2 (answer_source='none', empty answer/analysis/rubric)
	//    + solve_before_grade=true -> runs SolveBeforeGrade, preserves Q1="A", backfills Q2 from DraftStandard with conflict flag!
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	box, err := crypto.NewSecretBox(strings.Repeat("3", 64))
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
					FullRelPath: filepath.ToSlash(filepath.Join(req.OutputDir, "p1_full.jpg")), PreviewRelPath: filepath.ToSlash(filepath.Join(req.OutputDir, "p1_preview.jpg")),
				}},
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer pySrv.Close()
	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer pyClient.Close()

	teacherID, provID, paperID, q1ID, q2ID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	batchID, subID := uuid.NewString(), uuid.NewString()
	encKey, _ := box.Seal("sk-formal-anchor", provID)
	srcKey := "uploads/formal-anchor.jpg"
	_ = store.Put(ctx, srcKey, jpegBytes)

	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w4_fa_t','teacher','h',$2::jsonb,$3)`, teacherID, `{"providerId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-fa',$3,false,'off',$4)`, provID, teacherID, encKey, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at) VALUES ($1,$2,'无答案正式卷','math','[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`, paperID, teacherID, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, rubric, parts, created_at, updated_at) VALUES
		($1,$3,'verified','math','choice',3,'已知题1','A','官方解析','official','[]'::jsonb,'[]'::jsonb,$4,$4),
		($2,$3,'candidate','math','fill',4,'无答案题2','','','none','[]'::jsonb,'[]'::jsonb,$4,$4)`, q1ID, q2ID, teacherID, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		($1,$3,$1,$4,0,'1',3,$5,$5), ($2,$3,$2,$4,1,'2',4,$5,$5)`, q1ID, q2ID, paperID, teacherID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, paper_id, provider_id, reference_text, reference_files, instructions, solve_before_grade, recheck_mode, created_at) VALUES
		($1,$2,'正式卷缺真值定锚',$3,$4,'','[]'::jsonb,'',true,'off',$5)`, batchID, teacherID, paperID, provID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at) VALUES
		($1,$2,'生1',$3::jsonb,0,'queued','run-fa-1',$4,$4)`, subID, batchID, `[{"key":"`+srcKey+`","name":"p1.jpg","mime":"image/jpeg","size":22}]`, now)

	q := sqlcgen.New(pg.Pool)
	bRow, _ := q.GetBatchByID(ctx, batchID)
	if !needsSolveBeforeGradeLive(ctx, q, bRow) {
		t.Fatal("needsSolveBeforeGradeLive MUST return true for formal paper with missing-truth slots when solve_before_grade=true")
	}

	var solveRan atomic.Bool
	var gradingSawQ1, gradingSawQ2 bool
	worker := &GradeSubmissionWorker{
		Deps: &WorkerDeps{
			Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient, WorkDir: workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				if strings.Contains(req.SystemPrompt, "独立求解") {
					solveRan.Store(true)
					v, verr := req.Validate(map[string]any{
						"questions": []map[string]any{
							{"no": "1", "kind": "choice", "maxScore": 3, "stemLatex": "已知题1", "answerLatex": "D", "analysisLatex": "AI乱猜"},
							{"no": "2", "kind": "fill", "maxScore": 4, "stemLatex": "无答案题2", "answerLatex": "42", "analysisLatex": "定锚解得42\n[多窗口定锚答案冲突待核]"},
						},
					})
					return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-fa"}}, verr
				}
				// Verify grading prompt kept formal Q1="A" (NOT overwritten by "D") AND backfilled Q2="42"!
				gradingSawQ1 = strings.Contains(req.SystemPrompt, `"answerLatex":"A"`) && !strings.Contains(req.SystemPrompt, `"answerLatex":"D"`)
				gradingSawQ2 = strings.Contains(req.SystemPrompt, `"answerLatex":"42"`)
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{
						{"question_no": "1", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 3.0, "max_score": 3.0, "student_answer_latex": "A", "selected_option": "A", "comment": "对"},
						{"question_no": "2", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4.0, "max_score": 4.0, "student_answer_latex": "42", "comment": "对"},
					},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-fa"}}, verr
			},
		},
	}
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subID, BatchID: batchID, RunID: "run-fa-1"}); err != nil {
		t.Fatalf("formal paper missing-truth RunSubmission failed: %v", err)
	}
	if !solveRan.Load() || !gradingSawQ1 || !gradingSawQ2 {
		t.Fatalf("formal paper anchor backfill mismatch: solveRan=%v sawQ1=%v sawQ2=%v", solveRan.Load(), gradingSawQ1, gradingSawQ2)
	}
	// Q1 must be status='ok'; Q2 inherited HasConflict from DraftStandard so G1-2 holds Q2 in status='needs_review'!
	var st1, st2 string
	_ = pg.Pool.QueryRow(ctx, `SELECT status FROM question_results WHERE submission_id = $1 AND question_no = '1'`, subID).Scan(&st1)
	_ = pg.Pool.QueryRow(ctx, `SELECT status FROM question_results WHERE submission_id = $1 AND question_no = '2'`, subID).Scan(&st2)
	if st1 != "ok" || st2 != "needs_review" {
		t.Fatalf("expected Q1=ok and Q2=needs_review (backfilled conflict flag), got Q1=%q Q2=%q", st1, st2)
	}
}
