package extract

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestWave2_ZeroAnswerFileCandidateClamp_MultiModuleDupNo_AndUsagePersistPG(t *testing.T) {
	h := testpg.Open(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	workDir := t.TempDir()
	pngData := makeSmallPNG(t, 120, 80)

	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/pdf/render-to-dir":
			var req pytools.PDFRenderToDirRequest
			_ = json.Unmarshal(raw, &req)
			p1Full := filepath.ToSlash(filepath.Join(req.OutputDir, "p1-full.jpg"))
			p1Prev := filepath.ToSlash(filepath.Join(req.OutputDir, "p1-prev.jpg"))
			_ = os.MkdirAll(filepath.Join(workDir, filepath.FromSlash(req.OutputDir)), 0o755)
			for _, rel := range []string{p1Full, p1Prev} {
				_ = os.WriteFile(filepath.Join(workDir, filepath.FromSlash(rel)), pngData, 0o600)
			}
			_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
				PageCount: 1,
				Pages:     []pytools.RenderedPageMeta{{Page: 1, WidthPx: 120, HeightPx: 80, FullRelPath: p1Full, PreviewRelPath: p1Prev}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer pySrv.Close()

	// LLM extracts two modules BOTH numbered "1." AND falsely reports answerSource="official" despite 0 answer_files!
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		argsJSON := `{"questions":[` +
			`{"no":"1.","kind":"fill","maxScore":3,"page":1,"stemLatex":"模块一第1题：计算 3+4","answerLatex":"7","analysisLatex":"AI自解模块一","answerSource":"official"},` +
			`{"no":"1.","kind":"fill","maxScore":4,"page":1,"stemLatex":"模块二第1题：解方程 2x=10","answerLatex":"5","analysisLatex":"AI自解模块二","answerSource":"teacher"}` +
			`]}`
		quoted, _ := json.Marshal(argsJSON)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\n", string(quoted))
		_, _ = fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":88,\"completion_tokens\":33}}\n\ndata: [DONE]\n\n")
	}))
	defer llmSrv.Close()

	teacherID, _ := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	paperID := uuid.NewString()
	srcKey := fmt.Sprintf("originals/paper/%s/exam.pdf", paperID)
	if err := store.Put(ctx, srcKey, []byte("%PDF-1.4 mock")); err != nil {
		t.Fatal(err)
	}
	sfRaw, _ := json.Marshal([]map[string]any{{"key": srcKey, "mime": "application/pdf", "name": "exam.pdf", "bytes": 13}})
	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		 VALUES ($1, $2, '零答案附件多模块卷', '数学', $3, '[]'::jsonb, 0, 'queued', '', 'library', $4, $4)`,
		paperID, teacherID, sfRaw, now,
	); err != nil {
		t.Fatal(err)
	}

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer pyClient.Close()
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()

	// Note: RecordAuxUsage is intentionally left nil to verify direct durable ai_usage_events persistence (0823-P2-1).
	worker := &ExtractPaperWorker{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw), WorkDir: workDir,
	}
	if err := worker.RunPaper(ctx, paperID); err != nil {
		t.Fatalf("RunPaper: %v", err)
	}

	// 1. Both duplicate "1." module questions MUST persist as 2 distinct paper_items AND 2 distinct questions (0823-P0-2).
	rows, err := h.Pool.Query(ctx, `
		SELECT pi.order_index, pi.no, q.id, q.stem_latex, q.answer_latex, q.answer_source, q.pool_status
		FROM paper_items pi JOIN questions q ON q.id = pi.question_id
		WHERE pi.paper_id = $1 ORDER BY pi.order_index ASC`, paperID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	type gotRow struct {
		ord                                    int32
		no, qid, stem, ans, ansSrc, poolStatus string
	}
	var got []gotRow
	for rows.Next() {
		var r gotRow
		if err := rows.Scan(&r.ord, &r.no, &r.qid, &r.stem, &r.ans, &r.ansSrc, &r.poolStatus); err != nil {
			t.Fatal(err)
		}
		got = append(got, r)
	}
	if len(got) != 2 || got[0].qid == got[1].qid {
		t.Fatalf("0823-P0-2: expected 2 distinct multi-module questions for duplicate '1.', got %+v", got)
	}
	if got[0].ans != "7" || got[1].ans != "5" {
		t.Fatalf("0823-P0-2: module 2 overwrote module 1 question content: %+v", got)
	}

	// 2. Zero answer_files MUST clamp LLM-claimed "official"/"teacher" to "ai_generated" AND cap pool_status="candidate" (0823-P0-1).
	for i, r := range got {
		if r.ansSrc != "ai_generated" || r.poolStatus != "candidate" {
			t.Fatalf("0823-P0-1: row %d bypassed zero-answer-file quarantine: answer_source=%q pool_status=%q", i, r.ansSrc, r.poolStatus)
		}
	}

	// 3. Durable ai_usage_events row MUST be recorded with stage='extract' (0823-P2-1).
	var usageCnt int
	if err := h.Pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id = $1 AND stage = 'extract' AND input_tokens = 88`, teacherID).Scan(&usageCnt); err != nil || usageCnt != 1 {
		t.Fatalf("0823-P2-1: expected 1 durable ai_usage_events row for extract, got %d (err=%v)", usageCnt, err)
	}
}
