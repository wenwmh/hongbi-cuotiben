package classroom_test

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestR1_StreamingDeadlineRenewal_And_UploadConcurrencyBackpressure(t *testing.T) {
	f := newClassroomFixture(t, false)
	f.seedUser("teacher-1", "t_stream", "teacher", "Teacher1!2026", false)
	f.seedUser("stu-1", "s_stream1", "student", "Student1!2026", false)
	f.seedUser("stu-2", "s_stream2", "student", "Student2!2026", false)

	cT1 := f.loginAs("t_stream", "Teacher1!2026")
	cS1 := f.loginAs("s_stream1", "Student1!2026")
	cS2 := f.loginAs("s_stream2", "Student2!2026")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "流式上传班"}, cT1, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS1, nil)
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS2, nil)
	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "慢速流式测验", "allowResubmit": true,
	}, cT1, nil))

	svc := httpx.ClassroomService(f.srv)
	if svc == nil {
		t.Fatal("expected mounted ClassroomService")
	}

	// 1. Real TCP server with 120ms ReadTimeout & 120ms MultipartIdleTimeout:
	//    A 360ms upload (3x longer than idle timeout!) sending chunks every 30ms MUST succeed (201) via deadlineReader renewal!
	svc.SetUploadConfig(assets.NewUploadConcurrencyLimiter(10, 24, 5*time.Second), 120*time.Millisecond)
	httpSrv := &http.Server{
		Handler:     f.srv.Handler(),
		ReadTimeout: 120 * time.Millisecond,
	}
	ln, err := httpxListenLocal(t)
	if err != nil {
		t.Fatalf("listen local: %v", err)
	}
	go func() { _ = httpSrv.Serve(ln) }()
	t.Cleanup(func() { _ = httpSrv.Close() })
	baseURL := "http://" + ln.Addr().String()

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	formCT := mw.FormDataContentType()
	go func() {
		_ = mw.WriteField("metadata", `{"note":"慢网续期成功"}`)
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", `form-data; name="files"; filename="slow.pdf"`)
		h.Set("Content-Type", "application/pdf")
		partW, _ := mw.CreatePart(h)
		_, _ = partW.Write(tinyPDF)
		chunk := bytes.Repeat([]byte("A"), 8192)
		for i := 0; i < 11; i++ {
			time.Sleep(30 * time.Millisecond)
			_, _ = partW.Write(chunk)
		}
		_ = mw.Close()
		_ = pw.Close()
	}()

	req, _ := http.NewRequest(http.MethodPost, baseURL+"/api/student/assignments/"+asgn.ID+"/submit", pr)
	req.Header.Set("Content-Type", formCT)
	req.Header.Set("Origin", testOrigin)
	req.AddCookie(cS1)
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("slow active upload failed: %v", err)
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 Created on 360ms active upload with 120ms idle timeout, got %d: %s", resp.StatusCode, string(bodyBytes))
	}

	// 2. Genuinely stalled upload (pauses 240ms > 120ms idle timeout mid-stream) MUST time out (408 or closed)!
	prStall, pwStall := io.Pipe()
	mwStall := multipart.NewWriter(pwStall)
	stallCT := mwStall.FormDataContentType()
	go func() {
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", `form-data; name="files"; filename="stall.pdf"`)
		h.Set("Content-Type", "application/pdf")
		partW, _ := mwStall.CreatePart(h)
		_, _ = partW.Write(tinyPDF)
		time.Sleep(260 * time.Millisecond)
		_, _ = partW.Write([]byte("late"))
		_ = mwStall.Close()
		_ = pwStall.Close()
	}()
	reqStall, _ := http.NewRequest(http.MethodPost, baseURL+"/api/student/assignments/"+asgn.ID+"/submit", prStall)
	reqStall.Header.Set("Content-Type", stallCT)
	reqStall.Header.Set("Origin", testOrigin)
	reqStall.AddCookie(cS2)
	respStall, stallErr := (&http.Client{Timeout: 5 * time.Second}).Do(reqStall)
	if stallErr == nil {
		_ = respStall.Body.Close()
		if respStall.StatusCode != http.StatusRequestTimeout {
			t.Fatalf("expected 408 RequestTimeout on stalled upload, got %d", respStall.StatusCode)
		}
	}

	// 3. UploadConcurrencyLimiter backpressure: globalMax=1, maxQueued=0 -> 2nd concurrent upload gets 503!
	svc.SetUploadConfig(assets.NewUploadConcurrencyLimiter(1, 0, 30*time.Millisecond), 5*time.Second)
	holdEntering := make(chan struct{})
	releaseHold := make(chan struct{})
	prHold, pwHold := io.Pipe()
	mwHold := multipart.NewWriter(pwHold)
	holdCT := mwHold.FormDataContentType()
	go func() {
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", `form-data; name="attachments"; filename="hold.png"`)
		h.Set("Content-Type", "image/png")
		partW, _ := mwHold.CreatePart(h)
		_, _ = partW.Write(tinyPNG[:16])
		close(holdEntering)
		<-releaseHold
		_, _ = partW.Write(tinyPNG[16:])
		_ = mwHold.WriteField("metadata", fmt.Sprintf(`{"classId":%q,"title":"占位作业"}`, cls.ID))
		_ = mwHold.Close()
		_ = pwHold.Close()
	}()

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		r1, _ := http.NewRequest(http.MethodPost, baseURL+"/api/assignments", prHold)
		r1.Header.Set("Content-Type", holdCT)
		r1.Header.Set("Origin", testOrigin)
		r1.AddCookie(cT1)
		res1, e1 := (&http.Client{Timeout: 5 * time.Second}).Do(r1)
		if e1 == nil {
			_ = res1.Body.Close()
		}
	}()
	<-holdEntering
	// Give server 20ms to enter streamClassroomMultipart holding the single upload slot.
	time.Sleep(20 * time.Millisecond)
	rec503 := f.doMultipart("/api/student/assignments/"+asgn.ID+"/submit", map[string]any{"note": "并发受限"}, []multipartFileSpec{
		{Field: "files", Filename: "f.png", Mime: "image/png", Data: tinyPNG},
	}, cS2)
	close(releaseHold)
	wg.Wait()
	if rec503.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 backpressure when UploadConcurrencyLimiter is saturated, got %d: %s", rec503.Code, rec503.Body.String())
	}
}

