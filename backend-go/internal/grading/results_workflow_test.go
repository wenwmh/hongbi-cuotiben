package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func TestResultsSliceRegionsPatchUndoRecheckRegradeSplitMergeAndDelete(t *testing.T) {
	env := newTestEnv(t)
	teacherA, cookieA := env.createUserSession("teacher_res", "teacher")
	_, cookieB := env.createUserSession("teacher_other", "teacher")
	stuID, stuCookie := env.createUserSession("stu_res", "student")

	batchID := env.seedBatch(teacherA, "单题操作批次", nil)
	subID := env.seedSubmission(batchID, "赵六", "done", 2, &stuID)
	res1 := env.seedResult(subID, "1", 0, ptrF(4), 10, "partial", "ok")

	// 1. GET + HEAD /api/results/:resultId/slice (dynamic crop + student visibility guard)
	if rr := env.doJSON(http.MethodGet, "/api/results/"+res1+"/slice", cookieB, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("cross-teacher slice expected 403, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodGet, "/api/results/"+res1+"/slice", stuCookie, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("unpublished batch student slice expected 403, got %d", rr.Code)
	}
	rrSlice := env.doJSON(http.MethodGet, "/api/results/"+res1+"/slice", cookieA, nil)
	if rrSlice.Code != http.StatusOK || rrSlice.Header().Get("Content-Type") != "image/webp" {
		t.Fatalf("teacher dynamic slice failed: %d %s", rrSlice.Code, rrSlice.Body.String())
	}
	rrSliceHead := env.doJSON(http.MethodHead, "/api/results/"+res1+"/slice", cookieA, nil)
	if rrSliceHead.Code != http.StatusOK || rrSliceHead.Body.Len() != 0 {
		t.Fatalf("head slice failed: %d", rrSliceHead.Code)
	}
	// Publish batch (no linked assignments -> student allowed), then unpublish before teacher edits.
	_, _ = env.pool.Exec(context.Background(), `UPDATE batches SET published = true, show_answers=true WHERE id = $1`, batchID)
	if rr := env.doJSON(http.MethodGet, "/api/results/"+res1+"/slice", stuCookie, nil); rr.Code != http.StatusOK {
		t.Fatalf("published student slice expected 200, got %d", rr.Code)
	}
	_, _ = env.pool.Exec(context.Background(), `UPDATE batches SET published = false WHERE id = $1`, batchID)

	// 2. POST /api/results/:resultId/recrop-slice + DELETE /answer-regions/:idx (409 optimistic lock + spatial_regions)
	if rr := env.doJSON(http.MethodPost, "/api/results/"+res1+"/recrop-slice", cookieA, map[string]any{
		"page": 1, "bbox": []float64{50, 50, 500, 400}, "expectedUpdatedAt": "2020-01-01T00:00:00.000Z",
	}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 recrop stale updatedAt, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodPost, "/api/results/"+res1+"/recrop-slice", cookieA, map[string]any{
		"page": 1, "bbox": []float64{50, 50, 500, 400}, "expectedRenderedPageSetId": "wrong-set",
	}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 recrop stale renderedPageSetId, got %d", rr.Code)
	}
	rrRecrop := env.doJSON(http.MethodPost, "/api/results/"+res1+"/recrop-slice", cookieA, map[string]any{
		"page": 1, "bbox": []float64{50, 50, 500, 400}, "expectedRenderedPageSetId": subID,
	})
	if rrRecrop.Code != http.StatusOK {
		t.Fatalf("recrop-slice: %d %s", rrRecrop.Code, rrRecrop.Body.String())
	}
	var srCnt int
	_ = env.pool.QueryRow(context.Background(), `SELECT count(*) FROM spatial_regions WHERE target_id = $1`, res1).Scan(&srCnt)
	if srCnt != 1 {
		t.Fatalf("expected 1 synced spatial_regions row, got %d", srCnt)
	}
	var recropped map[string]any
	_ = json.Unmarshal(rrRecrop.Body.Bytes(), &recropped)
	curUpd := recropped["updatedAt"].(string)

	if rr := env.doJSON(http.MethodDelete, "/api/results/"+res1+"/answer-regions/0?expectedUpdatedAt=2020-01-01T00:00:00.000Z", cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 delete region stale updatedAt, got %d", rr.Code)
	}
	rrDelReg := env.doJSON(http.MethodDelete, "/api/results/"+res1+"/answer-regions/0?expectedUpdatedAt="+curUpd, cookieA, nil)
	if rrDelReg.Code != http.StatusOK {
		t.Fatalf("delete region: %d %s", rrDelReg.Code, rrDelReg.Body.String())
	}
	_ = env.pool.QueryRow(context.Background(), `SELECT count(*) FROM spatial_regions WHERE target_id = $1`, res1).Scan(&srCnt)
	if srCnt != 0 {
		t.Fatalf("expected 0 spatial_regions rows after delete, got %d", srCnt)
	}

	// 3. PATCH /api/results/:resultId + X-Undo-Token + POST /undo
	rrPatch := env.doJSON(http.MethodPatch, "/api/results/"+res1, cookieA, map[string]any{
		"score": 10, "verdict": "correct", "comment": "改判满分",
	})
	if rrPatch.Code != http.StatusOK {
		t.Fatalf("patch result: %d %s", rrPatch.Code, rrPatch.Body.String())
	}
	undoTok := rrPatch.Header().Get("X-Undo-Token")
	if undoTok == "" {
		t.Fatal("expected non-empty X-Undo-Token header")
	}
	rrUndo := env.doJSON(http.MethodPost, "/api/results/"+res1+"/undo", cookieA, map[string]any{"token": undoTok})
	if rrUndo.Code != http.StatusOK {
		t.Fatalf("undo result: %d %s", rrUndo.Code, rrUndo.Body.String())
	}
	var undone map[string]any
	_ = json.Unmarshal(rrUndo.Body.Bytes(), &undone)
	if undone["score"].(float64) != 4 || undone["verdict"] != "partial" {
		t.Fatalf("undo did not restore original score=4 partial: %v", undone)
	}
	// Reusing consumed undo token -> 409
	if rr := env.doJSON(http.MethodPost, "/api/results/"+res1+"/undo", cookieA, map[string]any{"token": undoTok}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 replayed undo token, got %d", rr.Code)
	}

	// 4. POST /api/results/:resultId/resolve-recheck (adopt_recheck + undoToken)
	rcPayload, _ := json.Marshal(map[string]any{
		"status": "pending", "model": "critic-m", "agreed": false,
		"verdict": "wrong", "score": 0, "maxScore": 10,
		"stepScores": []any{}, "errorTag": "concept", "issues": []string{"公式错"},
		"comment": "复核判定为错", "aiMeta": nil, "checkedAt": time.Now().UTC().Format(time.RFC3339Nano),
	})
	_, _ = env.pool.Exec(context.Background(), `UPDATE question_results SET recheck = $1 WHERE id = $2`, rcPayload, res1)
	rrRC := env.doJSON(http.MethodPost, "/api/results/"+res1+"/resolve-recheck", cookieA, map[string]any{"choice": "adopt_recheck"})
	if rrRC.Code != http.StatusOK || rrRC.Header().Get("X-Undo-Token") == "" {
		t.Fatalf("resolve-recheck failed: %d %s", rrRC.Code, rrRC.Body.String())
	}
	var rcRes map[string]any
	_ = json.Unmarshal(rrRC.Body.Bytes(), &rcRes)
	if rcRes["score"].(float64) != 0 || rcRes["verdict"] != "wrong" {
		t.Fatalf("unexpected resolve-recheck result: %v", rcRes)
	}

	// 5. POST /api/submissions/:id/results (create result + normalized dup 400)
	rrCreate := env.doJSON(http.MethodPost, "/api/submissions/"+subID+"/results", cookieA, map[string]any{
		"questionNo": "2", "page": 1, "maxScore": 10, "score": 10,
	})
	if rrCreate.Code != http.StatusCreated {
		t.Fatalf("create result: %d %s", rrCreate.Code, rrCreate.Body.String())
	}
	var res2Obj map[string]any
	_ = json.Unmarshal(rrCreate.Body.Bytes(), &res2Obj)
	res2 := res2Obj["id"].(string)
	if rrDup := env.doJSON(http.MethodPost, "/api/submissions/"+subID+"/results", cookieA, map[string]any{
		"questionNo": " ２ ", "page": 1, "maxScore": 10,
	}); rrDup.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 normalized duplicate questionNo, got %d", rrDup.Code)
	}

	// 6. POST /api/results/:resultId/split -> 2 parts, then POST /merge -> 1 row
	rrSplit := env.doJSON(http.MethodPost, "/api/results/"+res2+"/split", cookieA, map[string]any{
		"parts": []map[string]any{
			{"questionNo": "2(1)", "maxScore": 5, "score": 5},
			{"questionNo": "2(2)", "maxScore": 5, "score": 3},
		},
	})
	if rrSplit.Code != http.StatusOK {
		t.Fatalf("split result: %d %s", rrSplit.Code, rrSplit.Body.String())
	}
	var splitRows []map[string]any
	_ = json.Unmarshal(rrSplit.Body.Bytes(), &splitRows)
	if len(splitRows) != 2 {
		t.Fatalf("expected 2 split rows, got %d", len(splitRows))
	}
	splitIDs := []string{splitRows[0]["id"].(string), splitRows[1]["id"].(string)}
	rrMerge := env.doJSON(http.MethodPost, "/api/submissions/"+subID+"/results/merge", cookieA, map[string]any{
		"resultIds": splitIDs, "questionNo": "2",
	})
	if rrMerge.Code != http.StatusOK {
		t.Fatalf("merge results: %d %s", rrMerge.Code, rrMerge.Body.String())
	}
	var merged map[string]any
	_ = json.Unmarshal(rrMerge.Body.Bytes(), &merged)
	if merged["score"].(float64) != 8 || merged["maxScore"].(float64) != 10 {
		t.Fatalf("expected merged score 8/10, got %v", merged)
	}

	// 7. POST /api/results/:resultId/regrade -> 202 + River job, then DELETE while regrading -> 409
	rrRegrade := env.doJSON(http.MethodPost, "/api/results/"+res1+"/regrade", cookieA, map[string]any{"instructions": "细查第二步"})
	if rrRegrade.Code != http.StatusAccepted {
		t.Fatalf("regrade: expected 202 got %d %s", rrRegrade.Code, rrRegrade.Body.String())
	}
	if cnt := env.countRiverJobs("regrade_question", "default"); cnt != 1 {
		t.Fatalf("expected 1 regrade_question job, got %d", cnt)
	}
	if rr := env.doJSON(http.MethodDelete, "/api/results/"+res1, cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 deleting regrading result, got %d", rr.Code)
	}

	// 8. DELETE non-regrading result -> 204
	mergedID := merged["id"].(string)
	if rr := env.doJSON(http.MethodDelete, "/api/results/"+mergedID, cookieA, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("delete result: expected 204 got %d %s", rr.Code, rr.Body.String())
	}
}
