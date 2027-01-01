package extract

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/riverqueue/river/rivertype"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestIssue101_ExtractAtomicAnswerSourceMerge(t *testing.T) {
	// 1. Paper has reference files (hasRefs=true), but question has missing answerSource -> MUST NOT auto-label official!
	if got := normalizeAnswerSource("", "x=2", "", nil, true); got != "ai_generated" {
		t.Fatalf("missing answerSource with hasRefs=true must be ai_generated, got %q", got)
	}
	if got := normalizeAnswerSource("official", "", "", nil, true); got != "none" {
		t.Fatalf("empty answer and analysis must normalize to none, got %q", got)
	}
	// 1b. Proof/written question with empty answerLatex but non-empty AI analysis MUST be ai_generated (1210-P0-2).
	if got := normalizeAnswerSource("none", "", "证明：连接AD，由全等得证。", nil, false); got != "ai_generated" {
		t.Fatalf("empty answerLatex with non-empty analysisLatex must be ai_generated, got %q", got)
	}
	if got := normalizeAnswerSource("official", "", "证明：连接AD，由全等得证。", nil, false); got != "ai_generated" {
		t.Fatalf("zero-ref proof analysis claiming official must be clamped to ai_generated, got %q", got)
	}
	if got := normalizeAnswerSource("none", "", "", []figures.QuestionPart{{PartNo: "(1)", AnalysisLatex: "子问AI解析"}}, false); got != "ai_generated" {
		t.Fatalf("composite part with non-empty analysisLatex must be ai_generated, got %q", got)
	}

	// 2. Confirmed official answer MUST NOT be overwritten by longer ai_generated answer/analysis.
	official := ExtractedQuestionRow{
		No: "3", StemLatex: "已知函数", AnswerLatex: "B", AnalysisLatex: "官方解析",
		AnswerSource: "official", AnswerEvidencePages: []int{1},
	}
	longAI := ExtractedQuestionRow{
		No: "3", StemLatex: "已知函数（完整题干）", AnswerLatex: "C（极长 AI 拟答结果）",
		AnalysisLatex: "非常详细的 AI 拟答解析，长度远大于官方解析",
		AnswerSource:  "ai_generated", AnswerEvidencePages: []int{2},
	}
	m1 := MergeExtractedQuestions(official, longAI)
	if m1.AnswerSource != "official" || m1.AnswerLatex != "B" || m1.AnalysisLatex != "官方解析" {
		t.Fatalf("AI must never overwrite official answer/analysis: %+v", m1)
	}
	m2 := MergeExtractedQuestions(longAI, official)
	if m2.AnswerSource != "official" || m2.AnswerLatex != "B" || m2.AnalysisLatex != "官方解析" {
		t.Fatalf("official must atomically beat earlier AI candidate: %+v", m2)
	}

	// 3. Same-rank conflict preserves atomic bundle and sets AnswerConflict + AnswerConflictNote.
	ai2 := ExtractedQuestionRow{
		No: "3", StemLatex: "已知函数", AnswerLatex: "D", AnalysisLatex: "另一窗口解析",
		AnswerSource: "ai_generated", AnswerEvidencePages: []int{3},
	}
	mc := MergeExtractedQuestions(longAI, ai2)
	if !mc.AnswerConflict || mc.AnswerConflictNote == "" {
		t.Fatalf("same-rank conflict must flag AnswerConflict and record note: %+v", mc)
	}
	if mc.AnswerLatex != longAI.AnswerLatex || mc.AnalysisLatex != longAI.AnalysisLatex {
		t.Fatalf("same-rank conflict must not splice answer & analysis across candidates: %+v", mc)
	}
}

