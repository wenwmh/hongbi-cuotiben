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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestReview2_P1_7_CompositeMultiWindowAtomicPartsMerge(t *testing.T) {
	// Window A has official answers inside Parts[] (empty top-level AnswerLatex).
	// Window B has longer AI top-level answer AND more AI parts.
	// Official provenance MUST NOT be overwritten or downgraded to ai_generated!
	winA := ExtractedQuestionRow{
		No: "19", StemLatex: "综合题", AnswerSource: "official", AnswerEvidencePages: []int{1},
		Parts: []figures.QuestionPart{
			{ID: "p1", PartNo: "(1)", MaxScore: 4, StemLatex: "求证", AnswerLatex: "证明略", AnalysisLatex: "官方解析1"},
			{ID: "p2", PartNo: "(2)", MaxScore: 6, StemLatex: "求值", AnswerLatex: "x=2", AnalysisLatex: "官方解析2"},
		},
	}
	winB := ExtractedQuestionRow{
		No: "19", StemLatex: "综合题完整", AnswerLatex: "长AI拟答", AnalysisLatex: "很长的AI解析",
		AnswerSource: "ai_generated", AnswerEvidencePages: []int{2},
		Parts: []figures.QuestionPart{
			{ID: "p1", PartNo: "(1)", MaxScore: 4, StemLatex: "求证", AnswerLatex: "AI答案1", AnalysisLatex: "AI解析1"},
			{ID: "p2", PartNo: "(2)", MaxScore: 6, StemLatex: "求值", AnswerLatex: "x=9", AnalysisLatex: "AI解析2"},
			{ID: "p3", PartNo: "(3)", MaxScore: 2, StemLatex: "多余小问", AnswerLatex: "AI答案3"},
		},
	}
	m := MergeExtractedQuestions(winA, winB)
	if m.AnswerSource != "official" || m.AnswerLatex != "" || len(m.Parts) != 2 || m.Parts[1].AnswerLatex != "x=2" {
		t.Fatalf("AI window must NOT overwrite official composite parts or downgrade source: %+v", m)
	}
	// Reverse order (AI first, official second): official wins atomically!
	mRev := MergeExtractedQuestions(winB, winA)
	if mRev.AnswerSource != "official" || mRev.AnswerLatex != "" || mRev.Parts[1].AnswerLatex != "x=2" {
		t.Fatalf("official composite window must atomically replace earlier AI window: %+v", mRev)
	}

	// Same-rank conflicting part answer sets AnswerConflict=true
	winA2 := ExtractedQuestionRow{
		No: "19", StemLatex: "综合题", AnswerSource: "official", AnswerEvidencePages: []int{3},
		Parts: []figures.QuestionPart{
			{ID: "p1", PartNo: "(1)", MaxScore: 4, StemLatex: "求证", AnswerLatex: "证明略", AnalysisLatex: "官方解析1"},
			{ID: "p2", PartNo: "(2)", MaxScore: 6, StemLatex: "求值", AnswerLatex: "x=5", AnalysisLatex: "冲突官方解析"},
		},
	}
	mConf := MergeExtractedQuestions(winA, winA2)
	if !mConf.AnswerConflict || mConf.AnswerConflictNote == "" || mConf.Parts[1].AnswerLatex != "x=2" {
		t.Fatalf("same-rank composite part conflict must flag AnswerConflict and keep atomic part: %+v", mConf)
	}
}

