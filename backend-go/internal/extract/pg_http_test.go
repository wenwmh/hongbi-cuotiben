package extract

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func diagramRenderFixture(svg string, pngData []byte) pytools.DiagramRenderCodeResponse {
	return pytools.DiagramRenderCodeResponse{
		SVG: svg, SanitizedSHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(svg))),
		PNGBase64: base64.StdEncoding.EncodeToString(pngData), OutputBytes: len(pngData), Width: 120, Height: 80,
		Gate1:         pytools.Gate1Summary{Passed: true, VisibleGeometryCount: 1, PolicyVersion: "gate1-v3"},
		GlyphCoverage: pytools.GlyphCoverage{ZeroTofu: true, LoadedFonts: []string{"Noto Sans"}},
		Gate1Receipt:  "fixture-gate1-receipt", Landlock: "enforced_zero_fs",
	}
}

func diagramModelFixture(bodyStr string) string {
	var toolArgs string
	switch {
	case strings.Contains(bodyStr, "先独立辨认"):
		toolArgs = `{"required_diagram_labels":[],"allowed_labels":[],"expected_panels":[]}`
	case strings.Contains(bodyStr, "独立视觉审查"):
		toolArgs = `{"topology_match":true,"markers_match":true,"labels_clean":true,"panel_layout_match":true,"no_spoiler":true,"correction":"","source_anomaly":""}`
	case strings.Contains(bodyStr, "用受限 hb_draw") && strings.Contains(bodyStr, "中位数"):
		toolArgs = `{"code":"c=Canvas()\nc.boxplot()"}`
	case strings.Contains(bodyStr, "用受限 hb_draw") && strings.Contains(bodyStr, "正方形"):
		toolArgs = `{"code":"c=Canvas()\nc.polygon([(0,0),(1,0),(1,1),(0,1)])"}`
	case strings.Contains(bodyStr, "用受限 hb_draw"):
		toolArgs = `{"code":"c=Canvas()\nc.circle((0,0),1)"}`
	}
	return toolArgs
}

