package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
)

func TestDraftStandardSolveAnchorCalibrateAndPromotePaper(t *testing.T) {
	env := newTestEnv(t)
	teacherA, cookieA := env.createUserSession("teacher_draft", "teacher")

	batchID := env.seedBatch(teacherA, "自由批改批次", nil)
	sub1 := env.seedSubmission(batchID, "李四", "done", 1, nil)
	sub2 := env.seedSubmission(batchID, "王五", "done", 1, nil)
	res1 := env.seedResult(sub1, "1", 0, ptrF(8), 10, "partial", "ok")
	res2 := env.seedResult(sub2, "1", 0, ptrF(5), 10, "partial", "ok")
	_, _ = env.pool.Exec(context.Background(), `UPDATE question_results SET teacher_overridden = true WHERE id = $1`, res1)

	// 1. POST /api/batches/:id/solve-anchor -> 202 + River job on queue="anchor"
	rrSolve := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/solve-anchor", cookieA, map[string]any{"submissionId": sub1})
	if rrSolve.Code != http.StatusAccepted {
		t.Fatalf("solve-anchor: expected 202 got %d %s", rrSolve.Code, rrSolve.Body.String())
	}
	if cnt := env.countRiverJobs("solve_anchor", "anchor"); cnt != 1 {
		t.Fatalf("expected 1 solve_anchor job on anchor queue, got %d", cnt)
	}

	// While active lease, solve-anchor/patch/delete draft-standard all return 409
	if rr := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/solve-anchor", cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 duplicate solve-anchor, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+batchID+"/draft-standard", cookieA, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 delete draft while solving, got %d", rr.Code)
	}

	// Simulate lease expired/completed by clearing draft_standard then PATCH draft-standard
	_, _ = env.pool.Exec(context.Background(), `UPDATE batches SET draft_standard = NULL WHERE id = $1`, batchID)
	rrPatchDS := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/draft-standard", cookieA, map[string]any{
		"questions": []map[string]any{
			{
				"no": "1", "kind": "written", "maxScore": 10,
				"stemLatex": "解方程 2x=4", "answerLatex": "x=2", "analysisLatex": "两边除以2",
				"rubric": []map[string]any{{"id": "r-1", "step": "写出答案", "points": 10, "rule": ""}},
			},
		},
	})
	if rrPatchDS.Code != http.StatusOK {
		t.Fatalf("patch draft-standard: %d %s", rrPatchDS.Code, rrPatchDS.Body.String())
	}
	// Wrong expectedUpdatedAt -> 409
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/draft-standard", cookieA, map[string]any{
		"expectedUpdatedAt": "2020-01-01T00:00:00.000Z",
		"questions":         []map[string]any{{"no": "1", "kind": "written", "maxScore": 10, "rubric": []any{}}},
	}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 draft optimistic lock, got %d", rr.Code)
	}

	// 2. POST /api/batches/:id/calibrate-question -> 202 + River regrade_question job for res2
	rrCal := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/calibrate-question", cookieA, map[string]any{
		"questionNo": "1", "exampleResultIds": []string{res1}, "instructions": "按严格步骤扣分",
	})
	if rrCal.Code != http.StatusAccepted {
		t.Fatalf("calibrate-question: expected 202 got %d %s", rrCal.Code, rrCal.Body.String())
	}
	var calResp struct {
		Queued          int      `json:"queued"`
		TargetResultIDs []string `json:"targetResultIds"`
	}
	_ = json.Unmarshal(rrCal.Body.Bytes(), &calResp)
	if calResp.Queued != 1 || len(calResp.TargetResultIDs) != 1 || calResp.TargetResultIDs[0] != res2 {
		t.Fatalf("unexpected calibrate resp: %+v", calResp)
	}
	if cnt := env.countRiverJobs("regrade_question", "default"); cnt != 1 {
		t.Fatalf("expected 1 regrade_question job, got %d", cnt)
	}

	// 3. Fast promote-paper from draft -> 201 + populates papers/questions/paper_items/paper_questions + rebinds batch
	rrProm := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/promote-paper", cookieA, map[string]any{
		"fromDraft": true, "title": "固化正式卷", "subject": "数学",
	})
	if rrProm.Code != http.StatusCreated {
		t.Fatalf("promote-paper fast: expected 201 got %d %s", rrProm.Code, rrProm.Body.String())
	}
	var promResp struct {
		QuestionCount int `json:"questionCount"`
		Matched       int `json:"matched"`
		Paper         struct {
			ID string `json:"id"`
		} `json:"paper"`
	}
	_ = json.Unmarshal(rrProm.Body.Bytes(), &promResp)
	if promResp.QuestionCount != 1 || promResp.Matched != 2 || promResp.Paper.ID == "" {
		t.Fatalf("unexpected promote resp: %+v", promResp)
	}

	// 4. DELETE draft-standard -> 204
	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+batchID+"/draft-standard", cookieA, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("delete draft-standard: expected 204 got %d", rr.Code)
	}

	// 5. Multipart promote-paper with extractWithAi=true on fresh batch -> 201 + River extract_paper job
	batch2 := env.seedBatch(teacherA, "空白卷提取批次", nil)
	rrPromAI := env.doMultipart("/api/batches/"+batch2+"/promote-paper", cookieA, map[string]any{
		"title": "空白原卷", "subject": "物理", "extractWithAi": true,
	}, "overrideSourceFiles", "blank.pdf", "application/pdf", samplePDFBytes)
	if rrPromAI.Code != http.StatusCreated {
		t.Fatalf("promote-paper multipart extractWithAi: expected 201 got %d %s", rrPromAI.Code, rrPromAI.Body.String())
	}
	if cnt := env.countRiverJobs("extract_paper", "default"); cnt != 1 {
		t.Fatalf("expected 1 extract_paper job, got %d", cnt)
	}
}