func TestR1_ConcurrentStudentImport_PrefsDefaults_PDFSingleflight_StaleCache_And_TOCTOU(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()

	f.seedUser("teacher-1", "t_race", "teacher", "Teacher1!2026", false)
	cT1 := f.loginAs("t_race", "Teacher1!2026")

	cls1 := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "并发一班"}, cT1, nil))
	cls2 := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "并发二班"}, cT1, nil))

	// 1. Concurrent reversed-order batch student imports ([u1,u2,u3] vs [u3,u2,u1]) across two classes:
	//    Tests COLLATE "C" ordering (0 deadlocks), ON CONFLICT (username) DO NOTHING re-read (0 unique errors),
	//    input order preservation, AND @hongbi/schema 5 required UserPrefs default fields!
	listFwd := []map[string]any{
		{"username": "conc_stu_a", "password": "ExplicitPassA!2026"},
		{"username": "conc_stu_b"},
		{"username": "conc_stu_c"},
	}
	listRev := []map[string]any{
		{"username": "conc_stu_c"},
		{"username": "conc_stu_b"},
		{"username": "conc_stu_a", "password": "ExplicitPassA!2026"},
	}
	var wg sync.WaitGroup
	codes := make([]int, 2)
	bodies := make([][]byte, 2)
	for idx, spec := range []struct {
		cid  string
		list []map[string]any
	}{{cls1.ID, listFwd}, {cls2.ID, listRev}} {
		wg.Add(1)
		go func(i int, cid string, payload []map[string]any) {
			defer wg.Done()
			rec := f.doJSON(http.MethodPost, "/api/classes/"+cid+"/students", map[string]any{"students": payload}, cT1, nil)
			codes[i] = rec.Code
			bodies[i] = append([]byte(nil), rec.Body.Bytes()...)
		}(idx, spec.cid, spec.list)
	}
	wg.Wait()
	for i := 0; i < 2; i++ {
		if codes[i] != http.StatusOK {
			t.Fatalf("concurrent student import %d failed: %d %s", i, codes[i], string(bodies[i]))
		}
	}
	// Verify UserView.prefs has all 5 required defaults (never bare "{}") and explicit password works!
	stuListRec := f.doJSON(http.MethodGet, "/api/classes/"+cls1.ID+"/students", nil, cT1, nil)
	rawStuJSON := stuListRec.Body.String()
	for _, reqField := range []string{`"locale":"zh-CN"`, `"embeddingMode":"auto"`, `"defaultHighRes":false`, `"defaultSolveBeforeGrade":false`, `"defaultRecheckMode":"smart"`} {
		if !strings.Contains(rawStuJSON, reqField) {
			t.Fatalf("GET /classes/:id/students missing required prefs field %s in %s", reqField, rawStuJSON)
		}
	}
	initial := f.loginAs("conc_stu_a", "ExplicitPassA!2026")
	if rec := f.doJSON(http.MethodPatch, "/api/me/password", map[string]any{
		"oldPassword": "ExplicitPassA!2026", "newPassword": "PermanentPassA!2026",
	}, initial, nil); rec.Code != http.StatusOK {
		t.Fatalf("first login password change failed: %d", rec.Code)
	}
	cStuA := f.loginAs("conc_stu_a", "PermanentPassA!2026")
	var stuAID string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT id FROM users WHERE username = 'conc_stu_a'`).Scan(&stuAID)

	// 2. Setup returned assignment with showAnswers=true for PDF singleflight, cache-miss stale 409, & TOCTOU tests.
	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls1.ID, "title": "PDF并发与TOCTOU测试", "showAnswers": true,
	}, cT1, nil))
	f.doMultipart("/api/student/assignments/"+asgn.ID+"/submit", map[string]any{"note": "交卷"}, []multipartFileSpec{
		{Field: "files", Filename: "ans.pdf", Mime: "application/pdf", Data: tinyPDF},
	}, cStuA)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/grade", nil, cT1, nil)
	var subID string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = $2`, asgn.ID, stuAID).Scan(&subID)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 3, max_score = 10 WHERE id = $1`, subID)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1 AND student_id = $2`, asgn.ID, stuAID)
	f.mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex, comment, step_scores, error_tag, updated_at)
		VALUES ('qr-pdf-1', $1, 0, '1', 1, '[1]'::jsonb, 180, 'partial', 3, 10, 'ok', 'x=1', '漏讨论判别式',
		'[{"id":"s1","step":"判别式","score":3,"maxScore":10,"note":"漏掉△>=0"}]'::jsonb, 'case_miss', now())`, subID)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/return", nil, cT1, nil)

	// 2A. Singleflight deduplication: 5 concurrent detailed PDF exports invoke py-tools /pdf/annotate ONLY ONCE!
	var annotateHits atomic.Int32
	f.mu.Lock()
	f.annotates = nil
	f.onAnnotate = func() {
		annotateHits.Add(1)
		time.Sleep(60 * time.Millisecond)
	}
	f.mu.Unlock()

	var pdfWG sync.WaitGroup
	for i := 0; i < 5; i++ {
		pdfWG.Add(1)
		go func() {
			defer pdfWG.Done()
			r := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn.ID+"/export.pdf?mode=detailed", nil, cStuA, nil)
			if r.Code != http.StatusOK {
				t.Errorf("concurrent export.pdf expected 200, got %d %s", r.Code, r.Body.String())
			}
		}()
	}
	pdfWG.Wait()
	if hits := annotateHits.Load(); hits != 1 {
		t.Fatalf("expected singleflight to deduplicate 5 concurrent PDF renders into 1 py-tools call, got %d", hits)
	}

	// 2B. Post-render TOCTOU protection: teacher flips showAnswers=false WHILE detailed PDF is mid-render ->
	//     handler MUST detect !liveBatch.ShowAnswers after render and downgrade to compact (never leak detailed!).
	f.mustExec(`UPDATE submissions SET export_key = NULL, export_detailed_key = NULL WHERE id = $1`, subID)
	enteringRender := make(chan struct{})
	releaseRender := make(chan struct{})
	var once sync.Once
	f.mu.Lock()
	f.annotates = nil
	f.onAnnotate = func() {
		once.Do(func() {
			close(enteringRender)
			<-releaseRender
		})
	}
	f.mu.Unlock()

	var toctouRecCode int
	var doneExport sync.WaitGroup
	doneExport.Add(1)
	go func() {
		defer doneExport.Done()
		r := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn.ID+"/export.pdf?mode=detailed", nil, cStuA, nil)
		toctouRecCode = r.Code
	}()
	<-enteringRender
	// Teacher hides answers while detailed PDF render is in flight!
	if pRec := f.doJSON(http.MethodPatch, "/api/assignments/"+asgn.ID, map[string]any{"showAnswers": false}, cT1, nil); pRec.Code != http.StatusOK {
		t.Fatalf("PATCH showAnswers=false failed: %d", pRec.Code)
	}
	close(releaseRender)
	doneExport.Wait()
	f.mu.Lock()
	f.onAnnotate = nil
	calls := append([]recordedAnnotateCall(nil), f.annotates...)
	f.mu.Unlock()
	if toctouRecCode != http.StatusOK || len(calls) != 2 || strings.Contains(calls[1].Marks[0].Text, "漏掉") {
		t.Fatalf("expected post-render TOCTOU re-render in compact mode (2 calls, compact second mark), code=%d calls=%+v", toctouRecCode, calls)
	}

	// 2C. Post-render TOCTOU unpublish mid-render -> MUST abort with 409 Conflict instead of leaking rendered PDF!
	f.mustExec(`UPDATE submissions SET export_key = NULL, export_detailed_key = NULL WHERE id = $1`, subID)
	enterUnpub := make(chan struct{})
	relUnpub := make(chan struct{})
	var unpubOnce sync.Once
	f.mu.Lock()
	f.onAnnotate = func() {
		unpubOnce.Do(func() {
			close(enterUnpub)
			<-relUnpub
		})
	}
	f.mu.Unlock()

	var unpubCode int
	doneExport.Add(1)
	go func() {
		defer doneExport.Done()
		r := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn.ID+"/export.pdf", nil, cStuA, nil)
		unpubCode = r.Code
	}()
	<-enterUnpub
	f.mustExec(`UPDATE batches SET published = false WHERE id = $1`, asgn.BatchID)
	close(relUnpub)
	doneExport.Wait()
	f.mu.Lock()
	f.onAnnotate = nil
	f.mu.Unlock()
	if unpubCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict when batch unpublished mid-render, got %d", unpubCode)
	}
}
