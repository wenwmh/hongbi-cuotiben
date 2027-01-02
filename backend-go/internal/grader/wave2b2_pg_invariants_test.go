package grader

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2PG_DetectedStudentNamePersistAndNoOverwrite(t *testing.T) {
	pg, box, store, pyClient, workDir, jpegBytes := newShiftLeftTestWorkerEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	teacherID, provID, batchID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	subClean, subExisting, subNoise := uuid.NewString(), uuid.NewString(), uuid.NewString()
	encKey, _ := box.Seal("sk-w2b2-name", provID)
	srcKey := "uploads/w2b2-name.jpg"
	_ = store.Put(ctx, srcKey, jpegBytes)
	srcJSON := `[{"key":"` + srcKey + `","name":"S01.jpg","mime":"image/jpeg","size":10000}]`

	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w2b2_name_t','teacher','h',$2::jsonb,$3)`,
		teacherID, `{"providerId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-w2b2',$3,false,'off',$4)`,
		provID, teacherID, encKey, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, solve_before_grade, recheck_mode, created_at) VALUES ($1,$2,'八年级数学出门考',$3,'','[]'::jsonb,'',false,'off',$4)`,
		batchID, teacherID, provID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, detected_student_name, created_at, updated_at) VALUES
		($1,$4,'S01.jpg',$5::jsonb,0,'queued','run-1',NULL,$6,$6),
		($2,$4,'S02.jpg',$5::jsonb,0,'queued','run-2','已有姓名',$6,$6),
		($3,$4,'S03.jpg',$5::jsonb,0,'queued','run-3',NULL,$6,$6)`,
		subClean, subExisting, subNoise, batchID, srcJSON, now)

	emitName := ""
	worker := &GradeSubmissionWorker{
		Deps: &WorkerDeps{
			Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient, WorkDir: workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"detected_student_name": emitName,
					"results": []map[string]any{{
						"question_no": "1", "page": 1, "pages": []int{1},
						"verdict": "correct", "score": 5.0, "max_score": 5.0, "student_answer_latex": "5",
					}},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-w2b2"}}, verr
			},
		},
	}

	emitName = "姓名：陈思远"
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subClean, BatchID: batchID, RunID: "run-1"}); err != nil {
		t.Fatalf("subClean RunSubmission: %v", err)
	}
	emitName = "姓名：不应覆盖"
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subExisting, BatchID: batchID, RunID: "run-2"}); err != nil {
		t.Fatalf("subExisting RunSubmission: %v", err)
	}
	emitName = "八年级数学出门考"
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subNoise, BatchID: batchID, RunID: "run-3"}); err != nil {
		t.Fatalf("subNoise RunSubmission: %v", err)
	}

	readName := func(id string) *string {
		var n *string
		_ = pg.Pool.QueryRow(ctx, `SELECT detected_student_name FROM submissions WHERE id = $1`, id).Scan(&n)
		return n
	}
	if got := derefStr(readName(subClean)); got != "陈思远" {
		t.Fatalf("subClean detected_student_name = %q, want 陈思远", got)
	}
	if got := derefStr(readName(subExisting)); got != "已有姓名" {
		t.Fatalf("subExisting detected_student_name overwritten to %q, want 已有姓名", got)
	}
	if got := readName(subNoise); got != nil && *got != "" {
		t.Fatalf("subNoise non-name title must not be persisted, got %q", *got)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2PG_LoadStandardPagesUsesSourcePageAndSlotID(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	ownerID, paperID, batchID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	piM1, piM2, piFig := uuid.NewString(), uuid.NewString(), uuid.NewString()
	dp3ID, sr3ID := uuid.NewString(), uuid.NewString()
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w2b2_pages_t','teacher','h','{}'::jsonb,$2)`, ownerID, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at) VALUES ($1,$2,'纯文字多模块卷','math','[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,3,'done','library',$3,$3)`, paperID, ownerID, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, created_at, updated_at) VALUES
		($1,$4,'verified','math','fill',4,'模块1纯文字题1','1','official',$5,$5),
		($2,$4,'verified','math','fill',4,'模块2纯文字题1','2','official',$5,$5),
		($3,$4,'verified','math','fill',4,'传统有图题3','3','official',$5,$5)`, piM1, piM2, piFig, ownerID, now)
	// piM1 (No="1") on source_page=1, piM2 (No="1") on source_page=2 (ZERO spatial_regions!), piFig (No="3") has NULL source_page but spatial_region on page 3.
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, source_page, created_at, updated_at) VALUES
		($1,$4,$1,$5,0,'1',4,1,$6,$6),
		($2,$4,$2,$5,1,'1',4,2,$6,$6),
		($3,$4,$3,$5,2,'3',4,NULL,$6,$6)`, piM1, piM2, piFig, paperID, ownerID, now)
	mustExec(`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no, width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at) VALUES ($1,'paper',$2,$2,3,0,3,1000,1400,0,'k3','k3p',$3)`, dp3ID, paperID, now)
	mustExec(`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, verification_status, created_at, updated_at) VALUES ($1,$2,'question_stem_figure',$3,'','[0,0,500,500]'::jsonb,'verified',$4,$4)`, sr3ID, dp3ID, piFig, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, paper_id, reference_text, reference_files, instructions, created_at) VALUES ($1,$2,'缺页识别批',$3,'','[]'::jsonb,'',$4)`, batchID, ownerID, paperID, now)

	tx, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	b, err := sqlcgen.New(tx).GetBatchByID(ctx, batchID)
	if err != nil {
		t.Fatal(err)
	}
	stds := []StandardItem{
		{PaperItemID: piM1, No: "1", MaxScore: 4},
		{PaperItemID: piM2, No: "1", MaxScore: 4},
		{PaperItemID: piFig, No: "3", MaxScore: 4},
	}
	if err := loadStandardPages(ctx, tx, b, true, stds); err != nil {
		t.Fatalf("loadStandardPages: %v", err)
	}
	if stds[0].Page != 1 || stds[1].Page != 2 || stds[2].Page != 3 {
		t.Fatalf("expected pages [1,2,3] via source_page + slot_id + spatial_regions fallback, got [%d,%d,%d]", stds[0].Page, stds[1].Page, stds[2].Page)
	}
	// Student only submitted page 1 (missing page 2 & 3): piM2 & piFig MUST be flagged missing-page instead of AI-missed!
	reconciled, _ := reconcileOnPages(map[string]GradedQuestion{
		"slot:" + piM1: {PaperItemID: piM1, QuestionNo: "1", Page: 1, Pages: []int{1}, Verdict: "correct", Score: floatPtr(4), MaxScore: 4, Status: "ok"},
	}, stds, true, map[int]bool{1: true})
	if !reconciled[1].HasIncompletePages || !strings.Contains(reconciled[1].Comment, "疑似缺页") ||
		!reconciled[2].HasIncompletePages || !strings.Contains(reconciled[2].Comment, "疑似缺页") {
		t.Fatalf("missing pure-text multi-module or spatial pages misclassified as AI-missed: %+v", reconciled)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2PG_NeedsConfirmationGateAndTerminalReleaseProtection(t *testing.T) {
	pg, box, store, pyClient, workDir, jpegBytes := newShiftLeftTestWorkerEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	teacherID, studentID, provID, clsID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	encKey, _ := box.Seal("sk-w2b2-gate", provID)
	srcKey := "uploads/w2b2-gate.jpg"
	_ = store.Put(ctx, srcKey, jpegBytes)
	srcJSON := `[{"key":"` + srcKey + `","name":"p1.jpg","mime":"image/jpeg","size":10000}]`

	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w2b2_gate_t','teacher','h',$3::jsonb,$4),($2,'w2b2_gate_s','student','h','{}'::jsonb,$4)`,
		teacherID, studentID, `{"providerId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-gate',$3,false,'off',$4)`,
		provID, teacherID, encKey, now)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'闸门班','778899',$3)`, clsID, teacherID, now)

	// 1. Batch with preset RequireConfirmation=true + missing answer -> status="needs_confirmation", RunSubmission pauses without failing!
	bConfirm, subConfirm := uuid.NewString(), uuid.NewString()
	presetDS := mustMarshalNoEscape(DraftStandard{Status: "failed", UpdatedAt: FormatISOTime(now), RequireConfirmation: true, Questions: []DraftStandardQuestion{}})
	mustExec(`INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, solve_before_grade, recheck_mode, draft_standard, created_at) VALUES ($1,$2,'开批前预审批',$3,'','[]'::jsonb,'',true,'off',$4,$5)`,
		bConfirm, teacherID, provID, presetDS, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at) VALUES ($1,$2,'生1',$3::jsonb,0,'queued','run-c1',$4,$4)`,
		subConfirm, bConfirm, srcJSON, now)

	worker := &GradeSubmissionWorker{
		Deps: &WorkerDeps{
			Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient, WorkDir: workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"questions": []map[string]any{
						{"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "如图，在△ABC中求角", "answerLatex": ""},
					},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-gate"}}, verr
			},
		},
	}
	err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subConfirm, BatchID: bConfirm, RunID: "run-c1"})
	if !errors.Is(err, ErrDraftNeedsConfirmation) {
		t.Fatalf("expected ErrDraftNeedsConfirmation pause, got %v", err)
	}
	var rawDS []byte
	var subStatus string
	_ = pg.Pool.QueryRow(ctx, `SELECT draft_standard FROM batches WHERE id = $1`, bConfirm).Scan(&rawDS)
	_ = pg.Pool.QueryRow(ctx, `SELECT status FROM submissions WHERE id = $1`, subConfirm).Scan(&subStatus)
	ds := ParseDraftStandard(rawDS)
	if ds == nil || ds.Status != "needs_confirmation" || !ds.NeedsConfirmation || len(ds.AnchorBlockers) == 0 || len(ds.Questions) != 1 || ds.Questions[0].SlotID == "" {
		t.Fatalf("expected needs_confirmation with blockers and SlotID, got %+v", ds)
	}
	if subStatus != "grading" {
		t.Fatalf("suspended submission must stay in grading (not failed), got %q", subStatus)
	}

	// 2. Terminal release protection: offline published=true AND online returned submission block both finalizeSolveAnchorReady & FailSolveAnchorTx!
	tokOff, tokOn := "tok-off", "tok-on"
	ts := FormatISOTime(now)
	solvingOff := mustMarshalNoEscape(DraftStandard{Status: "solving", SolvingToken: &tokOff, SolvingStartedAt: &ts, UpdatedAt: ts})
	solvingOn := mustMarshalNoEscape(DraftStandard{Status: "solving", SolvingToken: &tokOn, SolvingStartedAt: &ts, UpdatedAt: ts})
	bPubOff, bRetOn, asgnOn, asubOn := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	mustExec(`INSERT INTO batches (id, owner_id, title, published, reference_text, reference_files, instructions, draft_standard, created_at) VALUES
		($1,$3,'离线已发布',true,'','[]'::jsonb,'',$4,$6),
		($2,$3,'在线已发还',true,'','[]'::jsonb,'',$5,$6)`, bPubOff, bRetOn, teacherID, solvingOff, solvingOn, now)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'作业','','open',$5,$5)`, asgnOn, teacherID, clsID, bRetOn, now)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, files, note, revision, state, submitted_at, updated_at) VALUES ($1,$2,$3,'[]'::jsonb,'',1,'returned',$4,$4)`, asubOn, asgnOn, studentID, now)

	for _, tc := range []struct {
		name string
		bid  string
		tok  string
	}{
		{"offline_published", bPubOff, tokOff},
		{"online_returned", bRetOn, tokOn},
	} {
		written, _, ferr := finalizeSolveAnchorReady(ctx, pg.Pool, tc.bid, "sub-x", tc.tok, []DraftStandardQuestion{{No: "1", AnswerLatex: "A"}})
		if ferr != nil || written {
			t.Fatalf("%s: finalizeSolveAnchorReady must safely abandon overwrite, written=%v err=%v", tc.name, written, ferr)
		}
		if err := FailSolveAnchorTx(ctx, pg.Pool, tc.bid, tc.tok, "boom"); err != nil {
			t.Fatalf("%s: FailSolveAnchorTx unexpected err=%v", tc.name, err)
		}
		var afterRaw []byte
		_ = pg.Pool.QueryRow(ctx, `SELECT draft_standard FROM batches WHERE id = $1`, tc.bid).Scan(&afterRaw)
		if afterDS := ParseDraftStandard(afterRaw); afterDS == nil || afterDS.Status != "solving" {
			t.Fatalf("%s: terminal batch draft_standard was mutated to %+v", tc.name, afterDS)
		}
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2PG_AnchorPriorityHealthyAndEarliestReady(t *testing.T) {
	pg, ownerID := setupAnchorPriorityTest(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	q := sqlcgen.New(pg.Pool)
	batchID := uuid.NewString()
	subLowRes, subEarlyGood, subLateGood := uuid.NewString(), uuid.NewString(), uuid.NewString()

	if _, err := pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, solve_before_grade, created_at) VALUES ($1,$2,'洁净选样','','[]'::jsonb,'',true,$3)`, batchID, ownerID, now); err != nil {
		t.Fatal(err)
	}
	lowFiles := `[{"mime":"image/jpeg","size":1000},{"mime":"image/jpeg","size":1000}]`
	goodFiles := `[{"mime":"image/jpeg","size":120000},{"mime":"image/jpeg","size":120000}]`
	if _, err := pg.Pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, rendered_page_set_id, created_at, updated_at) VALUES
		($1,$4,'低质卷',$5::jsonb,2,'grading','set-low',$7,$7),
		($2,$4,'最早健康卷',$6::jsonb,2,'grading','set-early',$8,$8),
		($3,$4,'较晚健康卷',$6::jsonb,2,'grading','set-late',$9,$9)`,
		subLowRes, subEarlyGood, subLateGood, batchID, lowFiles, goodFiles, now, now.Add(time.Second), now.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Pool.Exec(ctx, `INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no, width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at) VALUES
		($1,'submission',$4,'set-low',1,0,1,120,160,0,'k1','k1p',$7),
		($2,'submission',$5,'set-early',1,0,1,1200,1600,0,'k2','k2p',$8),
		($3,'submission',$6,'set-late',1,0,1,1200,1600,0,'k3','k3p',$9)`,
		uuid.NewString(), uuid.NewString(), uuid.NewString(),
		subLowRes, subEarlyGood, subLateGood,
		now, now.Add(time.Second), now.Add(5*time.Second)); err != nil {
		t.Fatal(err)
	}

	deferLow, err := shouldDeferAnchorToFullerSubmission(ctx, q, batchID, subLowRes)
	if err != nil || !deferLow {
		t.Fatalf("low-res/tiny-bytes sample must yield to healthy peer: defer=%v err=%v", deferLow, err)
	}
	deferLate, err := shouldDeferAnchorToFullerSubmission(ctx, q, batchID, subLateGood)
	if err != nil || !deferLate {
		t.Fatalf("later-rendered sample must yield to earliest-ready healthy peer: defer=%v err=%v", deferLate, err)
	}
	deferEarly, err := shouldDeferAnchorToFullerSubmission(ctx, q, batchID, subEarlyGood)
	if err != nil || deferEarly {
		t.Fatalf("earliest-ready healthy mode-page sample must NOT defer: defer=%v err=%v", deferEarly, err)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B2PG_RegradePrelockAndConsensusGroupEvidence(t *testing.T) {
	pg, box, store, pyClient, workDir, jpegBytes := newShiftLeftTestWorkerEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v", err)
		}
	}

	teacherID, provID, paperID, q1ID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	batchID, subA, subB, qrA, qrB := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	encKey, _ := box.Seal("sk-w2b2-cons", provID)
	reqID := "regrade-lock-1"

	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w2b2_cons_t','teacher','h',$2::jsonb,$3)`,
		teacherID, `{"providerId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-c',$3,false,'off',$4)`,
		provID, teacherID, encKey, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at) VALUES ($1,$2,'锁序卷','math','[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`, paperID, teacherID, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, created_at, updated_at) VALUES ($1,$2,'verified','math','fill',5,'题1','5','official',$3,$3)`, q1ID, teacherID, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES ($1,$2,$1,$3,0,'1',5,$4,$4)`, q1ID, paperID, teacherID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, paper_id, provider_id, reference_text, reference_files, instructions, recheck_mode, created_at) VALUES ($1,$2,'共识与锁序批',$3,$4,'','[]'::jsonb,'','off',$5)`, batchID, teacherID, paperID, provID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		($1,$3,'生A','[]'::jsonb,1,'done',$4,$4), ($2,$3,'生B','[]'::jsonb,1,'done',$4,$4)`, subA, subB, batchID, now)
	_ = store.Put(ctx, SubmissionPageKey(subA, 1, "full"), jpegBytes)
	_ = store.Put(ctx, SubmissionPageKey(subA, 1, "preview"), jpegBytes)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, regrade_options, updated_at) VALUES
		($1,$3,$5,$5,$5,0,'1',1,'[1]'::jsonb,'wrong',0,5,'regrading','x=7',$6::jsonb,$7),
		($2,$4,$5,$5,$5,0,'1',1,'[1]'::jsonb,'correct',5,5,'ok','x=7',NULL,$7)`,
		qrA, qrB, subA, subB, q1ID, mustMarshalNoEscape(RegradeOptions{RequestID: &reqID}), now)

	// Concurrently touch papers+questions in canonical order while RegradeQuestionWorker commits -> zero 40P01 deadlock!
	deps := &WorkerDeps{
		Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient, WorkDir: workDir,
		AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			v, verr := req.Validate(map[string]any{
				"results": []map[string]any{{
					"slot_id": q1ID, "question_no": "1", "page": 1, "pages": []int{1},
					"verdict": "wrong", "score": 0.0, "max_score": 5.0, "student_answer_latex": "x=7",
				}},
			})
			return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-c"}}, verr
		},
	}
	var wg sync.WaitGroup
	var lockErr error
	wg.Add(1)
	go func() {
		defer wg.Done()
		lockErr = runTxWithLockRetry(ctx, pg.Pool, func(_ pgx.Tx, q *sqlcgen.Queries) error {
			if _, err := q.LockBatchByID(ctx, batchID); err != nil {
				return err
			}
			if _, err := q.LockPaperByID(ctx, paperID); err != nil {
				return err
			}
			_, err := q.LockQuestionByID(ctx, q1ID)
			return err
		})
	}()
	if err := (&RegradeQuestionWorker{Deps: deps}).RunRegrade(ctx, queue.RegradeQuestionArgs{ResultID: qrA, RequestID: reqID}); err != nil {
		t.Fatalf("RunRegrade failed: %v", err)
	}
	wg.Wait()
	if lockErr != nil {
		t.Fatalf("concurrent paper/question lock failed: %v", lockErr)
	}

	// Consensus Rule C1 triggered between qrA (wrong, x=7) and qrB (correct, x=7):
	// both must have structured consensusGroupKey, canonicalAnswer, peerCount=2 in review_evidence!
	readEv := func(rid string) ReviewEvidence {
		var raw []byte
		if err := pg.Pool.QueryRow(ctx, `SELECT review_evidence FROM question_results WHERE id = $1`, rid).Scan(&raw); err != nil {
			t.Fatalf("read review_evidence %s: %v", rid, err)
		}
		var ev ReviewEvidence
		if err := json.Unmarshal(raw, &ev); err != nil {
			t.Fatalf("unmarshal review_evidence %s: %v (%s)", rid, err, string(raw))
		}
		return ev
	}
	evA, evB := readEv(qrA), readEv(qrB)
	if evA.ConsensusGroupKey == "" || evA.ConsensusGroupKey != evB.ConsensusGroupKey {
		t.Fatalf("expected matching consensusGroupKey across classmates, got A=%q B=%q", evA.ConsensusGroupKey, evB.ConsensusGroupKey)
	}
	if evA.CanonicalAnswer != "x=7" || evA.PeerCount != 2 || evB.PeerCount != 2 {
		t.Fatalf("unexpected structured consensus group summary: evA=%+v evB=%+v", evA, evB)
	}

	// Rule C2: 4 classmates answer "9" (wrong) against unverified AI DraftStandard answer "8" ->
	// all 4 recalled with identical consensusGroupKey, canonicalAnswer="9", peerCount=4!
	bC2 := uuid.NewString()
	dsC2 := mustMarshalNoEscape(DraftStandard{
		Status: "ready", UpdatedAt: FormatISOTime(now),
		Questions: []DraftStandardQuestion{{SlotID: "slot_1_1", No: "1", Kind: "fill", MaxScore: 4, AnswerLatex: "8", AnswerSource: "ai_generated"}},
	})
	mustExec(`INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, solve_before_grade, draft_standard, created_at) VALUES ($1,$2,'共识C2批','','[]'::jsonb,'',true,$3,$4)`,
		bC2, teacherID, dsC2, now)
	c2QRs := make([]string, 4)
	for i := 0; i < 4; i++ {
		sid, rid := uuid.NewString(), uuid.NewString()
		c2QRs[i] = rid
		mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, created_at, updated_at) VALUES ($1,$2,$3,'[]'::jsonb,1,'done',$4,$4)`, sid, bC2, "生"+string(rune('1'+i)), now)
		mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES ($1,$2,0,'1',1,'[1]'::jsonb,'wrong',0,4,'ok','9',$3)`, rid, sid, now)
	}
	if err := ReconcileBatchConsensus(ctx, deps, bC2); err != nil {
		t.Fatalf("ReconcileBatchConsensus Rule C2: %v", err)
	}
	firstKey := ""
	for _, rid := range c2QRs {
		ev := readEv(rid)
		if ev.ConsensusGroupKey == "" || ev.CanonicalAnswer != "9" || ev.PeerCount != 4 {
			t.Fatalf("Rule C2 review_evidence missing consensus group summary on %s: %+v", rid, ev)
		}
		if firstKey == "" {
			firstKey = ev.ConsensusGroupKey
		} else if ev.ConsensusGroupKey != firstKey {
			t.Fatalf("Rule C2 classmates got mismatched consensusGroupKey: %q vs %q", ev.ConsensusGroupKey, firstKey)
		}
	}
}
