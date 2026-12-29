package httpx_test

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestM2CrossModuleEndToEnd_AssembleIndexAllRerankRedrawAndSSE(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	workDir := t.TempDir()
	storeDir := t.TempDir()
	store, err := storage.NewLocalFS(storeDir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}

	var embedCalls, rerankLLMCalls atomic.Int32
	var lastRankedOrder []string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/embeddings") {
			n := embedCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			vec := make([]float64, 1536)
			vec[0] = 1.0
			vec[1] = float64(n) * 0.001
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model": "bge-m3", "data": []map[string]any{{"embedding": vec}},
			})
			return
		}
		var reqBody map[string]any
		_ = json.NewDecoder(r.Body).Decode(&reqBody)
		bodyBytes, _ := json.Marshal(reqBody)
		bodyStr := string(bodyBytes)

		var toolArgs string
		switch {
		case strings.Contains(bodyStr, "语义检索重排器"):
			rerankLLMCalls.Add(1)
			reID := regexp.MustCompile(`id=([a-zA-Z0-9_-]+)`)
			matches := reID.FindAllStringSubmatch(bodyStr, -1)
			var ids []string
			for i := len(matches) - 1; i >= 0; i-- {
				ids = append(ids, matches[i][1])
			}
			lastRankedOrder = ids
			b, _ := json.Marshal(map[string]any{"rankedIds": ids})
			toolArgs = string(b)
		case strings.Contains(bodyStr, "先独立辨认"):
			toolArgs = `{"required_diagram_labels":[],"allowed_labels":[],"expected_panels":[]}`
		case strings.Contains(bodyStr, "独立视觉审查"):
			toolArgs = `{"topology_match":true,"markers_match":true,"labels_clean":true,"panel_layout_match":true,"no_spoiler":true,"correction":"","source_anomaly":""}`
		case strings.Contains(bodyStr, "用受限 hb_draw"):
			toolArgs = `{"code":"c=Canvas()\nc.circle((0,0),1)"}`
		default:
			toolArgs = `{"questions":[{"no":"1","kind":"written","maxScore":5,"page":1,"stemLatex":"立体几何外接球半径求解","answerLatex":"R=2","analysisLatex":"由正弦定理","knowledgePoints":["立体几何"]}]}`
		}
		quoted, _ := json.Marshal(toolArgs)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w,
			"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"tc1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":40,\"total_tokens\":160}}\n\ndata: [DONE]\n\n",
			string(quoted),
		)
	}))
	defer upstream.Close()

	pngData := makeSmallValidPNG(t)
	tinyJPG, _ := base64.StdEncoding.DecodeString("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=")
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/diagram/render-code":
			const svg = `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5"/></svg>`
			_ = json.NewEncoder(w).Encode(pytools.DiagramRenderCodeResponse{
				SVG: svg, SanitizedSHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(svg))),
				PNGBase64: base64.StdEncoding.EncodeToString(pngData), OutputBytes: len(pngData), Width: 16, Height: 16,
				Gate1:         pytools.Gate1Summary{Passed: true, VisibleGeometryCount: 1, PolicyVersion: "gate1-v3"},
				GlyphCoverage: pytools.GlyphCoverage{ZeroTofu: true, LoadedFonts: []string{"Noto Sans"}},
				Gate1Receipt:  "fixture-gate1-receipt", Landlock: "enforced_zero_fs",
			})
		case "/v2/pdf/render-to-dir":
			var req pytools.PDFRenderToDirRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			outDir := filepath.Join(workDir, filepath.FromSlash(req.OutputDir))
			_ = os.MkdirAll(outDir, 0o750)
			rel := filepath.ToSlash(filepath.Join(req.OutputDir, "p1.jpg"))
			_ = os.WriteFile(filepath.Join(workDir, filepath.FromSlash(rel)), tinyJPG, 0o640)
			_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
				PageCount: 1,
				Pages: []pytools.RenderedPageMeta{{
					Page: 1, WidthPx: 800, HeightPx: 1000, FullRelPath: rel, PreviewRelPath: rel,
				}},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer pySrv.Close()

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	defer pyClient.Close()

	testNetOpts := netguard.Options{AllowLoopbackForTest: true}
	cfg := &config.Config{
		PublicOrigin:    testOrigin,
		CookieSecure:    true,
		Brand:           config.DefaultBrandConfig,
		StorageDriver:   "local",
		LocalStorageDir: storeDir,
		WorkDir:         workDir,
		PyToolsURL:      pySrv.URL,
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:                 cfg,
		Pool:                   pg.Pool,
		Box:                    box,
		Storage:                store,
		PyTools:                pyClient,
		SkipGlobalRouteModules: true,
		RouteModules: []httpx.RouteRegistrar{
			httpx.MountM1ARoutesWithNetOpts(testNetOpts),
			httpx.MountM1BRoutes,
			httpx.MountM1CRoutes,
			httpx.MountM2ARoutesWithNetOpts(testNetOpts),
			httpx.MountM2BRoutesWithOptions(testNetOpts, nil),
			httpx.MountM2CRoutes,
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer httpx.CloseM2CHubs(srv)

	agentGW := agent.NewModelGateway(testNetOpts)
	extractW := &extract.ExtractPaperWorker{
		Pool: pg.Pool, Box: box, Store: store, PyTools: pyClient,
		Engine: agent.NewReActEngine(agentGW), WorkDir: workDir,
		RecordAuxUsage: func(ownerID string, meta agent.AIMeta) {
			srv.AuxUsage().Record(ownerID, meta.CallID, meta.InputTokens, meta.OutputTokens, meta.CostUsd)
		},
	}
	vectorW := &extract.IndexVectorsWorker{
		Pool: pg.Pool, Box: box, PyTools: pyClient, Gateway: agentGW,
	}
	qMgr, err := queue.NewManager(ctx, pg.Pool, queue.Options{
		WorkersEnabled:     true,
		DefaultConcurrency: 2,
		AnchorConcurrency:  1,
		ErrorHandler:       extract.NewExtractErrorHandler(pg.Pool, nil),
		ExtraWorkers: func(w *river.Workers) {
			river.AddWorker(w, extractW)
			river.AddWorker(w, vectorW)
		},
	})
	if err != nil {
		t.Fatalf("queue.NewManager: %v", err)
	}
	extractW.RiverClient = qMgr.Client
	workerCtx, cancelWorkers := context.WithCancel(ctx)
	defer cancelWorkers()
	if err := qMgr.Start(workerCtx); err != nil {
		t.Fatalf("qMgr.Start: %v", err)
	}
	defer func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = qMgr.Stop(stopCtx)
	}()

	f := &apiFixture{t: t, pg: pg, cfg: cfg, box: box, server: srv}
	f.seedUser("admin-1", "admin_m2", "admin", "AdminPass!2026", false, time.Time{})
	f.seedUser("teacher-1", "teacher_m2", "teacher", "TeacherPass!2026", false, time.Time{})
	tCookie := f.loginAs("teacher_m2", "TeacherPass!2026")

	encShared, _ := box.Seal("sk-shared-key", "prov-shared-emb")
	encChat, _ := box.Seal("sk-chat-key", "prov-chat-only")
	_, err = pg.Pool.Exec(ctx,
		`INSERT INTO providers (id, owner_id, name, api, base_url, model, embedding_model, encrypted_key, shared, input_cost, output_cost, created_at)
		 VALUES ('prov-shared-emb', 'admin-1', 'SharedEmb', 'openai-completions', $1, 'gpt-4o', 'bge-m3', $2, true, 2.5, 10.0, now()),
		        ('prov-chat-only', 'teacher-1', 'ChatOnly', 'openai-completions', $1, 'gpt-4o', NULL, $3, false, 2.5, 10.0, now())`,
		upstream.URL+"/v1", encShared, encChat,
	)
	if err != nil {
		t.Fatalf("seed providers: %v", err)
	}
	_, _ = pg.Pool.Exec(ctx, `UPDATE users SET prefs = '{"providerId":"prov-chat-only","embeddingMode":"auto"}'::jsonb WHERE id = 'teacher-1'`)

	createQ := func(stem string) string {
		rec := f.do(http.MethodPost, "/questions", map[string]any{
			"poolStatus": "verified", "subject": "数学", "kind": "written", "defaultMaxScore": 5,
			"stemLatex": stem, "answerLatex": "4", "figureKind": "geometry",
			"figureSvg": `<svg viewBox="0 0 10 10"><rect width="8" height="8"/></svg>`,
		}, tCookie, nil)
		if rec.Code != http.StatusCreated {
			t.Fatalf("POST /questions failed: %d %s", rec.Code, rec.Body.String())
		}
		return decodeJSON[struct {
			Question struct {
				ID string `json:"id"`
			} `json:"question"`
		}](t, rec).Question.ID
	}
	q1ID := createQ("立体几何四面体外接球体积第一题")
	q2ID := createQ("立体几何正方体截面面积第二题")

	wantSpace := agent.ExternalSpace(agent.ModelConfig{ProviderID: "prov-shared-emb", API: "openai-completions", BaseURL: upstream.URL + "/v1", EmbeddingModel: "bge-m3"})
	waitFor(t, 5*time.Second, func() bool {
		var sp1, sp2 string
		_ = pg.Pool.QueryRow(ctx, `SELECT embedding_space FROM questions WHERE id = $1 AND embedding IS NOT NULL`, q1ID).Scan(&sp1)
		_ = pg.Pool.QueryRow(ctx, `SELECT embedding_space FROM questions WHERE id = $1 AND embedding IS NOT NULL`, q2ID).Scan(&sp2)
		return sp1 == wantSpace && sp2 == wantSpace
	}, "pool questions vector indexing in shared external space")

	asmRec := f.do(http.MethodPost, "/papers/assemble", map[string]any{
		"title": "M2跨模块联调卷", "subject": "数学",
		"items": []map[string]any{{"questionId": q1ID, "no": "1"}, {"questionId": q2ID, "no": "2"}},
	}, tCookie, nil)
	if asmRec.Code != http.StatusCreated {
		t.Fatalf("POST /papers/assemble failed: %d %s", asmRec.Code, asmRec.Body.String())
	}
	asmBody := decodeJSON[struct {
		Paper struct {
			ID string `json:"id"`
		} `json:"paper"`
		Questions []struct {
			ID string `json:"id"`
		} `json:"questions"`
	}](t, asmRec)
	paperID, pq1ID := asmBody.Paper.ID, asmBody.Questions[0].ID

	idxRec := f.do(http.MethodPost, "/papers/"+paperID+"/index", map[string]any{"all": false}, tCookie, nil)
	if idxRec.Code != http.StatusAccepted {
		t.Fatalf("POST /papers/%s/index (all=false) failed: %d %s", paperID, idxRec.Code, idxRec.Body.String())
	}
	waitFor(t, 5*time.Second, func() bool {
		var cnt int
		_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM paper_questions WHERE paper_id = $1 AND embedding IS NOT NULL AND embedding_space = $2`, paperID, wantSpace).Scan(&cnt)
		return cnt == 2
	}, "paper_questions vector sync when pool questions were already indexed")

	callsBeforeForce := embedCalls.Load()
	idxAllRec := f.do(http.MethodPost, "/papers/"+paperID+"/index", map[string]any{"all": true}, tCookie, nil)
	if idxAllRec.Code != http.StatusAccepted {
		t.Fatalf("POST /papers/%s/index (all=true) failed: %d %s", paperID, idxAllRec.Code, idxAllRec.Body.String())
	}
	waitFor(t, 5*time.Second, func() bool {
		return embedCalls.Load() >= callsBeforeForce+2
	}, "POST /papers/{id}/index all=true forced re-embedding via River")

	rrRec := f.do(http.MethodPost, "/questions/search", map[string]any{
		"q": "立体几何", "mode": "rerank", "paperId": paperID, "limit": 2,
	}, tCookie, nil)
	if rrRec.Code != http.StatusOK {
		t.Fatalf("POST /questions/search mode=rerank failed: %d %s", rrRec.Code, rrRec.Body.String())
	}
	rrItems := decodeJSON[[]struct {
		ID string `json:"id"`
	}](t, rrRec)
	if rerankLLMCalls.Load() == 0 || len(rrItems) != 2 || len(lastRankedOrder) < 2 || rrItems[0].ID != lastRankedOrder[0] {
		t.Fatalf("expected M2-A ReActEngine rerank order %v, got calls=%d items=%+v", lastRankedOrder, rerankLLMCalls.Load(), rrItems)
	}
	if snap := srv.AuxUsage().Snapshot()["teacher-1"]; snap.TotalTokens < 160 {
		t.Fatalf("expected AuxUsage recorded from M2-B->M2-A rerank, got %+v", snap)
	}

	mRec := f.do(http.MethodPost, "/mistakes", map[string]any{
		"title": "外接球错题", "stemLatex": "立体几何四面体外接球体积第一题", "paperQuestionId": pq1ID,
	}, tCookie, nil)
	if mRec.Code != http.StatusCreated {
		t.Fatalf("POST /mistakes failed: %d %s", mRec.Code, mRec.Body.String())
	}
	mistakeID := decodeJSON[struct {
		ID string `json:"id"`
	}](t, mRec).ID

	pageKey := "originals/paper/" + paperID + "/page.png"
	if err := store.Put(ctx, pageKey, pngData); err != nil {
		t.Fatal(err)
	}
	if _, err := pg.Pool.Exec(ctx, `
		WITH source AS (
			INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no,
				width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at)
			VALUES (gen_random_uuid(), 'paper', $1, $1, 1, 0, 1, 16, 16, 0, $2, $2, now()) RETURNING id
		)
		INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_mode,
			origin, verification_status, verification_note, created_at, updated_at)
		SELECT gen_random_uuid(), id, 'question_stem_figure', $3, '', '[100,100,900,900]', 'default',
			'ai', 'unverified', '', now(), now() FROM source`, paperID, pageKey, pq1ID); err != nil {
		t.Fatalf("seed redraw reference: %v", err)
	}

	rdRec := f.do(http.MethodPost, "/papers/"+paperID+"/questions/"+pq1ID+"/redraw-figure", map[string]any{
		"figureKind": "geometry",
	}, tCookie, nil)
	if rdRec.Code != http.StatusOK {
		t.Fatalf("POST redraw-figure failed: %d %s", rdRec.Code, rdRec.Body.String())
	}
	mGet := decodeJSON[struct {
		FigureMode string  `json:"figureMode"`
		FigureSvg  *string `json:"figureSvg"`
	}](t, f.do(http.MethodGet, "/mistakes/"+mistakeID, nil, tCookie, nil))
	if mGet.FigureMode != "svg" || mGet.FigureSvg == nil || !strings.Contains(*mGet.FigureSvg, "<circle") {
		t.Fatalf("expected M2-C mistake figureSvg synced after M2-A redraw, got %+v", mGet)
	}

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	createPaperRec := f.do(http.MethodPost, "/papers", map[string]any{
		"title": "SSE实提联调卷", "subject": "数学",
		"sourceFiles": []map[string]any{{"name": "p1.jpg", "mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(tinyJPG)}},
	}, tCookie, nil)
	if createPaperRec.Code != http.StatusCreated {
		t.Fatalf("POST /papers failed: %d %s", createPaperRec.Code, createPaperRec.Body.String())
	}
	visPaperID := decodeJSON[struct {
		ID string `json:"id"`
	}](t, createPaperRec).ID

	sseCtx, cancelSSE := context.WithTimeout(ctx, 8*time.Second)
	defer cancelSSE()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/papers/"+visPaperID+"/events", nil)
	sseReq.AddCookie(tCookie)
	sseResp, err := ts.Client().Do(sseReq)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer sseResp.Body.Close()
	sc := bufio.NewScanner(sseResp.Body)
	gotSSEFrame := false
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "data: ") && strings.Contains(line, visPaperID) {
			gotSSEFrame = true
			if strings.Contains(line, `"status":"done"`) {
				break
			}
		}
		var st string
		_ = pg.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, visPaperID).Scan(&st)
		if st == "done" && gotSSEFrame {
			break
		}
	}
	waitFor(t, 5*time.Second, func() bool {
		var st string
		_ = pg.Pool.QueryRow(ctx, `SELECT status FROM papers WHERE id = $1`, visPaperID).Scan(&st)
		return st == "done"
	}, "visual paper extracted to done by M2-A ExtractPaperWorker")
}

func waitFor(t *testing.T, timeout time.Duration, cond func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(35 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}
