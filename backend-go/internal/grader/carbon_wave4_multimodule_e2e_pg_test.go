package grader

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_SameWindowDoubleOneWitnessIsolationAndMultiModuleGradeWorkerPG16(t *testing.T) {
	validReceipt := "math-v1.aaaaaaaaaaaaaaaa." + strings.Repeat("e", 64)
	falseBool := false
	trueBool := true
	tools := []agent.ToolDef{{Name: "verify_geometry_numeric"}}

	// 1. Same-window double "1." witness isolation in SolveBeforeGrade:
	//    - Module 1 ("1.") verified "60" MUST NOT wash Module 2 ("1." -> M2-1) "60".
	//    - Module 2 ("M2-1") falsified proposition MUST reject the 2nd "1." without rejecting Module 1.
	//    - Module 1 ("1.") falsified "2" MUST NOT block Module 2 ("1." -> M2-1) verified "2".
	solvedIso, _, err := SolveBeforeGrade(context.Background(), SolveBeforeGradeInput{
		Pages: []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Tools: tools,
		Ask: func(runCtx context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			if !strings.Contains(req.SystemPrompt, `"M2-1"`) {
				t.Fatalf("ComposeSolveAnchorPrompt missing M2-1 witness instruction")
			}
			sess := agent.MathWitnessSessionFromContext(runCtx)
			sess.RecordWithDetails("1",
				pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q1", CandidateExpr: "60"}}},
				&pytools.MathWitnessVerifyResponse{
					OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
					Queries: []pytools.MathWitnessQueryResult{{Name: "q1", Verified: true}}, MathGateReceipt: validReceipt,
				}, true, nil,
			)
			// Falsify M2-1 proposition -> 2nd "1." in window MUST be rejected!
			sess.RecordWithDetails("M2-1",
				pytools.MathWitnessVerifyRequest{Propositions: []string{"check_perp(A,B,C,D)"}},
				&pytools.MathWitnessVerifyResponse{
					OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
					Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: false}},
				}, false, &falseBool,
			)
			if _, verr := req.Validate(map[string]any{
				"questions": []map[string]any{
					{"no": "1.", "kind": "fill", "maxScore": 3, "stemLatex": "如图，在△ABC中求角", "answerLatex": "60"},
					{"no": "1.", "kind": "fill", "maxScore": 4, "stemLatex": "如图，在圆O中求角", "answerLatex": "60"},
				},
			}); verr == nil {
				t.Fatal("expected 2nd same-window '1.' rejected when M2-1 proposition is falsified")
			}
			// Clear M2-1 proposition with exact prop; leave M2-1 value "60" unverified!
			sess.RecordWithDetails("M2-1",
				pytools.MathWitnessVerifyRequest{Propositions: []string{"check_perp(A,B,C,D)"}},
				&pytools.MathWitnessVerifyResponse{
					OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
					Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: true}}, MathGateReceipt: validReceipt,
				}, true, &trueBool,
			)
			v, verr := req.Validate(map[string]any{
				"questions": []map[string]any{
					{"no": "1.", "kind": "fill", "maxScore": 3, "stemLatex": "如图，在△ABC中求角", "answerLatex": "60", "analysisLatex": "解析1"},
					{"no": "1.", "kind": "fill", "maxScore": 4, "stemLatex": "如图，在圆O中求角", "answerLatex": "60", "analysisLatex": "解析2"},
				},
			})
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil || len(solvedIso) != 2 {
		t.Fatalf("same-window double-1 witness isolation failed: len=%d err=%v", len(solvedIso), err)
	}
	byNo := map[string]DraftStandardQuestion{}
	for _, q := range solvedIso {
		byNo[q.No] = q
	}
	if strings.Contains(byNo["1."].AnalysisLatex, UnverifiedGeometryAnchorTag) {
		t.Fatalf("Module 1 verified Q1. should not be tagged unverified: %s", byNo["1."].AnalysisLatex)
	}
	if !strings.Contains(byNo["M2-1"].AnalysisLatex, UnverifiedGeometryAnchorTag) {
		t.Fatalf("Module 1 receipt MUST NOT wash same-window Module 2 '1.' (M2-1): %s", byNo["M2-1"].AnalysisLatex)
	}

	// 2. Direct GradeSubmission on unslotted multi-module DraftStandard ("1.", "M2-1") when LLM outputs two bare "1."
	//    AND when LLM outputs "1." + "M2-1": zero duplicates, zero missed questions!
	draftStds := []StandardItem{
		{No: "1.", Kind: "choice", MaxScore: 3, StemLatex: "模块一第1题", AnswerLatex: "A"},
		{No: "M2-1", Kind: "fill", MaxScore: 4, StemLatex: "模块二第1题", AnswerLatex: "8"},
	}
	for _, emittedM2No := range []string{"1.", "M2-1"} {
		merged, gerr := GradeWindows(context.Background(), GradingInput{
			Pages:     []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
			Questions: draftStds,
			Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{
						{"question_no": "1.", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 3.0, "max_score": 3.0, "student_answer_latex": "A", "selected_option": "A", "comment": "对"},
						{"question_no": emittedM2No, "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4.0, "max_score": 4.0, "student_answer_latex": "8", "comment": "对"},
					},
				})
				return &agent.RunResult{Data: v}, verr
			},
		})
		if gerr != nil {
			t.Fatalf("GradeWindows(%s): %v", emittedM2No, gerr)
		}
		rows, anoms := ReconcileGradesWithAudit(merged, draftStds, true)
		if len(anoms) != 0 || len(rows) != 2 || rows[0].QuestionNo != "1." || rows[1].QuestionNo != "M2-1" || rows[0].Status != "ok" || rows[1].Status != "ok" || rows[0].PaperItemID != "" || rows[1].PaperItemID != "" {
			t.Fatalf("GradeWindows+Reconcile(%s) failed: rows=%+v anoms=%+v", emittedM2No, rows, anoms)
		}
	}

	// 3. End-to-end PG16: SolveBeforeGrade (two "1." -> "1." + "M2-1") -> GradeSubmissionWorker (grading model outputs TWO bare "1."!)
	//    MUST persist 4 distinct question_results with ZERO duplicate_question_no anomalies and ZERO "AI 漏判本题"!
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	box, err := crypto.NewSecretBox(strings.Repeat("f", 64))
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

	teacherID, provID, batchID, subID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	encKey, _ := box.Seal("sk-mm-e2e", provID)
	srcKey := "uploads/mm-e2e.jpg"
	_ = store.Put(ctx, srcKey, jpegBytes)
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'mm_e2e_t','teacher','h',$2::jsonb,$3)`, []any{teacherID, `{"providerId":"` + provID + `"}`, now}},
		{`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-mm',$3,false,'off',$4)`, []any{provID, teacherID, encKey, now}},
		{`INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, solve_before_grade, recheck_mode, created_at) VALUES ($1,$2,'多模块草稿全链路',$3,'','[]'::jsonb,'',true,'off',$4)`, []any{batchID, teacherID, provID, now}},
		{`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at) VALUES ($1,$2,'学生1',$3::jsonb,0,'queued','run-mm-1',$4,$4)`, []any{subID, batchID, `[{"key":"` + srcKey + `","name":"p1.jpg","mime":"image/jpeg","size":22}]`, now}},
	} {
		if _, err := pg.Pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed failed: %v", err)
		}
	}

	worker := &GradeSubmissionWorker{
		Deps: &WorkerDeps{
			Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient, WorkDir: workDir,
			AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
				if strings.Contains(req.SystemPrompt, "独立求解") {
					v, verr := req.Validate(map[string]any{
						"questions": []map[string]any{
							{"no": "1.", "kind": "choice", "maxScore": 3, "stemLatex": "模块一第1题", "answerLatex": "A", "evidencePages": []int{1}},
							{"no": "2.", "kind": "choice", "maxScore": 3, "stemLatex": "模块一第2题", "answerLatex": "B", "evidencePages": []int{1}},
							{"no": "1.", "kind": "fill", "maxScore": 4, "stemLatex": "模块二第1题", "answerLatex": "8", "evidencePages": []int{1}},
							{"no": "2.", "kind": "fill", "maxScore": 4, "stemLatex": "模块二第2题", "answerLatex": "5", "evidencePages": []int{1}},
						},
					})
					return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-mm"}}, verr
				}
				v, verr := req.Validate(map[string]any{
					"results": []map[string]any{
						{"question_no": "1.", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 3.0, "max_score": 3.0, "student_answer_latex": "A", "selected_option": "A", "comment": "对"},
						{"question_no": "2.", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 3.0, "max_score": 3.0, "student_answer_latex": "B", "selected_option": "B", "comment": "对"},
						{"question_no": "1.", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4.0, "max_score": 4.0, "student_answer_latex": "8", "comment": "对"},
						{"question_no": "2.", "page": 1, "pages": []int{1}, "verdict": "correct", "score": 4.0, "max_score": 4.0, "student_answer_latex": "5", "comment": "对"},
					},
				})
				return &agent.RunResult{Data: v, Meta: agent.AIMeta{CallID: uuid.NewString(), Model: "gpt-mm"}}, verr
			},
		},
	}
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: subID, BatchID: batchID, RunID: "run-mm-1"}); err != nil {
		t.Fatalf("GradeSubmissionWorker multi-module e2e failed: %v", err)
	}
	var needsRev int32
	var totalSc float64
	var anomaliesRaw []byte
	if err := pg.Pool.QueryRow(ctx, `SELECT needs_review_count, total_score, coalesce(grading_anomalies, '[]'::jsonb) FROM submissions WHERE id = $1`, subID).Scan(&needsRev, &totalSc, &anomaliesRaw); err != nil {
		t.Fatal(err)
	}
	if needsRev != 0 || totalSc != 14 || string(anomaliesRaw) != "[]" {
		t.Fatalf("expected 0 needs_review, total=14, empty anomalies; got needsRev=%d total=%g anomalies=%s", needsRev, totalSc, string(anomaliesRaw))
	}
	rows, err := pg.Pool.Query(ctx, `SELECT question_no, status, score, max_score, comment, coalesce(paper_item_id, '') FROM question_results WHERE submission_id = $1 ORDER BY order_index`, subID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	gotNos := map[string]float64{}
	slotIDs := map[string]bool{}
	for rows.Next() {
		var no, st, cmt, piID string
		var sc *float64
		var mx float64
		if err := rows.Scan(&no, &st, &sc, &mx, &cmt, &piID); err != nil {
			t.Fatal(err)
		}
		if st != "ok" || sc == nil || strings.Contains(cmt, "漏判") || piID == "" || strings.HasPrefix(piID, "vslot:") {
			t.Fatalf("bad multi-module persisted row: no=%s status=%s score=%v comment=%q piID=%q", no, st, sc, cmt, piID)
		}
		gotNos[no] = *sc
		slotIDs[piID] = true
	}
	if len(gotNos) != 4 || len(slotIDs) != 4 || gotNos["1."] != 3 || gotNos["2."] != 3 || gotNos["M2-1"] != 4 || gotNos["M2-2"] != 4 {
		t.Fatalf("unexpected persisted multi-module question_results: gotNos=%+v distinctSlots=%d", gotNos, len(slotIDs))
	}
}