func TestPG16_RedrawFigure_SuccessAndCancelZeroDirtyWrite(t *testing.T) {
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

	llmStarted := make(chan struct{}, 2)
	blockLLM := make(chan struct{})
	var firstRequest atomic.Bool
	pngData := makeSmallPNG(t, 120, 80)

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if firstRequest.CompareAndSwap(false, true) {
			llmStarted <- struct{}{}
			select {
			case <-r.Context().Done():
				return
			case <-blockLLM:
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		args := diagramModelFixture(string(raw))
		quoted, _ := json.Marshal(args)
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n", string(quoted))
	}))
	defer llmSrv.Close()

	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/v2/diagram/render-code" {
			http.NotFound(w, r)
			return
		}
		const svg = `<svg viewBox="0 0 120 80"><rect x="10" y="10" width="60" height="60"/></svg>`
		_ = json.NewEncoder(w).Encode(diagramRenderFixture(svg, pngData))
	}))
	defer pySrv.Close()

	teacherID, _ := seedTeacherAndProvider(t, h, box, llmSrv.URL)
	paperID, qID, pqID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	t0 := time.Now().UTC().Add(-time.Minute).Truncate(time.Millisecond)
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		 VALUES ($1, $2, '几何卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', 'done', 'library', $3, $3)`,
		paperID, teacherID, t0,
	)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, figure_kind, figure_mode, figure_image_key, usage_count, created_at, updated_at)
		 VALUES ($1, $2, 'verified', '数学', 'written', 5, '已知正方形 ABCD', 'geometry', 'auto', 'papers/source/figures/crop.png', 1, $3, $3)`,
		qID, teacherID, t0,
	)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Pool.Exec(ctx,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, 0, '1', 5, $5, $5)`,
		pqID, paperID, qID, teacherID, t0,
	)
	if err != nil {
		t.Fatal(err)
	}

	pageKey := "originals/paper/" + paperID + "/page.png"
	if err := store.Put(ctx, pageKey, pngData); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Pool.Exec(ctx, `
		WITH source AS (
			INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, source_file_index, source_page_no,
				width_px, height_px, rotation_deg, full_image_key, preview_image_key, created_at)
			VALUES (gen_random_uuid(), 'paper', $1, $1, 1, 0, 1, 120, 80, 0, $2, $2, now()) RETURNING id
		)
		INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_mode,
			origin, verification_status, verification_note, created_at, updated_at)
		SELECT gen_random_uuid(), id, 'question_stem_figure', $3, '', '[100,100,900,900]', 'default',
			'ai', 'unverified', '', now(), now() FROM source`, paperID, pageKey, pqID); err != nil {
		t.Fatalf("seed redraw reference: %v", err)
	}

	pyClient, _ := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	gw := agent.NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = llmSrv.Client()
	svc, err := NewService(Deps{
		Pool: h.Pool, Box: box, Store: store, PyTools: pyClient, Engine: agent.NewReActEngine(gw),
		Auth: func(_ *http.Request) (assets.Actor, error) {
			return assets.Actor{ID: teacherID, Username: "teacher", Role: "teacher"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := chi.NewRouter()
	router.Route("/api", func(api chi.Router) { svc.MountRoutes(api) })

	// 1. Mid-flight client cancel -> ZERO dirty writes in PostgreSQL!
	reqCtx, cancelReq := context.WithCancel(ctx)
	req := httptest.NewRequest(http.MethodPost, "/api/questions/"+qID+"/redraw-figure", strings.NewReader(`{"figureKind":"geometry"}`)).WithContext(reqCtx)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()

	doneCh := make(chan struct{})
	go func() {
		router.ServeHTTP(rec, req)
		close(doneCh)
	}()
	select {
	case <-llmStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("LLM request did not start")
	}
	cancelReq()
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled redraw handler did not return promptly")
	}
	close(blockLLM)

	var afterCancelSvg *string
	var afterCancelUpdated time.Time
	_ = h.Pool.QueryRow(ctx, `SELECT figure_svg, updated_at FROM questions WHERE id = $1`, qID).Scan(&afterCancelSvg, &afterCancelUpdated)
	if afterCancelSvg != nil || !afterCancelUpdated.UTC().Equal(t0) {
		t.Fatalf("cancelled redraw must NOT write DB! got svg=%v updatedAt=%v (want nil, %v)", afterCancelSvg, afterCancelUpdated, t0)
	}

	// 2. Happy path redraw on /api/papers/{id}/questions/{qid}/redraw-figure accepts empty body + application/json!
	req2 := httptest.NewRequest(http.MethodPost, "/api/papers/"+paperID+"/questions/"+pqID+"/redraw-figure", http.NoBody)
	req2.Header.Set("Content-Type", "application/json")
	rec2 := httptest.NewRecorder()
	router.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 on redraw-figure, got %d: %s", rec2.Code, rec2.Body.String())
	}
	var redrawResp struct {
		FigureSvg  string `json:"figureSvg"`
		FigureMode string `json:"figureMode"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &redrawResp); err != nil {
		t.Fatalf("unmarshal redraw response: %v", err)
	}
	if !strings.Contains(redrawResp.FigureSvg, `<rect`) || redrawResp.FigureMode != "svg" {
		t.Fatalf("expected sanitized SVG in response, got %+v", redrawResp)
	}
	var isolated bool
	if err := h.Pool.QueryRow(ctx, `SELECT figure_image_key IS NULL AND evidence_image_key='papers/source/figures/crop.png'
 AND (SELECT count(*) FROM question_revisions WHERE question_id=$1)=2
 AND EXISTS(SELECT FROM question_figures WHERE question_id=$1 AND kind='svg' AND gate2='passed')
 FROM questions WHERE id=$1`, qID).Scan(&isolated); err != nil || !isolated {
		t.Fatalf("expected exactly one committed redraw and private evidence: %v", err)
	}
	var dbQSvg, dbPqSvg *string
	_ = h.Pool.QueryRow(ctx, `SELECT figure_svg FROM questions WHERE id = $1`, qID).Scan(&dbQSvg)
	_ = h.Pool.QueryRow(ctx, `SELECT figure_svg FROM paper_questions WHERE id = $1`, pqID).Scan(&dbPqSvg)
	if dbQSvg == nil || dbPqSvg == nil || !strings.Contains(*dbQSvg, "<rect") || !strings.Contains(*dbPqSvg, "<rect") {
		t.Fatalf("expected DB questions and paper_questions synced with SVG, got q=%v pq=%v", dbQSvg, dbPqSvg)
	}
	checkReviewedRedraw(t, svc, teacherID, qID, pqID, pngData)
}