func TestReview1_P0_1_And_P0_2_RerunFailurePreservesCanonicalPagesAndLegacyRetryPG(t *testing.T) {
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

	var failLLM atomic.Bool
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v2/pdf/render-to-dir":
			var req pytools.PDFRenderToDirRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			p1 := filepath.Join(req.OutputDir, "page-1.jpg")
			_ = os.MkdirAll(filepath.Join(workDir, req.OutputDir), 0o755)
			_ = os.WriteFile(filepath.Join(workDir, p1), []byte("CANONICAL-PAGE-BYTES"), 0o644)
			_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
				PageCount: 1,
				Pages:     []pytools.RenderedPageMeta{{Page: 1, WidthPx: 200, HeightPx: 200, FullRelPath: p1, PreviewRelPath: p1}},
			})
		case "/v2/image/crop-slice":
			var req pytools.CropSliceRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = os.MkdirAll(filepath.Dir(filepath.Join(workDir, req.OutputRelKey)), 0o755)
			_ = os.WriteFile(filepath.Join(workDir, req.OutputRelKey), []byte("FIG-BYTES"), 0o644)
			_ = json.NewEncoder(w).Encode(pytools.CropSliceResponse{Operation: req.Operation, Mime: "image/jpeg", Bytes: int64(len("FIG-BYTES")), OutputRelPath: req.OutputRelKey, Width: 100, Height: 100})
		default:
			http.NotFound(w, r)
		}
	}))
	defer pySrv.Close()

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failLLM.Load() {
			http.Error(w, "upstream 502", http.StatusBadGateway)
			return
		}
		argsBytes, _ := json.Marshal(map[string]any{
			"questions": []map[string]any{{
				"no": "1", "kind": "written", "maxScore": 5, "page": 1,
				"stemLatex": "求解方程", "answerLatex": "x=2", "answerSource": "official",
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
	ew := &ExtractPaperWorker{Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw), WorkDir: workDir}

	// === P0-1: Run 1 succeeds -> Run 2 fails on LLM -> Run 1 canonical page MUST remain intact! ===
	paperID := uuid.NewString()
	srcKey := fmt.Sprintf("originals/paper/%s/rerun.pdf", paperID)
	_ = store.Put(ctx, srcKey, []byte("%PDF-1.4"))
	sf, _ := json.Marshal([]map[string]any{{"key": srcKey, "mime": "application/pdf", "name": "rerun.pdf", "bytes": 8}})
	now := time.Now().UTC().Truncate(time.Millisecond)
	run1 := uuid.NewString()
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, extract_run_id, created_at, updated_at)
		 VALUES ($1,$2,'重提保图卷','数学',$3,'[]'::jsonb,0,'queued','','library',$4,$5,$5)`,
		paperID, teacherID, sf, run1, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := ew.RunPaperWithRunID(ctx, paperID, run1); err != nil {
		t.Fatalf("Run 1 failed: %v", err)
	}
	canonFull := fmt.Sprintf("papers/%s/pages/page-1-full.jpg", paperID)
	if raw, gerr := store.Get(ctx, canonFull, 1024*1024); gerr != nil || string(raw) != "CANONICAL-PAGE-BYTES" {
		t.Fatalf("Run 1 canonical page missing: err=%v", gerr)
	}

	// Trigger Run 2 and inject LLM failure
	run2 := uuid.NewString()
	_, _ = h.Pool.Exec(ctx, `UPDATE papers SET status = 'queued', extract_run_id = $2, extract_token = NULL WHERE id = $1`, paperID, run2)
	failLLM.Store(true)
	if err := ew.RunPaperWithRunID(ctx, paperID, run2); err == nil {
		t.Fatal("expected Run 2 to fail")
	}
	// Run 1 canonical page MUST survive Run 2 failure!
	if raw, gerr := store.Get(ctx, canonFull, 1024*1024); gerr != nil || string(raw) != "CANONICAL-PAGE-BYTES" {
		t.Fatalf("P0-1 regression: failed Run 2 deleted canonical page %s: err=%v", canonFull, gerr)
	}

	// === P0-2: Legacy no-runId River job Attempt 1 claim -> Attempt 2 retry succeeds & HandlePanic does NOT wedge ===
	failLLM.Store(false)
	legacyPaper := uuid.NewString()
	srcLeg := fmt.Sprintf("originals/paper/%s/legacy.pdf", legacyPaper)
	_ = store.Put(ctx, srcLeg, []byte("%PDF-1.4"))
	sfLeg, _ := json.Marshal([]map[string]any{{"key": srcLeg, "mime": "application/pdf", "name": "legacy.pdf", "bytes": 8}})
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		 VALUES ($1,$2,'老任务重试卷','数学',$3,'[]'::jsonb,0,'queued','','library',$4,$4)`,
		legacyPaper, teacherID, sfLeg, now)
	if err != nil {
		t.Fatal(err)
	}
	encodedLegacy, _ := json.Marshal(queue.ExtractPaperArgs{PaperID: legacyPaper, OwnerID: teacherID})
	legacyRunID := effectiveExtractJobRunID(encodedLegacy, 77)
	// Simulate Attempt 1 claiming, then crashing mid-flight leaving status='extracting'
	if _, activeRun, ok, cerr := ew.claimPaperForRun(ctx, legacyPaper, legacyRunID, uuid.NewString()); cerr != nil || !ok || activeRun != legacyRunID {
		t.Fatalf("Attempt 1 legacy claim failed: ok=%v activeRun=%q err=%v", ok, activeRun, cerr)
	}
	// Attempt 2 retries with the same River job ID (77) -> MUST idempotently re-claim and finish 'done'!
	if err := ew.RunPaperWithRunID(ctx, legacyPaper, legacyRunID); err != nil {
		t.Fatalf("Attempt 2 legacy retry failed: %v", err)
	}
	var stLeg string
	_ = h.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, legacyPaper).Scan(&stLeg)
	if stLeg != "done" {
		t.Fatalf("expected legacy retry to reach 'done', got %q", stLeg)
	}

	// Also verify HandlePanic transitions claimed legacy job to 'failed' (never wedged in 'extracting')!
	panicPaper := uuid.NewString()
	_, _ = h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		 VALUES ($1,$2,'老任务Panic卷','数学','[]'::jsonb,'[]'::jsonb,0,'queued','','library',$3,$3)`,
		panicPaper, teacherID, now)
	encPanic, _ := json.Marshal(queue.ExtractPaperArgs{PaperID: panicPaper, OwnerID: teacherID})
	panicRunID := effectiveExtractJobRunID(encPanic, 88)
	_, _, ok, cerr := ew.claimPaperForRun(ctx, panicPaper, panicRunID, uuid.NewString())
	if cerr != nil || !ok {
		t.Fatalf("claim panicPaper failed: ok=%v err=%v", ok, cerr)
	}
	eh := NewExtractErrorHandler(h.Pool, nil)
	eh.HandlePanic(ctx, &rivertype.JobRow{ID: 88, Kind: (queue.ExtractPaperArgs{}).Kind(), EncodedArgs: encPanic}, errors.New("boom"), "trace")
	var stPanic string
	_ = h.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, panicPaper).Scan(&stPanic)
	if stPanic != "failed" {
		t.Fatalf("expected HandlePanic to fail claimed legacy job, got %q", stPanic)
	}

	// Non-terminal error must NOT be treated as terminal cancel
	if isTerminalExtractErr(errors.New("transient db timeout")) {
		t.Fatal("raw transient error must not be terminal")
	}
	if !isTerminalExtractErr(wrapTerminalExtractErr(errors.New("marked failed"))) {
		t.Fatal("wrapped terminal error must be recognized")
	}
}
