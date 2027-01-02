package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/google/uuid"
)

// @regression HB-REG-CARBON-AUDIT-20270101
func TestAnomaliesCountReportPublishGateAndDismissPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, cookie := env.createUserSession("t_anomaly_gate", "teacher")

	paperID := uuid.NewString()
	qID := uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'正式卷','数学','[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,1,'done','library',now(),now())`,
		paperID, teacherID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, content_fingerprint, created_at, updated_at)
		VALUES ($1,$2,'verified','数学','fill',5,'计算 1+1','2','fp-anom-1',now(),now())`, qID, teacherID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$3,$4,0,'1',5,now(),now())`, qID, paperID, qID, teacherID)
	if err != nil {
		t.Fatal(err)
	}

	batchID := env.seedBatch(teacherID, "越界异常门禁批次", &paperID)
	subID := env.seedSubmission(batchID, "王同学", "done", 1, nil)
	resID := env.seedResult(subID, "1", 0, nil, 5, "review", "needs_review")
	_, err = env.pool.Exec(ctx, `UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$2 WHERE id=$1`, resID, qID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = env.pool.Exec(ctx, `UPDATE submissions
		SET grading_anomalies = '[{"kind":"unknown_question_no","questionNo":"99","detail":"越界题号 99"}]'::jsonb,
		    answer_sheet_warning = '检出越界题号 99',
		    needs_review_count = 2
		WHERE id = $1`, subID)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Resolve the normal needs_review question -> needs_review_count MUST stay 1 (NOT zeroed to 0!).
	rrPatch := env.doJSON(http.MethodPatch, "/api/results/"+resID, cookie, map[string]any{
		"score": 5, "verdict": "correct",
	})
	if rrPatch.Code != http.StatusOK {
		t.Fatalf("patch result: %d %s", rrPatch.Code, rrPatch.Body.String())
	}
	var revCnt int32
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count FROM submissions WHERE id = $1`, subID).Scan(&revCnt)
	if revCnt != 1 {
		t.Fatalf("recomputeSubmissionTx silently zeroed grading_anomalies needs_review_count: got %d, want 1", revCnt)
	}

	// 2. Report generation and batch publish MUST both return 409 while grading_anomalies remain!
	if rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/report", cookie, nil); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 report blocked by grading_anomalies, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/publish", cookie, map[string]any{"published": true}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 publish blocked by grading_anomalies, got %d %s", rr.Code, rr.Body.String())
	}

	// 3. Explicit teacher anomaly dismissal via PATCH /api/submissions/{id} {"dismissAnomalies": true, "expectedAnomaliesVersion": ...} clears anomalies -> count=0 -> report & publish succeed!
	rrGetSub := env.doJSON(http.MethodGet, "/api/submissions/"+subID, cookie, nil)
	if rrGetSub.Code != http.StatusOK {
		t.Fatalf("get submission: %d %s", rrGetSub.Code, rrGetSub.Body.String())
	}
	var subDet struct {
		GradingAnomaliesVersion string `json:"gradingAnomaliesVersion"`
	}
	if err := json.Unmarshal(rrGetSub.Body.Bytes(), &subDet); err != nil || subDet.GradingAnomaliesVersion == "" {
		t.Fatalf("expected non-empty gradingAnomaliesVersion, got %s (err=%v)", rrGetSub.Body.String(), err)
	}
	rrDismiss := env.doJSON(http.MethodPatch, "/api/submissions/"+subID, cookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": subDet.GradingAnomaliesVersion,
	})
	if rrDismiss.Code != http.StatusOK {
		t.Fatalf("dismissAnomalies: %d %s", rrDismiss.Code, rrDismiss.Body.String())
	}
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count FROM submissions WHERE id = $1`, subID).Scan(&revCnt)
	if revCnt != 0 {
		t.Fatalf("expected needs_review_count=0 after dismissAnomalies, got %d", revCnt)
	}
	if rr := env.doJSON(http.MethodGet, "/api/batches/"+batchID+"/report", cookie, nil); rr.Code != http.StatusOK {
		t.Fatalf("expected 200 report after dismissAnomalies, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+batchID+"/publish", cookie, map[string]any{"published": true}); rr.Code != http.StatusOK {
		t.Fatalf("expected 200 publish after dismissAnomalies, got %d %s", rr.Code, rr.Body.String())
	}
}