func TestPG16_ImportDocx_AndRecognizeQuestion(t *testing.T) {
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

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		args := `{"title":"一次函数综合","no":"18","kind":"written","maxScore":8,"stemLatex":"已知一次函数 $y=2x+1$。","parts":[{"id":"p1","partNo":"(1)","kind":"written","maxScore":4,"stemLatex":"求与 y 轴交点。","answerLatex":"(0,1)"},{"id":"p2","partNo":"(2)","kind":"written","maxScore":4,"stemLatex":"求斜率。","answerLatex":"2"}],"figureKind":"none","knowledgePoints":["一次函数"]}`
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

	// 1. POST /api/papers/import-docx (local mode with OMML + embedded PNG)
	pngBytes := makeSmallPNG(t, 40, 30)
	docXML := `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>1. 计算 </w:t></w:r><m:oMath><m:f><m:num><m:r><m:t>3</m:t></m:r></m:num><m:den><m:r><m:t>4</m:t></m:r></m:den></m:f></m:oMath><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:p>
    <w:p><w:r><w:t>【答案】0.75</w:t></w:r></w:p>
  </w:body>
</w:document>`
	relsXML := `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fig.png"/></Relationships>`
	docxRaw := buildTestDocx(t, map[string][]byte{
		"word/document.xml":            []byte(docXML),
		"word/_rels/document.xml.rels": []byte(relsXML),
		"word/media/fig.png":           pngBytes,
	})
	importBody, _ := json.Marshal(map[string]any{
		"title":   "周测 Word 卷",
		"subject": "数学",
		"docx":    map[string]any{"name": "weekly.docx", "data": base64.StdEncoding.EncodeToString(docxRaw)},
		"useAi":   false,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/papers/import-docx", bytes.NewReader(importBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 on import-docx, got %d: %s", rec.Code, rec.Body.String())
	}
	var impResp struct {
		Paper struct {
			ID string `json:"id"`
		} `json:"paper"`
		Questions []struct {
			StemLatex      string  `json:"stemLatex"`
			FigureImageKey *string `json:"figureImageKey"`
		} `json:"questions"`
		Stats struct {
			MathCount  int `json:"mathCount"`
			ImageCount int `json:"imageCount"`
		} `json:"stats"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &impResp); err != nil {
		t.Fatal(err)
	}
	if len(impResp.Questions) != 1 || impResp.Stats.MathCount != 1 || impResp.Stats.ImageCount != 1 || impResp.Questions[0].FigureImageKey == nil {
		t.Fatalf("unexpected import-docx response: %+v", impResp)
	}
	if _, err := store.Get(ctx, *impResp.Questions[0].FigureImageKey, 1024*1024); err != nil {
		t.Fatalf("expected docx embedded figure stored in storage.Store: %v", err)
	}
	var status, kind string
	if err := h.Pool.QueryRow(ctx, "SELECT pool_status,figure_kind FROM questions WHERE figure_image_key=$1", *impResp.Questions[0].FigureImageKey).Scan(&status, &kind); err != nil || status != "incomplete" || kind != "none" {
		t.Fatalf("local DOCX image must await review: %q %q %v", status, kind, err)
	}

	// 2. POST /api/tools/parse-docx rejects XXE attack with HTTP 400
	xxeDocx := buildTestDocx(t, map[string][]byte{
		"word/document.xml": []byte(`<!DOCTYPE a [<!ENTITY b SYSTEM "file:///etc/passwd">]><w:document/>`),
	})
	parseBody, _ := json.Marshal(map[string]string{"data": base64.StdEncoding.EncodeToString(xxeDocx)})
	reqXXE := httptest.NewRequest(http.MethodPost, "/api/tools/parse-docx", bytes.NewReader(parseBody))
	reqXXE.Header.Set("Content-Type", "application/json")
	recXXE := httptest.NewRecorder()
	router.ServeHTTP(recXXE, reqXXE)
	if recXXE.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for XXE docx, got %d", recXXE.Code)
	}

	// 3. POST /api/tools/recognize-question uses mime (matching frontend) and rejects unknown field "name"
	badRecogBody, _ := json.Marshal(map[string]any{
		"image": map[string]any{"name": "q.png", "data": base64.StdEncoding.EncodeToString(pngBytes)},
	})
	reqBadRec := httptest.NewRequest(http.MethodPost, "/api/tools/recognize-question", bytes.NewReader(badRecogBody))
	reqBadRec.Header.Set("Content-Type", "application/json")
	recBadRec := httptest.NewRecorder()
	router.ServeHTTP(recBadRec, reqBadRec)
	if recBadRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown field 'name' on recognize-question, got %d", recBadRec.Code)
	}

	recogBody, _ := json.Marshal(map[string]any{
		"image":           map[string]any{"mime": "image/png", "data": base64.StdEncoding.EncodeToString(pngBytes)},
		"checkDuplicates": true,
	})
	reqRec := httptest.NewRequest(http.MethodPost, "/api/tools/recognize-question", bytes.NewReader(recogBody))
	reqRec.Header.Set("Content-Type", "application/json")
	recRec := httptest.NewRecorder()
	router.ServeHTTP(recRec, reqRec)
	if recRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on recognize-question, got %d: %s", recRec.Code, recRec.Body.String())
	}
	if !strings.Contains(recRec.Body.String(), `"partNo":"(1)"`) || !strings.Contains(recRec.Body.String(), `"partNo":"(2)"`) {
		t.Fatalf("expected composite parts in recognize-question response, got %s", recRec.Body.String())
	}
}
