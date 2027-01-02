package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestBatchesCRUDIdempotencyIsolationLinkStatsAndDeleteGuards(t *testing.T) {
	env := newTestEnv(t)
	teacherA, cookieA := env.createUserSession("teacher_a", "teacher")
	_, cookieB := env.createUserSession("teacher_b", "teacher")
	_, adminCookie := env.createUserSession("admin_u", "admin")

	// 1. POST /api/batches multipart with requestId idempotency + 409 fingerprint mismatch
	reqID := uuid.NewString()
	rr := env.doMultipart("/api/batches", cookieA, map[string]any{
		"title":     "期中数学批改",
		"requestId": reqID,
	}, "referenceFiles", "ref.pdf", "application/pdf", samplePDFBytes)
	if rr.Code != http.StatusCreated {
		t.Fatalf("create batch multipart: %d %s", rr.Code, rr.Body.String())
	}
	var created map[string]any
	_ = json.Unmarshal(rr.Body.Bytes(), &created)
	batchID := created["id"].(string)

	// Replay with identical requestId + file -> 200 same ID
	rrReplay := env.doMultipart("/api/batches", cookieA, map[string]any{
		"title":     "期中数学批改",
		"requestId": reqID,
	}, "referenceFiles", "ref.pdf", "application/pdf", samplePDFBytes)
	if rrReplay.Code != http.StatusOK {
		t.Fatalf("replay batch: expected 200 got %d %s", rrReplay.Code, rrReplay.Body.String())
	}
	var replayed map[string]any
	_ = json.Unmarshal(rrReplay.Body.Bytes(), &replayed)
	if replayed["id"] != batchID {
		t.Fatalf("expected same batch id %s, got %v", batchID, replayed["id"])
	}

	// Same requestId with different title -> 409
	rrConflict := env.doMultipart("/api/batches", cookieA, map[string]any{
		"title":     "篡改标题",
		"requestId": reqID,
	}, "referenceFiles", "ref.pdf", "application/pdf", samplePDFBytes)
	if rrConflict.Code != http.StatusConflict {
		t.Fatalf("expected 409 fingerprint mismatch, got %d", rrConflict.Code)
	}

	// 2. Cross-teacher isolation (403) + Admin allowed (200)
	if rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID, cookieB, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("cross-teacher GET batch expected 403, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID, adminCookie, nil); rr.Code != http.StatusOK {
		t.Fatalf("admin GET batch expected 200, got %d", rr.Code)
	}

	// 3. PATCH /api/batches/:id & /publish (empty batch rejected with 409)
	rrPatch := env.doJSON(http.MethodPatch, "/api/batches/"+batchID, cookieA, map[string]any{
		"title": "期中数学批改(更新)", "highRes": true, "recheckMode": "smart",
	})
	if rrPatch.Code != http.StatusOK {
		t.Fatalf("patch batch: %d %s", rrPatch.Code, rrPatch.Body.String())
	}
	if rrEmptyPub := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/publish", cookieA, map[string]any{
		"published": true, "showAnswers": true,
	}); rrEmptyPub.Code != http.StatusConflict {
		t.Fatalf("expected 409 publishing empty batch, got %d %s", rrEmptyPub.Code, rrEmptyPub.Body.String())
	}
	subID := env.seedSubmission(batchID, "张三", "done", 1, nil)
	resID := env.seedResult(subID, "1", 0, ptrF(6), 10, "partial", "ok")
	rrPub := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/publish", cookieA, map[string]any{
		"published": true, "showAnswers": true,
	})
	if rrPub.Code != http.StatusOK {
		t.Fatalf("publish batch: %d %s", rrPub.Code, rrPub.Body.String())
	}

	// 4. GET /api/batches & /api/batches/summary
	if rr := env.doJSON(http.MethodGet, "/api/batches/summary", cookieA, nil); rr.Code != http.StatusOK {
		t.Fatalf("batch summary: %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodGet, "/api/batches", cookieA, nil); rr.Code != http.StatusOK {
		t.Fatalf("list batches: %d", rr.Code)
	}
	// Teacher B sees 0 batches
	rrBList := env.doJSON(http.MethodGet, "/api/batches", cookieB, nil)
	var bList []any
	_ = json.Unmarshal(rrBList.Body.Bytes(), &bList)
	if len(bList) != 0 {
		t.Fatalf("expected 0 batches for teacher B, got %d", len(bList))
	}

	// 5. Link paper & stats
	paperID := uuid.NewString()
	qid := uuid.NewString()
	_, err := env.pool.Exec(context.Background(),
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		 VALUES ($1, $2, '标准试卷A', '数学', '[{"key":"k","mime":"application/pdf","name":"a.pdf","bytes":10}]'::jsonb, '[]'::jsonb, 1, 'done', '', 'library', now(), now())`,
		paperID, teacherA,
	)
	if err != nil {
		t.Fatalf("insert paper: %v", err)
	}
	_, _ = env.pool.Exec(context.Background(),
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, created_at, updated_at)
		 VALUES ($1, $2, 'verified', '数学', 'written', 10, '求 x+1=2', 'x=1', '移项即得', now(), now())`,
		qid, teacherA,
	)
	_, _ = env.pool.Exec(context.Background(),
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ($1, $2, $1, $3, 0, '1', 10, now(), now())`,
		qid, paperID, teacherA,
	)
	rrLinkBlocked := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/link-paper", cookieA, map[string]any{"paperId": paperID})
	if rrLinkBlocked.Code != http.StatusConflict {
		t.Fatalf("expected 409 link-paper on published batch, got %d %s", rrLinkBlocked.Code, rrLinkBlocked.Body.String())
	}
	if rrUnpub := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/publish", cookieA, map[string]any{"published": false}); rrUnpub.Code != http.StatusOK {
		t.Fatalf("unpublish batch before link-paper: %d %s", rrUnpub.Code, rrUnpub.Body.String())
	}
	rrLink := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/link-paper", cookieA, map[string]any{"paperId": paperID})
	if rrLink.Code != http.StatusOK {
		t.Fatalf("link-paper: %d %s", rrLink.Code, rrLink.Body.String())
	}
	var linkResp struct {
		Matched int `json:"matched"`
	}
	_ = json.Unmarshal(rrLink.Body.Bytes(), &linkResp)
	if linkResp.Matched != 1 {
		t.Fatalf("expected matched=1, got %d", linkResp.Matched)
	}

	rrStats := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/stats", cookieA, nil)
	if rrStats.Code != http.StatusOK {
		t.Fatalf("batch stats: %d %s", rrStats.Code, rrStats.Body.String())
	}
	var stats []map[string]any
	_ = json.Unmarshal(rrStats.Body.Bytes(), &stats)
	if len(stats) != 1 || stats[0]["questionNo"] != "1" || stats[0]["stemLatex"] != "求 x+1=2" {
		t.Fatalf("unexpected stats: %s", rrStats.Body.String())
	}

	// 6. DELETE /api/batches/:id 409 strong lock guards
	// Guard A: regrading result -> 409
	_, _ = env.pool.Exec(context.Background(), `UPDATE question_results SET status = 'regrading' WHERE id = $1`, resID)
	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+batchID, cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 when regrading result exists, got %d", rr.Code)
	}
	_, _ = env.pool.Exec(context.Background(), `UPDATE question_results SET status = 'ok' WHERE id = $1`, resID)

	// Guard B: grading submission -> 409
	_, _ = env.pool.Exec(context.Background(), `UPDATE submissions SET status = 'grading' WHERE id = $1`, subID)
	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+batchID, cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 when grading submission exists, got %d", rr.Code)
	}
	_, _ = env.pool.Exec(context.Background(), `UPDATE submissions SET status = 'done' WHERE id = $1`, subID)

	// Guard C: active solve_anchor lease -> 409
	activeDraft, _ := json.Marshal(map[string]any{
		"status": "solving", "solvingStartedAt": time.Now().UTC().Format(time.RFC3339Nano),
		"updatedAt": time.Now().UTC().Format(time.RFC3339Nano), "questions": []any{},
	})
	_, _ = env.pool.Exec(context.Background(), `UPDATE batches SET draft_standard = $1 WHERE id = $2`, activeDraft, batchID)
	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+batchID, cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 when solve lease active, got %d", rr.Code)
	}
	_, _ = env.pool.Exec(context.Background(), `UPDATE batches SET draft_standard = NULL WHERE id = $1`, batchID)

	// Guard D: open assignment -> 409
	clsID := uuid.NewString()
	asgnID := uuid.NewString()
	_, _ = env.pool.Exec(context.Background(), `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'高一1班','123456',now())`, clsID, teacherA)
	_, _ = env.pool.Exec(context.Background(), `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'作业1','open',now(),now())`, asgnID, teacherA, clsID, batchID)
	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+batchID, cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 when open assignment exists, got %d", rr.Code)
	}
	_, _ = env.pool.Exec(context.Background(), `UPDATE assignments SET status = 'closed' WHERE id = $1`, asgnID)

	// Now DELETE succeeds -> 204
	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+batchID, cookieA, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("expected 204 delete batch, got %d %s", rr.Code, rr.Body.String())
	}
}
