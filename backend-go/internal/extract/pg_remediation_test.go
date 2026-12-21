package extract

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"
	"github.com/riverqueue/river/rivertype"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestPG16_ExtractRemediation_CanceledFailCleanup_UsageCount_PanicHandler_DocxRiver(t *testing.T) {
	h := testpg.Open(t)
	ctx := context.Background()

	box, err := crypto.NewSecretBox("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	workDir := t.TempDir()
	store, err := storage.NewLocalFS(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	pngData := makeSmallPNG(t, 64, 48)

	// 1. Verify canceled ctx during LLM phase still marks paper='failed' and deletes rendered page keys!
	runCtx, cancelRun := context.WithCancel(ctx)
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req pytools.PDFRenderToDirRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		dir := filepath.Join(workDir, filepath.FromSlash(req.OutputDir))
		_ = os.MkdirAll(dir, 0o755)
		p1 := filepath.ToSlash(filepath.Join(req.OutputDir, "p1.jpg"))
		_ = os.WriteFile(filepath.Join(workDir, filepath.FromSlash(p1)), pngData, 0o600)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
			PageCount: 1,
			Pages:     []pytools.RenderedPageMeta{{Page: 1, WidthPx: 64, HeightPx: 48, FullRelPath: p1, PreviewRelPath: p1}},
		})
	}))
	defer pySrv.Close()

	llmDone := make(chan struct{})
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cancelRun()
		select {
		case <-r.Context().Done():
		case <-llmDone:
		}
	}))
	defer llmSrv.Close()
	defer close(llmDone)

	teacherID, _ := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	paperID := uuid.NewString()
	srcKey := fmt.Sprintf("originals/paper/%s/cancel.pdf", paperID)
	_ = store.Put(ctx, srcKey, []byte("%PDF-1.4"))
	sfRaw, _ := json.Marshal([]map[string]any{{"key": srcKey, "mime": "application/pdf", "name": "cancel.pdf", "bytes": 8}})
	now := time.Now().UTC().Truncate(time.Millisecond)
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, full_latex, source_kind, created_at, updated_at)
		 VALUES ($1, $2, '取消测试卷', '数学', $3, '[]'::jsonb, 0, 'queued', '', '', 'library', $4, $4)`,
		paperID, teacherID, sfRaw, now,
	)
	if err != nil {
		t.Fatal(err)
	}

	pyClient, _ := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()
	ew := &ExtractPaperWorker{Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw), WorkDir: workDir}

	if rerr := ew.RunPaper(runCtx, paperID); rerr == nil {
		t.Fatal("expected RunPaper to fail on canceled context")
	}
	var st string
	if err := h.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, paperID).Scan(&st); err != nil {
		t.Fatal(err)
	}
	if st != "failed" {
		t.Fatalf("expected paper status='failed' even under canceled ctx, got %q", st)
	}
	fullPageKey := fmt.Sprintf("papers/%s/pages/page-1-full.jpg", paperID)
	if _, gerr := store.Get(ctx, fullPageKey, 1024*1024); gerr == nil {
		t.Fatalf("expected rendered page %s to be deleted on failure", fullPageKey)
	}

	// 2. Verify ExtractErrorHandler.HandlePanic transitions stuck 'extracting' paper to 'failed'.
	panicPaperID := uuid.NewString()
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, full_latex, source_kind, created_at, updated_at)
		 VALUES ($1, $2, 'Panic卷', '数学', '[]'::jsonb, '[]'::jsonb, 0, 'extracting', 'running', '', 'library', $3, $3)`,
		panicPaperID, teacherID, now,
	)
	if err != nil {
		t.Fatal(err)
	}
	encodedArgs, _ := json.Marshal(queue.ExtractPaperArgs{PaperID: panicPaperID, OwnerID: teacherID})
	eh := NewExtractErrorHandler(h.Pool, nil)
	res := eh.HandlePanic(ctx, &rivertype.JobRow{ID: 42, Kind: (queue.ExtractPaperArgs{}).Kind(), EncodedArgs: encodedArgs}, errors.New("boom"), "trace")
	if res == nil || !res.SetCancelled {
		t.Fatalf("expected HandlePanic to cancel extract_paper job, got %+v", res)
	}
	var panicStatus string
	_ = h.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, panicPaperID).Scan(&panicStatus)
	if panicStatus != "failed" {
		t.Fatalf("expected HandlePanic to mark paper failed, got %q", panicStatus)
	}

	// 3. Verify re-extract deleting an old question decrements shared questions.usage_count ONCE (not twice!)
	//    AND persists strict Zod rubric without extra keys.
	rePaperID := uuid.NewString()
	sharedQID := uuid.NewString()
	oldSlotID := uuid.NewString()
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, full_latex, source_kind, created_at, updated_at)
		 VALUES ($1, $2, '重提卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'extracting', '', '', 'library', $3, $3)`,
		rePaperID, teacherID, now,
	)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, usage_count, created_at, updated_at)
		 VALUES ($1, $2, 'verified', '数学', 'written', 5, '旧题', 2, $3, $3)`,
		sharedQID, teacherID, now,
	)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, 0, '99', 5, $5, $5)`,
		oldSlotID, rePaperID, sharedQID, teacherID, now,
	)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, max_score, stem_latex, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, 0, '99', 'written', 5, '旧题', $5, $5)`,
		oldSlotID, rePaperID, teacherID, sharedQID, now,
	)
	if err != nil {
		t.Fatal(err)
	}

	claimedRow, _, err := ew.persistExtractedPaperTx(ctx,
		sqlcgen.ClaimPaperForExtractionRow{
			ID: rePaperID, OwnerID: teacherID, Title: "重提卷", Subject: "数学",
			SourceKind: "library", UpdatedAt: now,
		},
		[]renderedPageAsset{{PageIndex: 1, SourcePageNo: 1, WidthPx: 64, HeightPx: 48, PDFMatrix: []byte("[]"), FullImageKey: "k1", PreviewImageKey: "k2"}},
		[]ExtractedQuestionRow{{
			No: "1", Kind: "written", MaxScore: 5, StemLatex: "新题", OptionsJson: []string{},
			OptionLayout: "auto", AnswerSource: "none", FigureKind: "none", FigureMode: "auto", KnowledgePoints: []string{},
			Rubric: []map[string]any{{"step": "步骤一", "points": 5.0, "extra": "drop-me"}},
		}},
		cropBundle{},
	)
	if err != nil {
		t.Fatalf("persistExtractedPaperTx failed: %v", err)
	}
	if claimedRow.Status != "done" {
		t.Fatalf("expected done, got %s", claimedRow.Status)
	}
	var nextUsage int
	_ = h.Pool.QueryRow(ctx, `SELECT usage_count FROM questions WHERE id = $1`, sharedQID).Scan(&nextUsage)
	if nextUsage != 1 {
		t.Fatalf("expected usage_count decremented ONCE from 2 -> 1 (not 0), got %d", nextUsage)
	}
	var savedRubricRaw string
	_ = h.Pool.QueryRow(ctx, `SELECT rubric::text FROM paper_questions WHERE paper_id = $1 AND no = '1'`, rePaperID).Scan(&savedRubricRaw)
	if len(savedRubricRaw) == 0 || bytes.Contains([]byte(savedRubricRaw), []byte("extra")) || !bytes.Contains([]byte(savedRubricRaw), []byte(`"id"`)) {
		t.Fatalf("expected Zod-strict rubric saved without extra keys, got %s", savedRubricRaw)
	}

	// 4. Verify import-docx with insert-only RiverClient atomically enqueues index_vectors into river_job!
	if _, err := queue.MigrateRiver(ctx, h.Pool); err != nil {
		t.Fatalf("MigrateRiver: %v", err)
	}
	insertClient, err := river.NewClient(riverpgxv5.New(h.Pool), &river.Config{})
	if err != nil {
		t.Fatalf("river.NewClient: %v", err)
	}
	svc, err := NewService(Deps{
		Pool: h.Pool, Box: box, Store: store, Engine: agent.NewReActEngine(gw), RiverClient: insertClient,
		Auth: func(_ *http.Request) (assets.Actor, error) {
			return assets.Actor{ID: teacherID, Username: "teacher", Role: "teacher"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) { svc.MountRoutes(api) })

	docXML := `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>1. 计算 1+1。</w:t></w:r></w:p></w:body></w:document>`
	docxRaw := buildTestDocx(t, map[string][]byte{"word/document.xml": []byte(docXML)})
	impBody, _ := json.Marshal(map[string]any{
		"title":   "向量入队验证卷",
		"subject": "数学",
		"docx":    map[string]any{"name": "vec.docx", "data": base64.StdEncoding.EncodeToString(docxRaw)},
		"useAi":   false,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/papers/import-docx", bytes.NewReader(impBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 on import-docx with RiverClient, got %d: %s", rec.Code, rec.Body.String())
	}
	var jobCount int
	if err := h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM river_job WHERE kind = 'index_vectors'`).Scan(&jobCount); err != nil {
		t.Fatal(err)
	}
	if jobCount < 1 {
		t.Fatalf("expected import-docx to enqueue index_vectors River job, got count=%d", jobCount)
	}
}
