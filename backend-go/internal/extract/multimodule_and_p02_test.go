package extract

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestP02_ProofAnalysisWithoutShortAnswerMarkedAIGeneratedPG(t *testing.T) {
	// 1. Unit check on decodeExtractedWindowQuestions: empty answerLatex + non-empty analysisLatex (top-level & part).
	raw := map[string]any{
		"questions": []map[string]any{
			{
				"no": "20", "kind": "written", "maxScore": 10, "page": 1,
				"stemLatex": "已知平行四边形 ABCD，求证 AB=CD。", "answerLatex": "",
				"analysisLatex": "证明：由平行四边形对边相等性质直接得 AB=CD。", "answerSource": "none",
			},
			{
				"no": "21", "kind": "written", "maxScore": 12, "page": 1,
				"stemLatex": "综合证明题", "answerLatex": "", "analysisLatex": "", "answerSource": "official",
				"parts": []map[string]any{
					{"id": "p1", "partNo": "(1)", "kind": "written", "maxScore": 6, "stemLatex": "求证全等", "answerLatex": "", "analysisLatex": "由 SAS 判定全等。"},
					{"id": "p2", "partNo": "(2)", "kind": "written", "maxScore": 6, "stemLatex": "求证平行", "answerLatex": "", "analysisLatex": ""},
				},
			},
		},
	}
	decoded, err := decodeExtractedWindowQuestions(raw, []agent.PageImage{{Page: 1}}, false)
	if err != nil || len(decoded) != 2 {
		t.Fatalf("decode failed: %v %+v", err, decoded)
	}
	for i, q := range decoded {
		if q.AnswerSource != "ai_generated" {
			t.Fatalf("1210-P0-2: question %d (%s) leaked answerSource=%q instead of ai_generated", i, q.No, q.AnswerSource)
		}
	}

	// 2. Real Worker + PG16 verification: persisted rows MUST have answer_source='ai_generated' & pool_status='candidate'.
	h := testpg.Open(t)
	ctx := context.Background()
	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	workDir := t.TempDir()
	pngData := makeSmallPNG(t, 100, 80)

	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req pytools.PDFRenderToDirRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		p1 := filepath.ToSlash(filepath.Join(req.OutputDir, "p1.jpg"))
		_ = os.MkdirAll(filepath.Join(workDir, filepath.FromSlash(req.OutputDir)), 0o755)
		_ = os.WriteFile(filepath.Join(workDir, filepath.FromSlash(p1)), pngData, 0o600)
		_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
			PageCount: 1,
			Pages:     []pytools.RenderedPageMeta{{Page: 1, WidthPx: 100, HeightPx: 80, FullRelPath: p1, PreviewRelPath: p1}},
		})
	}))
	defer pySrv.Close()

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		argsJSON, _ := json.Marshal(raw)
		quoted, _ := json.Marshal(string(argsJSON))
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", string(quoted))
	}))
	defer llmSrv.Close()

	teacherID, _ := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	paperID := uuid.NewString()
	srcKey := fmt.Sprintf("originals/paper/%s/proof.pdf", paperID)
	_ = store.Put(ctx, srcKey, []byte("%PDF-1.4"))
	sfRaw, _ := json.Marshal([]map[string]any{{"key": srcKey, "mime": "application/pdf", "name": "proof.pdf", "bytes": 8}})
	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		 VALUES ($1, $2, '无短答案证明卷', '数学', $3, '[]'::jsonb, 0, 'queued', '', 'library', $4, $4)`,
		paperID, teacherID, sfRaw, now,
	); err != nil {
		t.Fatal(err)
	}

	pyClient, _ := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	defer pyClient.Close()
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()
	worker := &ExtractPaperWorker{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw), WorkDir: workDir,
	}
	if err := worker.RunPaper(ctx, paperID); err != nil {
		t.Fatalf("RunPaper failed: %v", err)
	}

	rows, err := h.Pool.Query(ctx, `SELECT pi.no, q.answer_source, q.pool_status FROM paper_items pi JOIN questions q ON q.id=pi.question_id WHERE pi.paper_id=$1 ORDER BY pi.order_index`, paperID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	count := 0
	for rows.Next() {
		var no, src, st string
		if err := rows.Scan(&no, &src, &st); err != nil {
			t.Fatal(err)
		}
		count++
		if src != "ai_generated" || st != "candidate" {
			t.Fatalf("proof Q%s bypassed quarantine: answer_source=%q pool_status=%q", no, src, st)
		}
	}
	if count != 2 {
		t.Fatalf("expected 2 persisted proof questions, got %d", count)
	}
}

// @regression HB-REG-CARBON-WAVE2-20270101
func TestMultiModuleDocxLocalAndAI_NoDropNoAnswerSwap(t *testing.T) {
	// 1. Word Local parser: 2 modules both starting at 1. + separate 2-module answer document.
	paperText := strings.Join([]string{
		"一、选择题（3分）",
		"1. 计算 1+1 的值",
		"A. 1  B. 2  C. 3  D. 4",
		"2. 计算 2+3 的值",
		"A. 4  B. 5  C. 6  D. 7",
		"二、填空题（4分）",
		"1. 解方程 2x=10 得 x=____",
		"2. 解方程 3x=18 得 x=____",
	}, "\n")
	answerText := strings.Join([]string{
		"一、选择题",
		"1. B 【解析】选择第1题解析",
		"2. B",
		"二、填空题",
		"1. 5 【解析】填空第1题解析",
		"2. 6",
	}, "\n")

	localQs := ParseDocxQuestionsLocally(paperText, answerText, nil)
	if len(localQs) != 4 {
		t.Fatalf("expected 4 multi-module local questions, got %d: %+v", len(localQs), localQs)
	}
	if localQs[0].No != "1" || localQs[0].AnswerLatex != "B" || localQs[0].AnalysisLatex != "选择第1题解析" {
		t.Fatalf("module 1 Q1 wrong answer/analysis: %+v", localQs[0])
	}
	if localQs[1].No != "2" || localQs[1].AnswerLatex != "B" {
		t.Fatalf("module 1 Q2 polluted by section header or wrong answer: %+v", localQs[1])
	}
	if localQs[2].No != "1" || localQs[2].AnswerLatex != "5" || localQs[2].AnalysisLatex != "填空第1题解析" {
		t.Fatalf("module 2 Q1 lost or swapped answer: %+v", localQs[2])
	}
	if localQs[3].No != "2" || localQs[3].AnswerLatex != "6" {
		t.Fatalf("module 2 Q2 wrong answer: %+v", localQs[3])
	}

	// 2. Word AI parser: multi-chunk document where Chunk 1 ends at Q8 and Chunk 2 has
	//    (a) a genuine overlapping chunk-boundary Q8 (should merge) AND (b) Module 2 starting at Q1 (MUST NOT drop!).
	var chunkCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		call := chunkCalls.Add(1)
		var args string
		if call == 1 {
			args = `{"questions":[` +
				`{"no":"1","kind":"choice","maxScore":3,"stemLatex":"模块一选择第1题：求 sin30°","answerLatex":"A"},` +
				`{"no":"8","kind":"written","maxScore":8,"stemLatex":"模块一第8题：已知二次函数 y=x^2-4x+3，求顶点坐标"}` +
				`]}`
		} else {
			args = `{"questions":[` +
				`{"no":"8","kind":"written","maxScore":8,"stemLatex":"模块一第8题：已知二次函数 y=x^2-4x+3，求顶点坐标与最小值","answerLatex":"(2,-1)","analysisLatex":"配方法求解"},` +
				`{"no":"1","kind":"fill","maxScore":4,"stemLatex":"模块二填空第1题：解方程 2x=10","answerLatex":"5"},` +
				`{"no":"2","kind":"fill","maxScore":4,"stemLatex":"模块二填空第2题：求根号9","answerLatex":"3"}` +
				`]}`
		}
		quoted, _ := json.Marshal(args)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", string(quoted))
	}))
	defer srv.Close()

	// Build text exceeding docxChunkMaxChars (14,000 runes) so splitDocxTextIntoChunks produces 2 chunks.
	longText := "一、选择题\n1. " + strings.Repeat("甲", 7500) + "\n8. " + strings.Repeat("乙", 7500) + "\n二、填空题\n1. 解方程 2x=10\n2. 求根号9"
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = srv.Client()
	cfg := agent.ModelConfig{API: providers.APIOpenAICompletions, BaseURL: srv.URL, Model: "gpt-4o"}
	aiQs, err := ExtractPaperFromDocxText(context.Background(), agent.NewReActEngine(gw), cfg, longText, "", nil, "", nil)
	if err != nil {
		t.Fatalf("ExtractPaperFromDocxText failed: %v", err)
	}
	if chunkCalls.Load() < 2 {
		t.Fatalf("expected >=2 chunk calls, got %d", chunkCalls.Load())
	}
	if len(aiQs) != 4 {
		t.Fatalf("expected 4 questions (M1-1, merged M1-8, M2-1, M2-2), got %d: %+v", len(aiQs), aiQs)
	}
	if !strings.Contains(aiQs[0].StemLatex, "模块一选择第1题") {
		t.Fatalf("M1 Q1 corrupted: %+v", aiQs[0])
	}
	if !strings.Contains(aiQs[1].StemLatex, "最小值") || aiQs[1].AnswerLatex != "(2,-1)" {
		t.Fatalf("boundary duplicate M1 Q8 did not merge richer stem/answer: %+v", aiQs[1])
	}
	if aiQs[2].No != "1" || !strings.Contains(aiQs[2].StemLatex, "模块二填空第1题") || aiQs[2].AnswerLatex != "5" {
		t.Fatalf("M2 Q1 dropped or overwritten: %+v", aiQs[2])
	}
	if aiQs[3].No != "2" || aiQs[3].AnswerLatex != "3" {
		t.Fatalf("M2 Q2 missing: %+v", aiQs[3])
	}
}

// @regression HB-REG-CARBON-WAVE2-20270101
func TestMultiModuleDocxImportHTTPPG(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()
	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	teacherID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, 'docx_mm_t', 'teacher', 'hash', 1, false, '{}'::jsonb, $2)`,
		teacherID, now,
	); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(Deps{
		Pool: h.Pool, Box: box, Store: store,
		Auth: func(_ *http.Request) (assets.Actor, error) {
			return assets.Actor{ID: teacherID, Username: "docx_mm_t", Role: "teacher"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) { svc.MountRoutes(api) })

	makeDocx := func(lines []string) []byte {
		var b strings.Builder
		b.WriteString(`<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`)
		for _, ln := range lines {
			b.WriteString(`<w:p><w:r><w:t>` + ln + `</w:t></w:r></w:p>`)
		}
		b.WriteString(`</w:body></w:document>`)
		return buildTestDocx(t, map[string][]byte{"word/document.xml": []byte(b.String())})
	}

	examDoc := makeDocx([]string{
		"一、选择题（3分）",
		"1. 下列为偶数的是",
		"A. 1  B. 2  C. 3  D. 5",
		"二、填空题（4分）",
		"1. 解方程 3x=15 得 x=____",
	})
	ansDoc := makeDocx([]string{
		"一、选择题",
		"1. B 【解析】2是偶数",
		"二、填空题",
		"1. 5 【解析】15除以3得5",
	})

	body, _ := json.Marshal(map[string]any{
		"title":      "多模块Word导入卷",
		"subject":    "数学",
		"docx":       map[string]any{"name": "exam.docx", "data": base64.StdEncoding.EncodeToString(examDoc)},
		"answerDocx": map[string]any{"name": "ans.docx", "data": base64.StdEncoding.EncodeToString(ansDoc)},
		"useAi":      false,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/papers/import-docx", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("import-docx multi-module failed: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Questions []struct {
			ID            string `json:"id"`
			OrderIndex    int32  `json:"orderIndex"`
			No            string `json:"no"`
			AnswerLatex   string `json:"answerLatex"`
			AnalysisLatex string `json:"analysisLatex"`
		} `json:"questions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Questions) != 2 || resp.Questions[0].ID == resp.Questions[1].ID {
		t.Fatalf("expected 2 distinct slots for duplicate 1., got %+v", resp.Questions)
	}
	if resp.Questions[0].No != "1" || resp.Questions[0].AnswerLatex != "B" || resp.Questions[0].AnalysisLatex != "2是偶数" {
		t.Fatalf("module 1 Q1 mismatch: %+v", resp.Questions[0])
	}
	if resp.Questions[1].No != "1" || resp.Questions[1].AnswerLatex != "5" || resp.Questions[1].AnalysisLatex != "15除以3得5" {
		t.Fatalf("module 2 Q1 mismatch: %+v", resp.Questions[1])
	}
}
