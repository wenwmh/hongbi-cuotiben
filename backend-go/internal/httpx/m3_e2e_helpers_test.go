package httpx_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

type m3MockCounters struct {
	solveCalls              atomic.Int32
	gradeCalls              atomic.Int32
	imgSearchCalls          atomic.Int32
	corrCheckCalls          atomic.Int32
	corrCheckPromptSawGuard atomic.Bool
	corrCheckPromptLeaked   atomic.Bool
}

func makeValidTestJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: 235, G: 240, B: 250, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	return buf.Bytes()
}

func newM3MockUpstream(c *m3MockCounters) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var reqBody map[string]any
		_ = json.NewDecoder(r.Body).Decode(&reqBody)
		bodyBytes, _ := json.Marshal(reqBody)
		bodyStr := string(bodyBytes)

		var toolArgs string
		switch {
		case strings.Contains(bodyStr, "独立阅卷契约"):
			toolArgs = `{"reading":"$x=2$","verdict":"partial","score":5,"max_score":10,"comment":"缺少负根","error_tag":"case_miss","intentSummary":"因式分解求根","issues":[],"questionToTeacher":"","part_results":[],"step_scores":[{"stepId":"r1","step":"因式分解","score":5,"maxScore":5,"note":"正确"},{"stepId":"r2","step":"写出两根","score":0,"maxScore":5,"note":"漏负根"}]}`
		case strings.Contains(bodyStr, "独立求解原则"):
			c.solveCalls.Add(1)
			toolArgs = `{"questions":[{"no":"1","kind":"written","maxScore":10,"stemLatex":"解方程 $x^2 - 4 = 0$","answerLatex":"SECRET_ANCHOR_ANSWER","analysisLatex":"SECRET_ANCHOR_ANALYSIS","rubric":[{"id":"r1","step":"因式分解","points":5},{"id":"r2","step":"写出两根","points":5}]}]}`
		case strings.Contains(bodyStr, "拍照搜题助手"):
			c.imgSearchCalls.Add(1)
			toolArgs = `{"queryText":"解方程 x^2 - 4 = 0","summary":"一元二次方程求解"}`
		case strings.Contains(bodyStr, "【订正作答】进行 AI 复批"):
			c.corrCheckCalls.Add(1)
			if strings.Contains(bodyStr, "切勿直接复述参考解析") {
				c.corrCheckPromptSawGuard.Store(true)
			}
			if strings.Contains(bodyStr, "SECRET_ANCHOR_ANALYSIS") || strings.Contains(bodyStr, "SECRET_ANCHOR_ANSWER") {
				c.corrCheckPromptLeaked.Store(true)
			}
			toolArgs = `{"verdict":"correct","summary":"因式分解与两根均正确","missingPoints":[],"suggestMastered":true}`
		default:
			c.gradeCalls.Add(1)
			toolArgs = `{"results":[{"question_no":"1","page":1,"pages":[1],"verdict":"partial","score":5,"max_score":10,"needs_review":false,"student_answer_latex":"$x=2$","wrong_excerpt_latex":"漏掉负根 $x=-2$","comment":"缺少负根","error_tag":"case_miss","student_steps":["(x-2)(x+2)=0","x=2"],"step_scores":[{"stepId":"r1","step":"因式分解","score":5,"maxScore":5,"note":"正确"},{"stepId":"r2","step":"写出两根","score":0,"maxScore":5,"note":"漏负根"}],"answer_regions":[{"page":1,"bbox":[100,200,750,460]}]}]}`
		}
		quoted, _ := json.Marshal(toolArgs)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w,
			"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"tc1\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":60,\"completion_tokens\":30,\"total_tokens\":90}}\n\ndata: [DONE]\n\n",
			string(quoted),
		)
	}))
}

