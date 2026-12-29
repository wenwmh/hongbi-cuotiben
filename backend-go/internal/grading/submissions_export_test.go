package grading_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
)

func TestSubmissionsLifecyclePagesAndBatchPDFZIPCSVJSONExports(t *testing.T) {
	env := newTestEnv(t)
	teacherA, cookieA := env.createUserSession("teacher_sub", "teacher")
	batchID := env.seedBatch(teacherA, "期中考试", nil)

	// 1. POST /api/batches/:id/submissions (multipart + requestId idempotency + River job)
	reqID := uuid.NewString()
	rr := env.doMultipart("/api/batches/"+batchID+"/submissions", cookieA, map[string]any{
		"label":     "=CMD('calc')", // CSV formula injection test label
		"requestId": reqID,
	}, "files", "stu1.pdf", "application/pdf", samplePDFBytes)
	if rr.Code != http.StatusCreated {
		t.Fatalf("create submission: %d %s", rr.Code, rr.Body.String())
	}
	var sub1 map[string]any
	_ = json.Unmarshal(rr.Body.Bytes(), &sub1)
	subID := sub1["id"].(string)
	if cnt := env.countRiverJobs("grade_submission", "default"); cnt != 1 {
		t.Fatalf("expected 1 grade_submission job, got %d", cnt)
	}
	// Replay same requestId -> 200
	rrRep := env.doMultipart("/api/batches/"+batchID+"/submissions", cookieA, map[string]any{
		"label":     "=CMD('calc')",
		"requestId": reqID,
	}, "files", "stu1.pdf", "application/pdf", samplePDFBytes)
	if rrRep.Code != http.StatusOK {
		t.Fatalf("replay submission expected 200, got %d", rrRep.Code)
	}
	// Fingerprint mismatch -> 409
	rrBad := env.doMultipart("/api/batches/"+batchID+"/submissions", cookieA, map[string]any{
		"label":     "改名",
		"requestId": reqID,
	}, "files", "stu1.pdf", "application/pdf", samplePDFBytes)
	if rrBad.Code != http.StatusConflict {
		t.Fatalf("expected 409 submission fingerprint mismatch, got %d", rrBad.Code)
	}

	// 2. DELETE queued submission -> 409
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subID, cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 deleting queued submission, got %d", rr.Code)
	}

	// 3. POST /api/batches/:id/run retries failed submissions
	failedSub := env.seedSubmission(batchID, "失败答卷", "failed", 0, nil)
	rrBatchRun := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/run", cookieA, nil)
	if rrBatchRun.Code != http.StatusOK {
		t.Fatalf("batch run: %d %s", rrBatchRun.Code, rrBatchRun.Body.String())
	}
	var runResp struct {
		Queued int `json:"queued"`
	}
	_ = json.Unmarshal(rrBatchRun.Body.Bytes(), &runResp)
	if runResp.Queued != 1 {
		t.Fatalf("expected queued=1, got %d", runResp.Queued)
	}

	// Mark sub1 done with rendered pages + result containing CJK symbols (ℝ, ⟹)
	_, _ = env.pool.Exec(context.Background(),
		`UPDATE submissions SET status='done', page_count=1, total_score=7, max_score=10, rendered_page_set_id=$1 WHERE id=$1`, subID)
	_ = env.store.Put(context.Background(), assets.PageKey("submission", subID, 1, "full"), sampleJPEGBytes)
	_ = env.store.Put(context.Background(), assets.PageKey("submission", subID, 1, "preview"), sampleJPEGBytes)
	resID := env.seedResult(subID, "1", 0, ptrF(7), 10, "partial", "ok")
	_, _ = env.pool.Exec(context.Background(),
		`UPDATE question_results SET error_tag='calculation', comment='因为 x∈ℝ ⟹ 算错了。第二句不展示' WHERE id=$1`, resID)

	// 4. GET /api/submissions/:id
	rrGet := env.doJSON(http.MethodGet, "/api/submissions/"+subID, cookieA, nil)
	if rrGet.Code != http.StatusOK {
		t.Fatalf("get submission: %d %s", rrGet.Code, rrGet.Body.String())
	}

	// 5. GET + HEAD /api/submissions/:id/pages/1 (ETag, nosniff, 304)
	rrPage := env.doJSON(http.MethodGet, "/api/submissions/"+subID+"/pages/1?resolution=full", cookieA, nil)
	if rrPage.Code != http.StatusOK || rrPage.Header().Get("X-Content-Type-Options") != "nosniff" || rrPage.Header().Get("ETag") == "" {
		t.Fatalf("get page failed: code=%d headers=%v", rrPage.Code, rrPage.Header())
	}
	rrHead := env.doJSON(http.MethodHead, "/api/submissions/"+subID+"/pages/1?resolution=preview", cookieA, nil)
	if rrHead.Code != http.StatusOK || rrHead.Body.Len() != 0 {
		t.Fatalf("head page failed: code=%d bodyLen=%d", rrHead.Code, rrHead.Body.Len())
	}

	// 6. GET /api/submissions/:id/export.pdf (detailed mode -> CJK replacement + cache hit)
	rrPDF1 := env.doJSON(http.MethodGet, "/api/submissions/"+subID+"/export.pdf?mode=detailed", cookieA, nil)
	if rrPDF1.Code != http.StatusOK || !bytes.HasPrefix(rrPDF1.Body.Bytes(), []byte("%PDF-1.4")) {
		t.Fatalf("export.pdf failed: %d %s", rrPDF1.Code, rrPDF1.Body.String())
	}
	env.pyState.mu.Lock()
	calls1 := env.pyState.annotateCalls
	ann1 := env.pyState.lastAnnotations
	env.pyState.mu.Unlock()
	var parsedAnns []struct {
		Text string `json:"text"`
	}
	_ = json.Unmarshal([]byte(ann1), &parsedAnns)
	if calls1 != 1 || len(parsedAnns) != 1 || !strings.Contains(parsedAnns[0].Text, "x∈R => 算错了") || strings.Contains(parsedAnns[0].Text, "ℝ") || strings.Contains(parsedAnns[0].Text, "第二句") {
		t.Fatalf("expected CJK replacement & first-sentence truncation in annotations, got calls=%d ann=%s", calls1, ann1)
	}
	// Second export hits cache -> annotateCalls stays 1
	rrPDF2 := env.doJSON(http.MethodGet, "/api/submissions/"+subID+"/export.pdf?mode=detailed", cookieA, nil)
	if rrPDF2.Code != http.StatusOK {
		t.Fatalf("cached export.pdf failed: %d", rrPDF2.Code)
	}
	env.pyState.mu.Lock()
	calls2 := env.pyState.annotateCalls
	env.pyState.mu.Unlock()
	if calls2 != 1 {
		t.Fatalf("expected export cache hit (annotateCalls=1), got %d", calls2)
	}

	// 7. GET /api/batches/:id/export/{csv,json,zip,pdf}
	rrCSV := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/export/csv", cookieA, nil)
	if rrCSV.Code != http.StatusOK || !strings.Contains(rrCSV.Body.String(), `"'=CMD('calc')"`) {
		t.Fatalf("csv export missing formula injection guard: %d %s", rrCSV.Code, rrCSV.Body.String())
	}
	rrJSON := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/export/json", cookieA, nil)
	if rrJSON.Code != http.StatusOK {
		t.Fatalf("json export: %d %s", rrJSON.Code, rrJSON.Body.String())
	}
	rrZIP := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/export/zip?mode=detailed", cookieA, nil)
	if rrZIP.Code != http.StatusOK {
		t.Fatalf("zip export: %d %s", rrZIP.Code, rrZIP.Body.String())
	}
	zr, err := zip.NewReader(bytes.NewReader(rrZIP.Body.Bytes()), int64(rrZIP.Body.Len()))
	if err != nil || len(zr.File) < 2 {
		t.Fatalf("expected valid zip with grades.csv + pdf, err=%v files=%d", err, len(zr.File))
	}
	rrBatchPDF := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/export/pdf?mode=compact", cookieA, nil)
	if rrBatchPDF.Code != http.StatusOK || !bytes.HasPrefix(rrBatchPDF.Body.Bytes(), []byte("%PDF-1.4")) {
		t.Fatalf("batch pdf export failed: %d", rrBatchPDF.Code)
	}

	// 8. POST /api/submissions/:id/run on done submission -> 200 queued
	rrSubRun := env.doJSON(http.MethodPost, "/api/submissions/"+subID+"/run", cookieA, nil)
	if rrSubRun.Code != http.StatusOK {
		t.Fatalf("submission run: %d %s", rrSubRun.Code, rrSubRun.Body.String())
	}

	// Mark failedSub done and delete it -> 204
	_, _ = env.pool.Exec(context.Background(), `UPDATE submissions SET status='done' WHERE id=$1`, failedSub)
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+failedSub, cookieA, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("delete submission: expected 204 got %d %s", rr.Code, rr.Body.String())
	}
}

func TestIssue178GradeSheetDisplayNamePG16(t *testing.T) {
	env := newTestEnv(t)
	teacher, cookie := env.createUserSession("teacher_178", "teacher")
	sid, _ := env.createUserSession("001783", "student")
	if _, err := env.pool.Exec(context.Background(), `UPDATE users SET display_name='李禾' WHERE id=$1`, sid); err != nil {
		t.Fatal(err)
	}
	batch := env.seedBatch(teacher, "班级成绩", nil)
	env.seedSubmission(batch, "file_label", "done", 1, &sid)
	res := env.doJSON(http.MethodGet, "/api/batches/"+batch+"/export/csv", cookie, nil)
	if res.Code != 200 || !strings.Contains(res.Body.String(), "李禾") || strings.Contains(res.Body.String(), "file_label") {
		t.Fatal("CSV did not use the roster name")
	}
}
