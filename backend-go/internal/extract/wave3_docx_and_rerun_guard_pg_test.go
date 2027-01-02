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
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_DocxPoolStatusAndImportProjectionPG(t *testing.T) {
	// Unit boundary matrix for docxPoolStatus (0423-P0-1)
	if st := docxPoolStatus(PreparedDocxQuestion{No: "1", StemLatex: "（Word 试卷内容）", AnswerSource: "official", FigureKind: "none"}, nil); st != "incomplete" {
		t.Fatalf("fallback Word placeholder must be incomplete, got %q", st)
	}
	if st := docxPoolStatus(PreparedDocxQuestion{No: "1", StemLatex: "第 1 题", AnswerSource: "none", FigureKind: "none"}, nil); st != "incomplete" {
		t.Fatalf("bare placeholder stem must be incomplete, got %q", st)
	}
	if st := docxPoolStatus(PreparedDocxQuestion{
		No: "2", StemLatex: "综合题干", AnswerSource: "official", FigureKind: "none",
		Parts: []figures.QuestionPart{{ID: "p1", PartNo: "(1)", StemLatex: ""}},
	}, nil); st != "incomplete" {
		t.Fatalf("empty part stem must be incomplete, got %q", st)
	}
	if st := docxPoolStatus(PreparedDocxQuestion{No: "3", StemLatex: "求解 $2x=4$", AnswerSource: "ai_generated", FigureKind: "none"}, nil); st != "candidate" {
		t.Fatalf("ai_generated docx question must cap at candidate, got %q", st)
	}
	if st := docxPoolStatus(PreparedDocxQuestion{No: "4", StemLatex: "求解 $2x=4$", AnswerSource: "ai_unverified", FigureKind: "none"}, nil); st != "candidate" {
		t.Fatalf("ai_unverified docx question must cap at candidate, got %q", st)
	}
	if st := docxPoolStatus(PreparedDocxQuestion{No: "5", StemLatex: "求解 $2x=4$", AnswerSource: "official", AnalysisLatex: "推导[冲突待核]", FigureKind: "none"}, nil); st != "candidate" {
		t.Fatalf("conflict warning docx question must cap at candidate, got %q", st)
	}
	if st := docxPoolStatus(PreparedDocxQuestion{
		No: "6", StemLatex: "综合题", AnswerSource: "official", FigureKind: "none",
		Parts: []figures.QuestionPart{{ID: "p1", PartNo: "(1)", StemLatex: "求面积", AnalysisLatex: "[未经数值沙箱验证]"}},
	}, nil); st != "candidate" {
		t.Fatalf("part sandbox warning docx question must cap at candidate, got %q", st)
	}
	if st := docxPoolStatus(PreparedDocxQuestion{No: "7", StemLatex: "计算 1+1", AnswerSource: "none", FigureKind: "none"}, nil); st != "verified" {
		t.Fatalf("clean local no-figure docx question must remain verified, got %q", st)
	}

	// Real PG16 HTTP test: AI import-docx (no answer doc) writes candidate & projects poolStatus in HTTP JSON!
	h := testpg.Open(t)
	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		args := `{"questions":[{"no":"1","kind":"written","maxScore":5,"stemLatex":"求解方程 $3x=9$","answerLatex":"3","analysisLatex":"AI 解答"},{"no":"2","kind":"written","maxScore":5,"stemLatex":"第 2 题","answerLatex":"","analysisLatex":""}]}`
		quoted, _ := json.Marshal(args)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", string(quoted))
	}))
	defer llmSrv.Close()

	teacherID, _ := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()
	svc, err := NewService(Deps{
		Pool: h.Pool, Box: box, Store: store, Engine: agent.NewReActEngine(gw),
		Auth: func(_ *http.Request) (assets.Actor, error) {
			return assets.Actor{ID: teacherID, Username: "teacher", Role: "teacher"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) { svc.MountRoutes(api) })

	docXML := `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>1. 求解方程 3x=9</w:t></w:r></w:p></w:body></w:document>`
	docxRaw := buildTestDocx(t, map[string][]byte{"word/document.xml": []byte(docXML)})
	body, _ := json.Marshal(map[string]any{
		"title":   "AI Word 导卷",
		"subject": "数学",
		"docx":    map[string]any{"name": "ai.docx", "data": base64.StdEncoding.EncodeToString(docxRaw)},
		"useAi":   true,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/papers/import-docx", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("AI import-docx failed: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Questions []figures.PaperQuestionView `json:"questions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Questions) != 2 || resp.Questions[0].PoolStatus != "candidate" || resp.Questions[1].PoolStatus != "incomplete" {
		t.Fatalf("unexpected AI import-docx poolStatuses: %+v", resp.Questions)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_WorkerExtractProtectsReferencedAndVerifiedPoolQuestionsPG(t *testing.T) {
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
		if r.URL.Path != "/v2/pdf/render-to-dir" {
			http.NotFound(w, r)
			return
		}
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
	}))
	defer pySrv.Close()

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		argsJSON := `{"questions":[` +
			`{"no":"1","kind":"written","maxScore":5,"page":1,"stemLatex":"重提后的第1题新题干","answerLatex":"NEW1"},` +
			`{"no":"2","kind":"written","maxScore":5,"page":1,"stemLatex":"重提后的第2题新题干","answerLatex":"NEW2"},` +
			`{"no":"3","kind":"written","maxScore":5,"page":1,"stemLatex":"重提后的第3题新题干","answerLatex":"NEW3"}` +
			`]}`
		quoted, _ := json.Marshal(argsJSON)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", string(quoted))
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
		 VALUES ($1, $2, '防原位覆写测试卷', '数学', $3, '[]'::jsonb, 0, 'queued', '', 'library', $4, $4)`,
		paperID, teacherID, sfRaw, now,
	); err != nil {
		t.Fatal(err)
	}

	// Q1: verified + teacher (usage_count=1) -> MUST NOT be overwritten in-place!
	// Q2: candidate + ai_generated (usage_count=1) BUT referenced by a mistake -> MUST NOT be overwritten in-place!
	// Q3: candidate + ai_generated (usage_count=1) with zero references -> MAY be overwritten in-place!
	q1Old, q2Old, q3Old := uuid.NewString(), uuid.NewString(), uuid.NewString()
	for _, seed := range []struct {
		id, status, ansSrc, stem, ans, no string
		ord                               int
	}{
		{q1Old, "verified", "teacher", "教师已审定的第1题原题干", "OLD1", "1", 0},
		{q2Old, "candidate", "ai_generated", "有错题引用的第2题原题干", "OLD2", "2", 1},
		{q3Old, "candidate", "ai_generated", "未审无引用的第3题原题干", "OLD3", "3", 2},
	} {
		if _, err := h.Pool.Exec(ctx,
			`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, usage_count, created_at, updated_at)
			 VALUES ($1, $2, $3, '数学', 'written', 5, $4, $5, $6, 1, $7, $7)`,
			seed.id, teacherID, seed.status, seed.stem, seed.ans, seed.ansSrc, now,
		); err != nil {
			t.Fatal(err)
		}
		if _, err := h.Pool.Exec(ctx,
			`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, 5, $7, $7)`,
			uuid.NewString(), paperID, seed.id, teacherID, seed.ord, seed.no, now,
		); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, created_at, updated_at)
		 VALUES ($1, $2, $3, '关联错题', '有错题引用的第2题原题干', $4, $4)`,
		uuid.NewString(), teacherID, q2Old, now,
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
	worker := &ExtractPaperWorker{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw), WorkDir: workDir,
	}
	if err := worker.RunPaper(ctx, paperID); err != nil {
		t.Fatalf("RunPaper: %v", err)
	}

	// Verify Q1 & Q2 were NOT overwritten in-place: slots now point to brand-new question IDs, while old Q1 & Q2 remain intact with usage_count=0!
	slotQIDByNo := map[string]string{}
	rows, err := h.Pool.Query(ctx, `SELECT no, question_id FROM paper_items WHERE paper_id = $1`, paperID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var no, qid string
		if err := rows.Scan(&no, &qid); err != nil {
			t.Fatal(err)
		}
		slotQIDByNo[no] = qid
	}
	if slotQIDByNo["1"] == "" || slotQIDByNo["1"] == q1Old {
		t.Fatalf("verified+teacher Q1 must NOT be overwritten in-place: old=%s slot=%s", q1Old, slotQIDByNo["1"])
	}
	if slotQIDByNo["2"] == "" || slotQIDByNo["2"] == q2Old {
		t.Fatalf("mistake-referenced Q2 must NOT be overwritten in-place: old=%s slot=%s", q2Old, slotQIDByNo["2"])
	}
	if slotQIDByNo["3"] != q3Old {
		t.Fatalf("unreferenced unverified Q3 should reuse in-place: old=%s slot=%s", q3Old, slotQIDByNo["3"])
	}
	var q1Stem, q1Ans string
	var q1Usage int32
	if err := h.Pool.QueryRow(ctx, `SELECT stem_latex, answer_latex, usage_count FROM questions WHERE id=$1`, q1Old).Scan(&q1Stem, &q1Ans, &q1Usage); err != nil {
		t.Fatal(err)
	}
	if q1Stem != "教师已审定的第1题原题干" || q1Ans != "OLD1" || q1Usage != 0 {
		t.Fatalf("protected Q1 mutated: stem=%q ans=%q usage=%d", q1Stem, q1Ans, q1Usage)
	}
	var q2Stem, q2Ans string
	var q2Usage int32
	if err := h.Pool.QueryRow(ctx, `SELECT stem_latex, answer_latex, usage_count FROM questions WHERE id=$1`, q2Old).Scan(&q2Stem, &q2Ans, &q2Usage); err != nil {
		t.Fatal(err)
	}
	if q2Stem != "有错题引用的第2题原题干" || q2Ans != "OLD2" || q2Usage != 0 {
		t.Fatalf("protected Q2 mutated: stem=%q ans=%q usage=%d", q2Stem, q2Ans, q2Usage)
	}
}
