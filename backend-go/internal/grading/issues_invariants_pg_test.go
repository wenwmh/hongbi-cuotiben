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

func TestIssue100_And_102_CompositeRecheckAndPatchInvariantsPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, cookie := env.createUserSession("t_i102", "teacher")

	// Seed a formal composite paper question: 10pt = part (1) 5pt + part (2) 5pt
	paperID, qID, slotID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, source_kind, created_at, updated_at)
		VALUES ($1,$2,'复合卷','数学','[{"key":"orig/c.pdf","mime":"application/pdf","name":"c.pdf","bytes":10}]'::jsonb,'[]'::jsonb,1,'done','','library',$3,$3)`,
		paperID, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}
	partsDef := `[{"id":"p1","partNo":"(1)","kind":"written","maxScore":5,"stemLatex":"问1"},{"id":"p2","partNo":"(2)","kind":"written","maxScore":5,"stemLatex":"问2"}]`
	_, err = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at)
		VALUES ($1,$2,'verified','数学','written',10,'大题干','[]'::jsonb,'[]'::jsonb,'auto',$3::jsonb,'答案','解析','official','none','auto','[]'::jsonb,'[]'::jsonb,'fp102',1,'大题干','',$4,$4)`,
		qID, teacherID, partsDef, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$3,$4,0,'18',10,$5,$5)`, slotID, paperID, qID, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}

	batchID, subID, resID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, paper_id, recheck_mode, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'复合批次',$3,'smart','','[]'::jsonb,'',$4)`, batchID, teacherID, paperID, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, progress_text, total_score, max_score, needs_review_count, grading_anomalies, created_at, updated_at)
		VALUES ($1,$2,'学生甲','[]'::jsonb,1,'done','批改完成',8,10,1,'[{"kind":"unknown_question_no","questionNo":"99","detail":"test"}]'::jsonb,$3,$3)`,
		subID, batchID, now)
	if err != nil {
		t.Fatal(err)
	}

	// Primary result: parent 8/10, parts 5/5 + 3/5. Recheck suggests 6/10 WITHOUT partResults!
	livePartsJSON := `[{"partId":"p1","partNo":"(1)","verdict":"correct","score":5,"maxScore":5,"studentAnswerLatex":"a","studentSteps":[],"stepScores":[],"errorTag":null,"comment":""},{"partId":"p2","partNo":"(2)","verdict":"partial","score":3,"maxScore":5,"studentAnswerLatex":"b","studentSteps":[],"stepScores":[],"errorTag":"calculation","comment":""}]`
	badRecheckJSON := `{"status":"pending","model":"critic","agreed":false,"verdict":"partial","score":6,"maxScore":10,"stepScores":[],"errorTag":"calculation","issues":["应扣2分"],"comment":"扣2分","aiMeta":null,"checkedAt":"2026-12-25T00:00:00.000Z","resolvedAt":null}`
	_, err = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, answer_regions, part_results, comment, student_steps, step_scores, recheck, recheck_status, recheck_reason, updated_at)
		VALUES ($1,$2,$3,$4,$5,0,'18',1,'[1]'::jsonb,'partial',8,10,'needs_review','ans','[]'::jsonb,$6::jsonb,'','[]'::jsonb,'[]'::jsonb,$7::jsonb,'disagreed','score_or_verdict_mismatch',$8)`,
		resID, subID, slotID, qID, slotID, livePartsJSON, badRecheckJSON, now)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Verify GET /api/submissions/:id exposes recheckStatus, recheckReason, and gradingAnomalies (#98/#99)
	rrGet := env.doJSON(http.MethodGet, "/api/submissions/"+subID, cookie, nil)
	if rrGet.Code != http.StatusOK {
		t.Fatalf("GET submission = %d %s", rrGet.Code, rrGet.Body.String())
	}
	var detail struct {
		GradingAnomalies []map[string]any `json:"gradingAnomalies"`
		Results          []struct {
			RecheckStatus *string `json:"recheckStatus"`
			RecheckReason *string `json:"recheckReason"`
		} `json:"results"`
	}
	if err := json.Unmarshal(rrGet.Body.Bytes(), &detail); err != nil {
		t.Fatal(err)
	}
	if len(detail.GradingAnomalies) != 1 || len(detail.Results) != 1 ||
		detail.Results[0].RecheckStatus == nil || *detail.Results[0].RecheckStatus != "disagreed" ||
		detail.Results[0].RecheckReason == nil || *detail.Results[0].RecheckReason != "score_or_verdict_mismatch" {
		t.Fatalf("expected recheckStatus/recheckReason/gradingAnomalies exposed, got %+v", detail)
	}

	// 2. Issue #100: PATCH /api/results/:id rejects contradictory verdict/score pairs (0/10 correct, 10/10 wrong, 10/10 partial)
	for _, badBody := range []map[string]any{
		{"score": 0, "verdict": "correct"},
		{"score": 10, "verdict": "wrong"},
		{"score": 10, "verdict": "partial"},
		{"score": 0, "verdict": "partial"},
	} {
		rrBad := env.doJSON(http.MethodPatch, "/api/results/"+resID, cookie, badBody)
		if rrBad.Code != http.StatusBadRequest && rrBad.Code != http.StatusConflict {
			t.Fatalf("expected 400/409 for contradictory patch %v, got %d %s", badBody, rrBad.Code, rrBad.Body.String())
		}
	}

	// 3. Issue #102 (Reject): resolve-recheck adopting 6/10 WITHOUT partResults MUST return 409 and NOT overwrite 8/10!
	rrReject := env.doJSON(http.MethodPost, "/api/results/"+resID+"/resolve-recheck", cookie, map[string]any{"choice": "recheck"})
	if rrReject.Code != http.StatusConflict {
		t.Fatalf("expected 409 when adopting composite recheck without partResults, got %d %s", rrReject.Code, rrReject.Body.String())
	}
	var scoreAfterReject float64
	_ = env.pool.QueryRow(ctx, `SELECT score FROM question_results WHERE id = $1`, resID).Scan(&scoreAfterReject)
	if scoreAfterReject != 8 {
		t.Fatalf("parent score must remain 8 after rejected adoption, got %g", scoreAfterReject)
	}

	// 4. Issue #102 (Accept atomic): store consistent recheck_part_results (4/5 + 2/5 = 6/10) in dedicated 0018 column (keeping strictObject recheck JSONB clean!) -> 200 OK & atomic update!
	goodRecheck := map[string]any{
		"status": "pending", "model": "critic", "agreed": false,
		"verdict": "partial", "score": 6.0, "maxScore": 10.0,
		"stepScores": []any{}, "errorTag": "calculation", "issues": []string{"各小问扣分"},
		"comment": "更新小问", "aiMeta": nil, "checkedAt": "2026-12-25T00:00:00.000Z", "resolvedAt": nil,
	}
	goodRecheckRaw, _ := json.Marshal(goodRecheck)
	goodPartsRaw, _ := json.Marshal([]grader.GradedPartResult{
		{PartID: "p1", PartNo: "(1)", Verdict: "partial", Score: ptrF64(4), MaxScore: 5},
		{PartID: "p2", PartNo: "(2)", Verdict: "partial", Score: ptrF64(2), MaxScore: 5},
	})
	_, err = env.pool.Exec(ctx, `UPDATE question_results SET recheck = $2::jsonb, recheck_part_results = $3::jsonb WHERE id = $1`, resID, goodRecheckRaw, goodPartsRaw)
	if err != nil {
		t.Fatal(err)
	}
	rrAccept := env.doJSON(http.MethodPost, "/api/results/"+resID+"/resolve-recheck", cookie, map[string]any{"choice": "recheck"})
	if rrAccept.Code != http.StatusOK {
		t.Fatalf("expected 200 when adopting composite recheck with consistent partResults, got %d %s", rrAccept.Code, rrAccept.Body.String())
	}

	var nextParentScore, subTotal float64
	var savedPartsRaw []byte
	var mistakeCnt int
	_ = env.pool.QueryRow(ctx, `SELECT score, part_results FROM question_results WHERE id = $1`, resID).Scan(&nextParentScore, &savedPartsRaw)
	_ = env.pool.QueryRow(ctx, `SELECT total_score FROM submissions WHERE id = $1`, subID).Scan(&subTotal)
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1 AND question_result_id = $2`, teacherID, resID).Scan(&mistakeCnt)
	var savedParts []grader.GradedPartResult
	_ = json.Unmarshal(savedPartsRaw, &savedParts)
	if nextParentScore != 6 || subTotal != 6 || len(savedParts) != 2 ||
		savedParts[0].Score == nil || *savedParts[0].Score != 4 ||
		savedParts[1].Score == nil || *savedParts[1].Score != 2 || mistakeCnt != 1 {
		t.Fatalf("composite adoption must atomically conserve parent=6, parts=[4,2], subTotal=6, mistakes=1; got parent=%g sub=%g parts=%+v m=%d",
			nextParentScore, subTotal, savedParts, mistakeCnt)
	}
}

func ptrF64(v float64) *float64 { return &v }
