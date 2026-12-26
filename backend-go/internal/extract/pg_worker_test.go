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
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func seedTeacherAndProvider(t *testing.T, h *testpg.Harness, box *crypto.SecretBox, llmURL string) (teacherID, providerID string) {
	t.Helper()
	ctx := context.Background()
	teacherID = uuid.NewString()
	providerID = uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	hash, err := crypto.HashPassword("StrongPass123!")
	if err != nil {
		t.Fatal(err)
	}
	prefs, _ := json.Marshal(map[string]any{"providerId": providerID, "embeddingMode": "auto"})
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, 'teacher', $3, 1, false, $4, $5)`,
		teacherID, "t_"+teacherID[:8], hash, prefs, now,
	); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	encKey, err := box.Seal("sk-mock-secret-key", providerID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx,
		`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, encrypted_key, shared, input_cost, output_cost, created_at)
		 VALUES ($1, $2, 'MockEngine', $3, $4, 'gpt-4o', 'off', $5, true, 2.5, 10.0, $6)`,
		providerID, teacherID, providers.APIOpenAICompletions, llmURL, encKey, now,
	); err != nil {
		t.Fatalf("seed provider: %v", err)
	}
	return teacherID, providerID
}

func TestPG16_RiverExtractPaperToIndexVectors_AndUnsupportedDiagramFallback(t *testing.T) {
	h := testpg.Open(t)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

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
	pngData := makeSmallPNG(t, 120, 80)

	// Track Stage-2 diagram render calls to verify UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE causes ZERO retries.
	var q2DiagramCalls int32
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/pdf/render-to-dir":
			var req pytools.PDFRenderToDirRequest
			_ = json.Unmarshal(raw, &req)
			dir := filepath.Join(workDir, filepath.FromSlash(req.OutputDir))
			_ = os.MkdirAll(dir, 0o755)
			p1Full := filepath.ToSlash(filepath.Join(req.OutputDir, "p1-full.jpg"))
			p1Prev := filepath.ToSlash(filepath.Join(req.OutputDir, "p1-prev.jpg"))
			p2Full := filepath.ToSlash(filepath.Join(req.OutputDir, "p2-full.jpg"))
			p2Prev := filepath.ToSlash(filepath.Join(req.OutputDir, "p2-prev.jpg"))
			for _, rel := range []string{p1Full, p1Prev, p2Full, p2Prev} {
				_ = os.WriteFile(filepath.Join(workDir, filepath.FromSlash(rel)), pngData, 0o600)
			}
			_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
				PageCount: 2,
				Pages: []pytools.RenderedPageMeta{
					{Page: 1, WidthPx: 120, HeightPx: 80, FullRelPath: p1Full, PreviewRelPath: p1Prev},
					{Page: 2, WidthPx: 120, HeightPx: 80, FullRelPath: p2Full, PreviewRelPath: p2Prev},
				},
			})
		case "/v2/image/crop-slice":
			var req pytools.CropSliceRequest
			_ = json.Unmarshal(raw, &req)
			outAbs := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
			_ = os.MkdirAll(filepath.Dir(outAbs), 0o755)
			_ = os.WriteFile(outAbs, pngData, 0o600)
			_ = json.NewEncoder(w).Encode(pytools.CropSliceResponse{
				Operation: req.Operation, OutputRelPath: req.OutputRelKey,
				Width: 60, Height: 40, Mime: "image/png", Bytes: int64(len(pngData)),
			})
		case "/diagram/render":
			if strings.Contains(string(raw), `"boxplot"`) {
				atomic.AddInt32(&q2DiagramCalls, 1)
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"detail":"boxplot not supported","error_code":"UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(pytools.DiagramRenderResponse{
				SVG: `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20"/></svg>`, TikZ: `\draw (0,0) circle (1);`,
				Width: 100, Height: 100,
			})
		case "/embed/local":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"embedding": []float64{0.6, 0.8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0},
				"engine":    "fastembed-test",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer pySrv.Close()

	// Mock LLM SSE server: handles Stage-1 multi-page extraction + Stage-2 diagram synthesis for Q1 & Q2.
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		bodyStr := string(raw)
		w.Header().Set("Content-Type", "text/event-stream")
		var argsJSON string
		switch {
		case strings.Contains(bodyStr, "数理矢量图声明式规格生成契约") && strings.Contains(bodyStr, "中位数"):
			argsJSON = `{"supported":true,"spec":{"kind":"chart","chart_type":"boxplot"}}`
		case strings.Contains(bodyStr, "数理矢量图声明式规格生成契约"):
			argsJSON = `{"supported":true,"spec":{"kind":"geometry","points":[{"id":"O","op":"coords","x":0,"y":0}]}}`
		default:
			// Stage-1 extraction returning 2 questions across 2 pages.
			argsJSON = `{"questions":[` +
				`{"no":"1","kind":"written","maxScore":5,"page":1,"figure_page":1,"figure_bbox":[100,100,400,400],"figureKind":"geometry","stemLatex":"如图，已知圆 O 半径为 2，求面积。","answerLatex":"4\\pi","knowledgePoints":["圆的面积"]},` +
				`{"no":"2","kind":"written","maxScore":6,"page":2,"figure_page":2,"figure_bbox":[120,150,520,450],"figureKind":"chart","stemLatex":"根据箱线图求中位数。","answerLatex":"12","knowledgePoints":["统计图表"]}` +
				`]}`
		}
		quoted, _ := json.Marshal(argsJSON)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\n", string(quoted))
		_, _ = fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":40}}\n\ndata: [DONE]\n\n")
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
		 VALUES ($1, $2, '期中测试卷', '数学', $3, '[]'::jsonb, 0, 'queued', '', 'library', $4, $4)`,
		paperID, teacherID, sfRaw, now,
	); err != nil {
		t.Fatalf("seed paper: %v", err)
	}

	// Listen for PG NOTIFY on hongbi_paper_events.
	notifyBus, err := queue.NewNotifyBus(h.Pool, nil, NotifyChannelPaperEvents)
	if err != nil {
		t.Fatal(err)
	}
	notifs, unsub := notifyBus.Subscribe(NotifyChannelPaperEvents, 32)
	defer unsub()
	busCtx, cancelBus := context.WithCancel(ctx)
	defer cancelBus()
	go func() { _ = notifyBus.Run(busCtx) }()
	select {
	case <-notifyBus.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("notify bus did not become ready")
	}

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()
	eng := agent.NewReActEngine(gw)

	extractW := &ExtractPaperWorker{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: eng, WorkDir: workDir,
	}
	vecW := &IndexVectorsWorker{
		Pool: h.Pool, Box: box, PyTools: pyClient, Gateway: gw,
	}

	qMgr, err := queue.NewManager(ctx, h.Pool, queue.Options{
		WorkersEnabled: true, DefaultConcurrency: 2, AnchorConcurrency: 1, TestOnly: true,
		ExtraWorkers: func(w *river.Workers) {
			river.AddWorker(w, extractW)
			river.AddWorker(w, vecW)
		},
	})
	if err != nil {
		t.Fatalf("queue.NewManager: %v", err)
	}
	extractW.RiverClient = qMgr.Client
	if err := qMgr.Start(ctx); err != nil {
		t.Fatalf("qMgr.Start: %v", err)
	}
	defer func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = qMgr.Stop(stopCtx)
	}()

	if _, err := qMgr.Insert(ctx, queue.ExtractPaperArgs{PaperID: paperID, OwnerID: teacherID}, nil); err != nil {
		t.Fatalf("enqueue extract_paper: %v", err)
	}

	// Wait until BOTH extract_paper (status=done) AND river-enqueued index_vectors (embeddings populated) finish.
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		var status string
		var embCount int
		_ = h.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, paperID).Scan(&status)
		_ = h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM paper_questions WHERE paper_id = $1 AND embedding IS NOT NULL`, paperID).Scan(&embCount)
		if status == "done" && embCount == 2 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}

	var pStatus string
	var pageCount int
	if err := h.Pool.QueryRow(ctx, `SELECT status, page_count FROM papers WHERE id = $1`, paperID).Scan(&pStatus, &pageCount); err != nil {
		t.Fatal(err)
	}
	if pStatus != "done" || pageCount != 2 {
		t.Fatalf("unexpected paper state: status=%s pages=%d", pStatus, pageCount)
	}

	var dpCount, srCount, piCount, pqEmbCount, qEmbCount int
	_ = h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM document_pages WHERE owner_id = $1`, paperID).Scan(&dpCount)
	_ = h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM spatial_regions`).Scan(&srCount)
	_ = h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM paper_items WHERE paper_id = $1`, paperID).Scan(&piCount)
	_ = h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM paper_questions WHERE paper_id = $1 AND embedding IS NOT NULL`, paperID).Scan(&pqEmbCount)
	_ = h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM questions WHERE owner_id = $1 AND embedding IS NOT NULL`, teacherID).Scan(&qEmbCount)
	if dpCount != 2 || srCount != 2 || piCount != 2 || pqEmbCount != 2 || qEmbCount != 2 {
		t.Fatalf("expected full DB persistence (dp=2 sr=2 pi=2 pqEmb=2 qEmb=2), got dp=%d sr=%d pi=%d pqEmb=%d qEmb=%d",
			dpCount, srCount, piCount, pqEmbCount, qEmbCount)
	}

	// Verify Q1 has SVG, while Q2 hit UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE with ZERO retries and retained only spatial evidence.
	if gotCalls := atomic.LoadInt32(&q2DiagramCalls); gotCalls != 1 {
		t.Fatalf("expected ZERO retries on UNSUPPORTED_DIAGRAM_FALLBACK_IMAGE (1 call total), got %d", gotCalls)
	}
	var q1Svg, q2Svg, q2Img *string
	var q1Mode, q2Mode string
	_ = h.Pool.QueryRow(ctx, `SELECT figure_svg, figure_mode FROM paper_questions WHERE paper_id = $1 AND no = '1'`, paperID).Scan(&q1Svg, &q1Mode)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_svg, figure_image_key, figure_mode FROM paper_questions WHERE paper_id = $1 AND no = '2'`, paperID).Scan(&q2Svg, &q2Img, &q2Mode)
	if q1Svg == nil || !strings.Contains(*q1Svg, "<circle") || q1Mode != "svg" {
		t.Fatalf("expected Q1 SVG synthesized, got svg=%v mode=%s", q1Svg, q1Mode)
	}
	if q2Svg != nil || q2Img != nil || q2Mode != "svg" {
		t.Fatalf("expected Q2 pending without original crop, got svg=%v img=%v mode=%s", q2Svg, q2Img, q2Mode)
	}

	var pending int
	if err := h.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM questions q JOIN paper_items pi ON pi.question_id=q.id JOIN spatial_regions r ON r.target_id=pi.id WHERE pi.paper_id=$1 AND pi.no='2' AND q.pool_status='incomplete' AND r.verification_status='rejected' AND r.crop_mode='default' AND r.crop_image_key IS NULL`, paperID).Scan(&pending); err != nil || pending != 1 {
		t.Fatalf("missing pending evidence: %d, %v", pending, err)
	}
	// Verify pg_notify('hongbi_paper_events') delivered done notification.
	sawDone := false
	for len(notifs) > 0 {
		n := <-notifs
		if strings.Contains(n.Payload, `"status":"done"`) && strings.Contains(n.Payload, paperID) {
			sawDone = true
		}
	}
	if !sawDone {
		t.Fatal("expected pg_notify on hongbi_paper_events with status=done")
	}
}
