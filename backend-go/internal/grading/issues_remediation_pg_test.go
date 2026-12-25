package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

func TestReview1And2_PatchSplitUndoAndBatchAnomaliesPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, cookie := env.createUserSession("t_remed_g", "teacher")

	// Formal paper with composite Q18 (5 + 5 = 10) and non-composite Q1 (5)
	paperID := uuid.NewString()
	qCompID, slotCompID := uuid.NewString(), uuid.NewString()
	qFlatID, slotFlatID := uuid.NewString(), uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		VALUES ($1,$2,'修复审查卷','数学','[{"key":"orig/r.pdf","mime":"application/pdf","name":"r.pdf","bytes":10}]'::jsonb,'[]'::jsonb,1,'done','','library',$3,$3)`,
		paperID, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}
	partsDef := `[{"id":"p1","partNo":"(1)","kind":"written","maxScore":5,"stemLatex":"问1"},{"id":"p2","partNo":"(2)","kind":"written","maxScore":5,"stemLatex":"问2"}]`
	_, _ = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at)
		VALUES ($1,$2,'verified','数学','written',10,'大题干','[]'::jsonb,'[]'::jsonb,'auto',$3::jsonb,'答案','解析','official','none','auto','[]'::jsonb,'[]'::jsonb,'fp_rc1',1,'大题干','',$4,$4)`,
		qCompID, teacherID, partsDef, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at)
		VALUES ($1,$2,'verified','数学','written',5,'小题干','[]'::jsonb,'[]'::jsonb,'auto','[]'::jsonb,'答案','解析','official','none','auto','[]'::jsonb,'[]'::jsonb,'fp_rc2',1,'小题干','',$3,$3)`,
		qFlatID, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$3,$4,0,'18',10,$5,$5),($6,$2,$7,$4,1,'1',5,$5,$5)`,
		slotCompID, paperID, qCompID, teacherID, now, slotFlatID, qFlatID)

	batchID, subID := uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, paper_id, recheck_mode, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'修复批次',$3,'smart','','[]'::jsonb,'',$4)`, batchID, teacherID, paperID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, progress_text, total_score, max_score, needs_review_count, grading_anomalies, created_at, updated_at)
		VALUES ($1,$2,'学生甲','[]'::jsonb,1,'done','批改完成',8,15,2,'[{"kind":"unknown_question_no","questionNo":"99","detail":"rejected"}]'::jsonb,$3,$3)`,
		subID, batchID, now)

	// Q18 missed (live.PartResults = "[]"!) and Q1 normal (5pt)
	resCompID, resFlatID := uuid.NewString(), uuid.NewString()
	_, err = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, answer_regions, part_results, comment, student_steps, step_scores, updated_at)
		VALUES ($1,$2,$3,$4,$5,0,'18',1,'[1]'::jsonb,'review',NULL,10,'needs_review','','[]'::jsonb,'[]'::jsonb,'AI 漏判本题','[]'::jsonb,'[]'::jsonb,$6)`,
		resCompID, subID, slotCompID, qCompID, slotCompID, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, answer_regions, part_results, comment, student_steps, step_scores, recheck, recheck_status, recheck_reason, recheck_part_results, updated_at)
		VALUES ($1,$2,$3,$4,$5,1,'1',1,'[1]'::jsonb,'partial',3,5,'needs_review','x=1','[]'::jsonb,'[]'::jsonb,'','[]'::jsonb,'[]'::jsonb,'{"status":"pending","model":"critic","agreed":false,"verdict":"correct","score":5,"maxScore":5,"stepScores":[],"errorTag":null,"issues":["误扣"],"comment":"满分","aiMeta":null,"checkedAt":"2026-12-25T00:00:00.000Z","resolvedAt":null}'::jsonb,'disagreed','score_or_verdict_mismatch',NULL,$6)`,
		resFlatID, subID, slotFlatID, qFlatID, slotFlatID, now)
	if err != nil {
		t.Fatal(err)
	}

	// 1. R2 P0-2: Formal composite with live.PartResults="[]" MUST reject PATCH {"score":6,"verdict":"partial"} without partResults!
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resCompID, cookie, map[string]any{"score": 6, "verdict": "partial"}); rr.Code != http.StatusConflict {
		t.Fatalf("P0-2: expected 409 for formal composite missing partResults, got %d %s", rr.Code, rr.Body.String())
	}

	// 2. R1 P1-3 & R2 P0-1: PATCH with review part + invalid/ghost part MUST be rejected (400/409)!
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resCompID, cookie, map[string]any{
		"status": "ok",
		"partResults": []map[string]any{
			{"partNo": "(1)", "verdict": "correct", "score": 0, "maxScore": 5},
			{"partNo": "(99)", "verdict": "bogus", "score": -50, "maxScore": -10},
			{"partNo": "(2)", "verdict": "review", "score": nil, "maxScore": 5},
		},
	}); rr.Code != http.StatusBadRequest && rr.Code != http.StatusConflict {
		t.Fatalf("P0-1: expected 400/409 for bogus/contradictory review partResults, got %d %s", rr.Code, rr.Body.String())
	}

	// 3. R2 P0-1: PATCH with empty partResults on composite MUST return 409!
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resCompID, cookie, map[string]any{"partResults": []any{}}); rr.Code != http.StatusConflict {
		t.Fatalf("P0-1: expected 409 for empty partResults on composite, got %d %s", rr.Code, rr.Body.String())
	}

	// 4. R2 P0-1: PATCH with valid partial-review parts + status:"ok" MUST return 409!
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resCompID, cookie, map[string]any{
		"status": "ok",
		"partResults": []grader.GradedPartResult{
			{PartID: "p1", PartNo: "(1)", Verdict: "correct", Score: ptrF64(5), MaxScore: 5},
			{PartID: "p2", PartNo: "(2)", Verdict: "review", Score: nil, MaxScore: 5},
		},
	}); rr.Code != http.StatusConflict {
		t.Fatalf("P0-1: expected 409 when status=ok with review child part, got %d %s", rr.Code, rr.Body.String())
	}

	// 5. R2 P0-2 (status:"ok" bypass): seed inconsistent composite parts (5+2=7 vs parent 8), PATCH {"status":"ok"} -> 409!
	badParts := `[{"partId":"p1","partNo":"(1)","verdict":"correct","score":5,"maxScore":5},{"partId":"p2","partNo":"(2)","verdict":"partial","score":2,"maxScore":5}]`
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET score = 8, verdict = 'partial', part_results = $2::jsonb WHERE id = $1`, resCompID, badParts)
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resCompID, cookie, map[string]any{"status": "ok"}); rr.Code != http.StatusConflict {
		t.Fatalf("P0-2: expected 409 when confirming status=ok on non-conserving composite, got %d %s", rr.Code, rr.Body.String())
	}

	// 6. R2 P2-12: Non-composite question rejects non-empty partResults with 400!
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+resFlatID, cookie, map[string]any{
		"partResults": []grader.GradedPartResult{{PartNo: "(1)", Verdict: "partial", Score: ptrF64(3), MaxScore: 5}},
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("P2-12: expected 400 for partResults on non-composite question, got %d %s", rr.Code, rr.Body.String())
	}

	// 7. R2 P0-3: POST /api/results/:id/split rejects contradictory 0/5 correct and 5/5 wrong!
	if rr := env.doJSON(http.MethodPost, "/api/results/"+resFlatID+"/split", cookie, map[string]any{
		"autoRegrade": false,
		"parts": []map[string]any{
			{"questionNo": "1(1)", "maxScore": 2, "score": 0, "verdict": "correct"},
			{"questionNo": "1(2)", "maxScore": 3, "score": 3, "verdict": "wrong"},
		},
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("P0-3: expected 400 for contradictory split parts, got %d %s", rr.Code, rr.Body.String())
	}

	// 8. R1 P2-3 & R2 P1-6: resolve-recheck updates recheckStatus & clears recheckReason; undo restores both!
	rrRes := env.doJSON(http.MethodPost, "/api/results/"+resFlatID+"/resolve-recheck", cookie, map[string]any{"choice": "recheck"})
	if rrRes.Code != http.StatusOK {
		t.Fatalf("resolve-recheck failed: %d %s", rrRes.Code, rrRes.Body.String())
	}
	undoTok := rrRes.Header().Get("X-Undo-Token")
	var resolvedView struct {
		RecheckStatus *string `json:"recheckStatus"`
		RecheckReason *string `json:"recheckReason"`
	}
	_ = json.Unmarshal(rrRes.Body.Bytes(), &resolvedView)
	if resolvedView.RecheckStatus == nil || *resolvedView.RecheckStatus != "adopted_recheck" || resolvedView.RecheckReason != nil {
		t.Fatalf("P1-6: expected recheckStatus=adopted_recheck & reason=nil after resolve, got %+v", resolvedView)
	}
	rrUndo := env.doJSON(http.MethodPost, "/api/results/"+resFlatID+"/undo", cookie, map[string]any{"token": undoTok})
	if rrUndo.Code != http.StatusOK {
		t.Fatalf("undo failed: %d %s", rrUndo.Code, rrUndo.Body.String())
	}
	var undoneView struct {
		RecheckStatus *string `json:"recheckStatus"`
		RecheckReason *string `json:"recheckReason"`
	}
	_ = json.Unmarshal(rrUndo.Body.Bytes(), &undoneView)
	if undoneView.RecheckStatus == nil || *undoneView.RecheckStatus != "disagreed" || undoneView.RecheckReason == nil || *undoneView.RecheckReason != "score_or_verdict_mismatch" {
		t.Fatalf("P1-6: expected undo to restore disagreed/score_or_verdict_mismatch, got %+v", undoneView)
	}
	// R2 P1-6: manual PATCH on pending recheck resets stale recheckStatus & recheckReason.
	rrPatchClear := env.doJSON(http.MethodPatch, "/api/results/"+resFlatID, cookie, map[string]any{"score": 4, "verdict": "partial", "status": "ok"})
	if rrPatchClear.Code != http.StatusOK {
		t.Fatalf("PATCH clear recheck failed: %d %s", rrPatchClear.Code, rrPatchClear.Body.String())
	}
	var patchedView struct {
		RecheckStatus *string `json:"recheckStatus"`
		RecheckReason *string `json:"recheckReason"`
	}
	_ = json.Unmarshal(rrPatchClear.Body.Bytes(), &patchedView)
	if patchedView.RecheckStatus == nil || *patchedView.RecheckStatus != "not_requested" || patchedView.RecheckReason == nil || *patchedView.RecheckReason != "teacher_overridden" {
		t.Fatalf("P1-6: expected PATCH to reset recheckStatus=not_requested & reason=teacher_overridden, got %+v", patchedView)
	}

	// 9. R2 P1-5: GET /api/batches/:id exposes gradingAnomalies on submissions list!
	rrBatch := env.doJSON(http.MethodGet, "/api/batches/"+batchID, cookie, nil)
	if rrBatch.Code != http.StatusOK {
		t.Fatalf("GET batch failed: %d %s", rrBatch.Code, rrBatch.Body.String())
	}
	var batchResp struct {
		Submissions []struct {
			GradingAnomalies []map[string]any `json:"gradingAnomalies"`
		} `json:"submissions"`
	}
	_ = json.Unmarshal(rrBatch.Body.Bytes(), &batchResp)
	if len(batchResp.Submissions) != 1 || len(batchResp.Submissions[0].GradingAnomalies) != 1 {
		t.Fatalf("P1-5: GET /api/batches/:id must expose gradingAnomalies on submissions, got %+v", batchResp)
	}
}