func TestIssue103_And_106_ExtractRunIsolationAndPostCommitFaultInjectionPG(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	var llmCalls atomic.Int32
	runASync := make(chan struct{})
	runAResume := make(chan struct{})
	runAIsGated := atomic.Bool{}

	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v2/pdf/render-to-dir":
			var req pytools.PDFRenderToDirRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			p1 := filepath.Join(req.OutputDir, "page-1.jpg")
			_ = os.MkdirAll(filepath.Join(workDir, req.OutputDir), 0o755)
			_ = os.WriteFile(filepath.Join(workDir, p1), []byte("FAKEJPEG-PAGE"), 0o644)
			_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
				PageCount: 1,
				Pages:     []pytools.RenderedPageMeta{{Page: 1, WidthPx: 200, HeightPx: 200, FullRelPath: p1, PreviewRelPath: p1}},
			})
		case "/v2/image/crop-slice":
			var req pytools.CropSliceRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = os.MkdirAll(filepath.Dir(filepath.Join(workDir, req.OutputRelKey)), 0o755)
			_ = os.WriteFile(filepath.Join(workDir, req.OutputRelKey), []byte("FAKEJPEG-FIGURE-COMMITTED"), 0o644)
			_ = json.NewEncoder(w).Encode(pytools.CropSliceResponse{Operation: req.Operation, Mime: "image/jpeg", Bytes: int64(len("FAKEJPEG-FIGURE-COMMITTED")), OutputRelPath: req.OutputRelKey, Width: 100, Height: 100})
		default:
			http.NotFound(w, r)
		}
	}))
	defer pySrv.Close()

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := llmCalls.Add(1)
		if n == 1 && runAIsGated.Load() {
			close(runASync)
			<-runAResume
		}
		stem := fmt.Sprintf("第%d轮题干", n)
		argsBytes, _ := json.Marshal(map[string]any{
			"questions": []map[string]any{{
				"no": "1", "kind": "written", "maxScore": 5, "page": 1,
				"stemLatex": stem, "answerLatex": "$x=2$", "answerSource": "official",
				"figureKind": "illustration", "figure_page": 1, "figure_bbox": []float64{100, 100, 500, 500},
			}},
		})
		quoted, _ := json.Marshal(string(argsBytes))
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"tc1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\n", string(quoted))
		_, _ = fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":10}}\n\ndata: [DONE]\n\n")
	}))
	defer llmSrv.Close()

	teacherID, _ := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	pyClient, _ := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()

	// === Part 1: Issue #106 post-commit fault injection ===
	paper106 := uuid.NewString()
	src106 := fmt.Sprintf("originals/paper/%s/p106.pdf", paper106)
	_ = store.Put(ctx, src106, []byte("%PDF-1.4"))
	sf106, _ := json.Marshal([]map[string]any{{"key": src106, "mime": "application/pdf", "name": "p106.pdf", "bytes": 8}})
	now := time.Now().UTC().Truncate(time.Millisecond)
	run106 := uuid.NewString()
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, extract_run_id, created_at, updated_at)
		 VALUES ($1, $2, '提交后故障注入卷', '数学', $3, '[]'::jsonb, 0, 'queued', '', 'library', $4, $5, $5)`,
		paper106, teacherID, sf106, run106, now,
	); err != nil {
		t.Fatal(err)
	}
	hookCalled := false
	ew106 := &ExtractPaperWorker{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw), WorkDir: workDir,
		PostCommitHook: func(_ context.Context, p sqlcgen.Paper) error {
			hookCalled = true
			return errors.New("simulated post-commit failure after done")
		},
	}
	if err := ew106.RunPaperWithRunID(ctx, paper106, run106); err != nil {
		t.Fatalf("post-commit error must NOT fail committed extraction: %v", err)
	}
	if !hookCalled {
		t.Fatal("expected PostCommitHook to run")
	}
	var st106 string
	var figKey106 string
	_ = h.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, paper106).Scan(&st106)
	_ = h.Pool.QueryRow(ctx, `SELECT COALESCE(figure_image_key, '') FROM paper_questions WHERE paper_id = $1 AND no = '1'`, paper106).Scan(&figKey106)
	if st106 != "done" || figKey106 == "" {
		t.Fatalf("expected paper done with committed figure key, got status=%q figKey=%q", st106, figKey106)
	}
	if raw, gerr := store.Get(ctx, figKey106, 1024*1024); gerr != nil || string(raw) != "FAKEJPEG-FIGURE-COMMITTED" {
		t.Fatalf("committed figure %s must survive post-commit error, got err=%v len=%d", figKey106, gerr, len(raw))
	}

	// === Part 2: Issue #103 runId isolation (Run A superseded by Run B) ===
	llmCalls.Store(0)
	runAIsGated.Store(true)
	paper103 := uuid.NewString()
	src103 := fmt.Sprintf("originals/paper/%s/p103.pdf", paper103)
	_ = store.Put(ctx, src103, []byte("%PDF-1.4"))
	sf103, _ := json.Marshal([]map[string]any{{"key": src103, "mime": "application/pdf", "name": "p103.pdf", "bytes": 8}})
	runA, runB := uuid.NewString(), uuid.NewString()
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, extract_run_id, created_at, updated_at)
		 VALUES ($1, $2, '轮次隔离卷', '数学', $3, '[]'::jsonb, 0, 'queued', '', 'library', $4, $5, $5)`,
		paper103, teacherID, sf103, runA, now,
	); err != nil {
		t.Fatal(err)
	}
	ew103 := &ExtractPaperWorker{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw), WorkDir: workDir,
	}
	runADone := make(chan error, 1)
	go func() {
		runADone <- ew103.RunPaperWithRunID(ctx, paper103, runA)
	}()
	<-runASync // Run A has claimed and is mid-flight inside LLM call

	// Supersede paper103 with Run B (simulating retry / POST /run)
	if _, err := h.Pool.Exec(ctx,
		`UPDATE papers SET status = 'queued', extract_run_id = $2, extract_token = NULL, updated_at = $3 WHERE id = $1`,
		paper103, runB, time.Now().UTC().Add(time.Second),
	); err != nil {
		t.Fatal(err)
	}
	if err := ew103.RunPaperWithRunID(ctx, paper103, runB); err != nil {
		t.Fatalf("Run B failed: %v", err)
	}
	var stB, stemB, figKeyB string
	_ = h.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, paper103).Scan(&stB)
	_ = h.Pool.QueryRow(ctx, `SELECT stem_latex, COALESCE(figure_image_key, '') FROM paper_questions WHERE paper_id = $1 AND no = '1'`, paper103).Scan(&stemB, &figKeyB)
	if stB != "done" || stemB != "第2轮题干" || figKeyB == "" {
		t.Fatalf("expected Run B done with 第2轮题干, got status=%q stem=%q fig=%q", stB, stemB, figKeyB)
	}

	// Now let stale Run A finish AND also fire stale ExtractErrorHandler with runA!
	close(runAResume)
	if err := <-runADone; err != nil {
		t.Fatalf("superseded Run A should exit cleanly as no-op, got %v", err)
	}
	staleEncoded, _ := json.Marshal(map[string]string{"paperId": paper103, "ownerId": teacherID, "runId": runA})
	eh := NewExtractErrorHandler(h.Pool, nil)
	eh.HandlePanic(ctx, &rivertype.JobRow{ID: 99, Kind: (queue.ExtractPaperArgs{}).Kind(), EncodedArgs: staleEncoded}, "stale panic", "trace")

	// Assert Run B's status, question stem, rendered page, and committed figure are 100% intact!
	var stAfter, stemAfter string
	_ = h.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, paper103).Scan(&stAfter)
	_ = h.Pool.QueryRow(ctx, `SELECT stem_latex FROM paper_questions WHERE paper_id = $1 AND no = '1'`, paper103).Scan(&stemAfter)
	if stAfter != "done" || stemAfter != "第2轮题干" {
		t.Fatalf("stale Run A clobbered Run B: status=%q stem=%q", stAfter, stemAfter)
	}
	if _, gerr := store.Get(ctx, figKeyB, 1024*1024); gerr != nil {
		t.Fatalf("stale Run A deleted Run B figure %s: %v", figKeyB, gerr)
	}
	pageKeyB := fmt.Sprintf("papers/%s/pages/page-1-full.jpg", paper103)
	if _, gerr := store.Get(ctx, pageKeyB, 1024*1024); gerr != nil {
		t.Fatalf("stale Run A deleted Run B rendered page %s: %v", pageKeyB, gerr)
	}
}