func newM3MockPyTools(workDir string, validJPG []byte) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/pdf/render-to-dir":
			var req pytools.PDFRenderToDirRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			absDir := filepath.Join(workDir, filepath.FromSlash(req.OutputDir))
			_ = os.MkdirAll(absDir, 0o750)
			fullRel := filepath.ToSlash(filepath.Join(req.OutputDir, "p1_full.jpg"))
			prevRel := filepath.ToSlash(filepath.Join(req.OutputDir, "p1_prev.jpg"))
			_ = os.WriteFile(filepath.Join(workDir, filepath.FromSlash(fullRel)), validJPG, 0o640)
			_ = os.WriteFile(filepath.Join(workDir, filepath.FromSlash(prevRel)), validJPG, 0o640)
			_ = json.NewEncoder(w).Encode(pytools.PDFRenderToDirResponse{
				PageCount: 1,
				Pages: []pytools.RenderedPageMeta{{
					Page: 1, WidthPx: 160, HeightPx: 160,
					PDFMatrix:      [6]float64{1, 0, 0, 1, 0, 0},
					FullRelPath:    fullRel,
					PreviewRelPath: prevRel,
				}},
			})
		case "/v2/image/crop-slice":
			var req pytools.CropSliceRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			outAbs := filepath.Join(workDir, filepath.FromSlash(req.OutputRelKey))
			_ = os.MkdirAll(filepath.Dir(outAbs), 0o750)
			_ = os.WriteFile(outAbs, validJPG, 0o640)
			coverage := make([][]int, len(req.Regions))
			for i := range coverage {
				coverage[i] = []int{i}
			}
			_ = json.NewEncoder(w).Encode(pytools.CropSliceResponse{
				Coverage: coverage, RegionCount: len(coverage),
				Operation: req.Operation, OutputRelPath: req.OutputRelKey,
				Width: 160, Height: 160, Mime: "image/jpeg", Bytes: int64(len(validJPG)),
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
}

func streamSubmit50MiB(t *testing.T, ts *httptest.Server, asgnID string, sCookie *http.Cookie, pdfBytes int) {
	t.Helper()
	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		defer pw.Close()
		defer mw.Close()
		_ = mw.WriteField("note", "50MiB流式交卷")
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", `form-data; name="files"; filename="hw-50mb.pdf"`)
		h.Set("Content-Type", "application/pdf")
		part, err := mw.CreatePart(h)
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		header := []byte("%PDF-1.4\n%")
		footer := []byte("\n%%EOF\n")
		_, _ = part.Write(header)
		rem := pdfBytes - len(header) - len(footer)
		chunk := bytes.Repeat([]byte("A"), 64*1024)
		for rem > 0 {
			n := len(chunk)
			if rem < n {
				n = rem
			}
			if _, wErr := part.Write(chunk[:n]); wErr != nil {
				_ = pw.CloseWithError(wErr)
				return
			}
			rem -= n
		}
		_, _ = part.Write(footer)
	}()
	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/student/assignments/"+asgnID+"/submit", pr)
	if err != nil {
		t.Fatalf("new 50MiB request: %v", err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("Origin", testOrigin)
	req.AddCookie(sCookie)
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("50MiB streaming submit failed: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		t.Fatalf("50MiB submit status=%d body=%s", resp.StatusCode, string(body))
	}
	if !strings.Contains(string(body), fmt.Sprintf(`"bytes":%d`, pdfBytes)) {
		t.Fatalf("expected stored file bytes=%d in response, got %s", pdfBytes, string(body))
	}
}

func assertNoSecretLeak(t *testing.T, label, body string) {
	t.Helper()
	for _, secret := range []string{"SECRET_ANCHOR_ANSWER", "SECRET_ANCHOR_ANALYSIS"} {
		if strings.Contains(body, secret) {
			t.Fatalf("showAnswers=false anti-leak failed on %s: leaked %s", label, secret)
		}
	}
}

func verifyCrossPaperAggregation(t *testing.T, f *apiFixture, pg *testpg.Harness, classID string, tCookie, sCookie *http.Cookie, jpg []byte) {
	t.Helper()
	ctx := context.Background()
	qRec := f.do(http.MethodPost, "/questions", map[string]any{
		"poolStatus": "verified", "subject": "数学", "kind": "written", "defaultMaxScore": 10,
		"stemLatex": "跨卷聚合原题 $x^2 - 4 = 0$", "answerLatex": "SECRET_ANCHOR_ANSWER", "analysisLatex": "SECRET_ANCHOR_ANALYSIS",
	}, tCookie, nil)
	if qRec.Code != http.StatusCreated {
		t.Fatalf("POST /questions failed: %d %s", qRec.Code, qRec.Body.String())
	}
	qID := decodeJSON[struct {
		Question struct {
			ID string `json:"id"`
		} `json:"question"`
	}](t, qRec).Question.ID

	asmRec := f.do(http.MethodPost, "/papers/assemble", map[string]any{
		"title": "跨卷聚合考试二", "subject": "数学", "items": []map[string]any{{"questionId": qID, "no": "1"}},
	}, tCookie, nil)
	if asmRec.Code != http.StatusCreated {
		t.Fatalf("POST /papers/assemble failed: %d %s", asmRec.Code, asmRec.Body.String())
	}
	paperID := decodeJSON[struct {
		Paper struct {
			ID string `json:"id"`
		} `json:"paper"`
	}](t, asmRec).Paper.ID

	priorMID := uuid.NewString()
	_, err := pg.Pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, attempt_count, history_result_ids, normalized_text, created_at, updated_at)
		 VALUES ($1, 'student-e2e', $2, '历史同题错题', '跨卷聚合原题 $x^2 - 4 = 0$', '$x=1$', 'SECRET_ANCHOR_ANALYSIS', 1, '["prev-res-1"]'::jsonb, '跨卷聚合原题', now(), now())`,
		priorMID, qID,
	)
	if err != nil {
		t.Fatalf("seed prior student mistake: %v", err)
	}

	asgn2Rec := f.do(http.MethodPost, "/assignments", map[string]any{
		"classId": classID, "title": "跨卷聚合测试作业二", "paperId": paperID, "showAnswers": false,
	}, tCookie, nil)
	if asgn2Rec.Code != http.StatusCreated {
		t.Fatalf("create assignment 2 failed: %d %s", asgn2Rec.Code, asgn2Rec.Body.String())
	}
	asgn2 := decodeJSON[struct {
		ID      string `json:"id"`
		BatchID string `json:"batchId"`
	}](t, asgn2Rec)

	sub2Rec := f.do(http.MethodPost, "/student/assignments/"+asgn2.ID+"/submit", map[string]any{
		"files": []map[string]any{{"name": "p1.jpg", "mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(jpg)}},
	}, sCookie, nil)
	if sub2Rec.Code != http.StatusOK && sub2Rec.Code != http.StatusCreated {
		t.Fatalf("submit assignment 2 failed: %d %s", sub2Rec.Code, sub2Rec.Body.String())
	}
	if rec := f.do(http.MethodPost, "/assignments/"+asgn2.ID+"/grade", nil, tCookie, nil); rec.Code != http.StatusOK {
		t.Fatalf("grade assignment 2 failed: %d %s", rec.Code, rec.Body.String())
	}
	waitFor(t, 15*time.Second, func() bool {
		var st string
		_ = pg.Pool.QueryRow(ctx, `SELECT status FROM submissions WHERE batch_id=$1 LIMIT 1`, asgn2.BatchID).Scan(&st)
		return st == "done"
	}, "assignment 2 graded by River worker")

	if rec := f.do(http.MethodPost, "/assignments/"+asgn2.ID+"/return", nil, tCookie, nil); rec.Code != http.StatusOK {
		t.Fatalf("return assignment 2 failed: %d %s", rec.Code, rec.Body.String())
	}
	var attemptCount int
	var histRaw []byte
	if err := pg.Pool.QueryRow(ctx, `SELECT attempt_count, history_result_ids FROM mistakes WHERE id=$1`, priorMID).Scan(&attemptCount, &histRaw); err != nil {
		t.Fatalf("query aggregated mistake: %v", err)
	}
	var hist []string
	_ = json.Unmarshal(histRaw, &hist)
	if attemptCount != 2 || len(hist) != 2 {
		t.Fatalf("expected cross-paper aggregation attemptCount=2 history=2, got attemptCount=%d hist=%v", attemptCount, hist)
	}
}