// @regression HB-REG-CARBON-AUDIT-20270101
func TestPromoteFastQuarantinesUnreviewedDraftAndHandwrittenCropsPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, cookie := env.createUserSession("t_promote_guard", "teacher")

	batchID := env.seedBatch(teacherID, "未核清自由批改固化测试", nil)
	subID := env.seedSubmission(batchID, "赵同学", "done", 1, nil)
	// Case-insensitive question number "1a" vs DraftStandard "1A", plus unresolved needs_review status!
	res1 := env.seedResult(subID, "1a", 0, ptrF(0), 5, "wrong", "ok")
	_ = env.seedResult(subID, "2", 1, nil, 5, "review", "needs_review")

	cropKey := "mistakes/cropped/" + subID + "-1A-handwritten.jpg"
	_ = env.store.Put(ctx, cropKey, sampleJPEGBytes)
	_, err := env.pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_result_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_image_key, figure_mode, created_at, updated_at)
		VALUES ($1,$2,$3,'第 1A 题','如图求角度','30°','',$4,'image',now(),now())`,
		uuid.NewString(), teacherID, res1, cropKey)
	if err != nil {
		t.Fatal(err)
	}

	dsJSON := `{"status":"ready","updatedAt":"2026-12-31T00:00:00.000Z","questions":[` +
		`{"no":"1A","kind":"fill","maxScore":5,"stemLatex":"如图求角度","answerLatex":"70^\\circ","analysisLatex":"圆周角定理","rubric":[]},` +
		`{"no":"2","kind":"written","maxScore":5,"stemLatex":"求比值","answerLatex":"k","analysisLatex":"相似\n[多窗口定锚答案冲突待核]","rubric":[]}` +
		`]}`
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET draft_standard = $2::jsonb WHERE id = $1`, batchID, dsJSON)

	rr := env.doJSON(http.MethodPost, "/api/batches/"+batchID+"/promote-paper", cookie, map[string]any{
		"fromDraft": true, "title": "快速固化卷", "subject": "数学",
	})
	if rr.Code != http.StatusCreated {
		t.Fatalf("promote-paper: %d %s", rr.Code, rr.Body.String())
	}
	var resp struct {
		Matched int `json:"matched"`
		Paper   struct {
			ID string `json:"id"`
		} `json:"paper"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &resp)
	// P2-1: "1a" MUST match "1A" so both Q1A and Q2 bind cleanly (matched == 2)!
	if resp.Matched != 2 {
		t.Fatalf("expected matched=2 (1a == 1A canonical slot match), got %d", resp.Matched)
	}

	// P1-4: Because batch still has unresolved needs_review (and Q2 has conflict tag),
	// promoted questions MUST be pool_status='candidate', answer_source='ai_generated', and figure_image_key IS NULL (never copying mistakes/cropped/*)!
	rows, err := env.pool.Query(ctx, `
		SELECT q.pool_status, q.answer_source, q.figure_image_key
		FROM questions q JOIN paper_items pi ON pi.question_id = q.id
		WHERE pi.paper_id = $1 ORDER BY pi.order_index`, resp.Paper.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	cnt := 0
	for rows.Next() {
		cnt++
		var poolStatus, ansSrc string
		var figKey *string
		if err := rows.Scan(&poolStatus, &ansSrc, &figKey); err != nil {
			t.Fatal(err)
		}
		if poolStatus != "candidate" || ansSrc != "ai_generated" {
			t.Fatalf("expected pool_status=candidate & answer_source=ai_generated, got %q / %q", poolStatus, ansSrc)
		}
		if figKey != nil {
			t.Fatalf("student handwritten crop %q leaked into questions.figure_image_key!", *figKey)
		}
	}
	if cnt != 2 {
		t.Fatalf("expected 2 promoted questions, got %d", cnt)
	}
}
