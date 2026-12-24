package grading_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

func TestRemediation_R1P0_CorrectionImageNotDeletedCrossTenant(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	t1ID, t1Cookie := env.createUserSession("r1p0_t1", "teacher")
	t2ID, t2Cookie := env.createUserSession("r1p0_t2", "teacher")
	stuID, _ := env.createUserSession("r1p0_stu", "student")

	b1 := env.seedBatch(t1ID, "B1", nil)
	s1 := env.seedSubmission(b1, "S1", "done", 1, &stuID)
	r1 := env.seedResult(s1, "1", 0, ptrF(0), 5, "wrong", "ok")

	corrKey := "mistakes/" + stuID + "/corr-keep.webp"
	if err := env.store.Put(ctx, corrKey, sampleWebPBytes); err != nil {
		t.Fatalf("put corr image: %v", err)
	}
	// Seed a teacher mistake AND a student mistake referencing the same correction image key.
	corrsJSON := `[{"id":"c1","note":"fix","imageKey":"` + corrKey + `","createdAt":"2026-01-01T00:00:00.000Z"}]`
	_, err := env.pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, question_result_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_mode, topic_ids, favorite, mastered, corrections, similar_items, attempt_count, history_result_ids, normalized_text, embedding_space, created_at, updated_at)
		 VALUES ($1,$2,$3,'第 1 题','stem','wrong','','auto','[]'::jsonb,false,false,$4::jsonb,'[]'::jsonb,1,$5::jsonb,'stem','',now(),now())`,
		uuid.NewString(), t1ID, r1, corrsJSON, `["`+r1+`"]`,
	)
	if err != nil {
		t.Fatalf("seed teacher mistake: %v", err)
	}
	_, err = env.pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, question_result_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_mode, topic_ids, favorite, mastered, corrections, similar_items, attempt_count, history_result_ids, normalized_text, embedding_space, created_at, updated_at)
		 VALUES ($1,$2,$3,'第 1 题','stem','wrong','','auto','[]'::jsonb,false,false,$4::jsonb,'[]'::jsonb,1,$5::jsonb,'stem','',now(),now())`,
		uuid.NewString(), stuID, r1, corrsJSON, `["`+r1+`"]`,
	)
	if err != nil {
		t.Fatalf("seed student mistake: %v", err)
	}

	// Teacher 1 patches result to correct -> deletes teacher mistake (retiring corrKey) and stores undo snapshot.
	rr := env.doJSON(http.MethodPatch, "/api/results/"+r1, t1Cookie, map[string]any{"score": 5, "verdict": "correct"})
	if rr.Code != http.StatusOK {
		t.Fatalf("patch t1 result: %d %s", rr.Code, rr.Body.String())
	}
	// Teacher 1 patches again -> evicts first undo snapshot, triggering cleanupRetiredAssets.
	rr = env.doJSON(http.MethodPatch, "/api/results/"+r1, t1Cookie, map[string]any{"comment": "ok2"})
	if rr.Code != http.StatusOK {
		t.Fatalf("second patch t1 result: %d %s", rr.Code, rr.Body.String())
	}
	// Teacher 2 triggers an unrelated patch to ensure cross-tenant cleanup doesn't drop stuID's image either.
	b2 := env.seedBatch(t2ID, "B2", nil)
	s2 := env.seedSubmission(b2, "S2", "done", 1, nil)
	r2 := env.seedResult(s2, "1", 0, ptrF(0), 5, "wrong", "ok")
	_ = env.doJSON(http.MethodPatch, "/api/results/"+r2, t2Cookie, map[string]any{"score": 5})

	// Student's referenced correction image MUST still exist on disk!
	if _, err := env.store.Get(ctx, corrKey, 1024*1024); err != nil {
		t.Fatalf("student correction image was wrongly deleted: %v", err)
	}
}

func TestRemediation_R2P0_PromoteFastPreservesCroppedFigure(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	tID, tCookie := env.createUserSession("r2p0_t", "teacher")

	bID := env.seedBatch(tID, "自由批改批次", nil)
	subID := env.seedSubmission(bID, "张三", "done", 1, nil)
	resID := env.seedResult(subID, "1", 0, ptrF(0), 10, "wrong", "ok")
	// Seed stepScores without stepId so promoteFast backfills stepId (R2 P2-2).
	_, _ = env.pool.Exec(ctx,
		`UPDATE question_results SET step_scores = '[{"step":"列方程","score":0,"maxScore":10,"note":""}]'::jsonb WHERE id = $1`,
		resID,
	)

	figKey := "mistakes/" + tID + "/free-crop-q1.webp"
	if err := env.store.Put(ctx, figKey, sampleWebPBytes); err != nil {
		t.Fatalf("put fig: %v", err)
	}
	_, err := env.pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, question_result_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_image_key, figure_mode, topic_ids, favorite, mastered, corrections, similar_items, attempt_count, history_result_ids, normalized_text, embedding_space, created_at, updated_at)
		 VALUES ($1,$2,$3,'第 1 题','如图求面积','x=1','解析',$4,'image','[]'::jsonb,false,false,'[]'::jsonb,'[]'::jsonb,1,$5::jsonb,'如图求面积','',now(),now())`,
		uuid.NewString(), tID, resID, figKey, `["`+resID+`"]`,
	)
	if err != nil {
		t.Fatalf("seed mistake: %v", err)
	}

	rr := env.doJSON(http.MethodPost, "/api/batches/"+bID+"/promote-paper", tCookie, map[string]any{
		"submissionId":  subID,
		"extractWithAi": false,
		"sourceKind":    "library",
	})
	if rr.Code != http.StatusCreated {
		t.Fatalf("promote-paper fast: %d %s", rr.Code, rr.Body.String())
	}
	var resp struct {
		Paper struct {
			ID        string `json:"id"`
			FullLatex string `json:"fullLatex"`
		} `json:"paper"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &resp)
	if strings.TrimSpace(resp.Paper.FullLatex) == "" {
		t.Fatalf("expected non-empty FullLatex on promoted paper")
	}

	// Verify questions, paper_questions, mistakes ALL retain figKey, and file still exists on disk.
	var qFig, pqFig, mFig *string
	if err := env.pool.QueryRow(ctx, `SELECT figure_image_key FROM paper_questions WHERE paper_id = $1`, resp.Paper.ID).Scan(&pqFig); err != nil || pqFig == nil || *pqFig != figKey {
		t.Fatalf("paper_questions figure_image_key lost: %v err=%v", pqFig, err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT q.figure_image_key FROM questions q JOIN paper_items pi ON pi.question_id = q.id WHERE pi.paper_id = $1`, resp.Paper.ID).Scan(&qFig); err != nil || qFig == nil || *qFig != figKey {
		t.Fatalf("questions figure_image_key lost: %v err=%v", qFig, err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT figure_image_key FROM mistakes WHERE owner_id = $1 AND question_result_id = $2`, tID, resID).Scan(&mFig); err != nil || mFig == nil || *mFig != figKey {
		t.Fatalf("mistakes figure_image_key lost: %v err=%v", mFig, err)
	}
	if _, err := env.store.Get(ctx, figKey, 1024*1024); err != nil {
		t.Fatalf("cropped figure image was deleted from storage: %v", err)
	}
	// Verify stepId was backfilled on seed result (R2 P2-2).
	var rawSteps []byte
	_ = env.pool.QueryRow(ctx, `SELECT step_scores FROM question_results WHERE id = $1`, resID).Scan(&rawSteps)
	var steps []grading.StepScoreItem
	_ = json.Unmarshal(rawSteps, &steps)
	if len(steps) != 1 || steps[0].StepID == "" {
		t.Fatalf("expected backfilled stepId on seed result, got %s", string(rawSteps))
	}
}

func TestRemediation_R1P1_PromoteOverrideSourceNoPanicAndProgressText(t *testing.T) {
	env := newTestEnv(t)
	tID, tCookie := env.createUserSession("r1p1_t", "teacher")

	// 1. overrideSourceFiles + extractWithAi=false with no done submission must return 409 (NOT panic!).
	b1 := env.seedBatch(tID, "NoSubBatch", nil)
	rr := env.doMultipart("/api/batches/"+b1+"/promote-paper", tCookie, map[string]any{
		"extractWithAi": false,
		"sourceKind":    "library",
	}, "overrideSourceFiles", "blank.pdf", "application/pdf", samplePDFBytes)
	if rr.Code != http.StatusBadRequest && rr.Code != http.StatusConflict {
		t.Fatalf("expected 400/409 without panic, got %d %s", rr.Code, rr.Body.String())
	}

	// 2. overrideSourceFiles + extractWithAi=false + fromDraft=true (even with 0 submissions) succeeds without panic!
	b2 := env.seedBatch(tID, "DraftOnlyBatch", nil)
	rrDraft := env.doJSON(http.MethodPatch, "/api/batches/"+b2+"/draft-standard", tCookie, map[string]any{
		"questions": []map[string]any{{"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "求x", "answerLatex": "1", "analysisLatex": "ok"}},
	})
	if rrDraft.Code != http.StatusOK {
		t.Fatalf("patch draft: %d %s", rrDraft.Code, rrDraft.Body.String())
	}
	rr = env.doMultipart("/api/batches/"+b2+"/promote-paper", tCookie, map[string]any{
		"fromDraft":     true,
		"extractWithAi": false,
		"sourceKind":    "library",
	}, "overrideSourceFiles", "blank.pdf", "application/pdf", samplePDFBytes)
	if rr.Code != http.StatusCreated {
		t.Fatalf("promote fromDraft+overrideSourceFiles failed: %d %s", rr.Code, rr.Body.String())
	}

	// 3. multipart overrideSourceFiles + extractWithAi=true sets progressText="已上传空白原卷，等待高保真提取" (R2 P2-2).
	b3 := env.seedBatch(tID, "AIOverrideBatch", nil)
	rr = env.doMultipart("/api/batches/"+b3+"/promote-paper", tCookie, map[string]any{
		"extractWithAi": true,
		"sourceKind":    "library",
	}, "overrideSourceFiles", "blank.pdf", "application/pdf", samplePDFBytes)
	if rr.Code != http.StatusCreated {
		t.Fatalf("promote extractWithAi+multipart failed: %d %s", rr.Code, rr.Body.String())
	}
	var aiResp struct {
		Paper struct {
			ProgressText string `json:"progressText"`
		} `json:"paper"`
	}
	_ = json.Unmarshal(rr.Body.Bytes(), &aiResp)
	if aiResp.Paper.ProgressText != "已上传空白原卷，等待高保真提取" {
		t.Fatalf("unexpected progressText: %q", aiResp.Paper.ProgressText)
	}
}

func TestRemediation_R1P1_UndoChecksStudentMistakeDigest(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	tID, tCookie := env.createUserSession("r1p1u_t", "teacher")
	stuID, _ := env.createUserSession("r1p1u_stu", "student")

	classID := uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'C1','111222',now())`, classID, tID)
	bID := env.seedBatch(tID, "UndoStuBatch", nil)
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET class_id = $2, published = true, show_answers = true WHERE id = $1`, bID, classID)
	subID := env.seedSubmission(bID, "学生A", "done", 1, &stuID)
	asgnID := uuid.NewString()
	if _, err := env.pool.Exec(ctx, `INSERT INTO assignments (id, class_id, batch_id, owner_id, title, description, attachments, allow_resubmit, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'HW','','[]'::jsonb,false,'closed',now(),now())`, asgnID, classID, bID, tID); err != nil {
		t.Fatalf("seed assignment: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at) VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned','',now(),now(),now())`, uuid.NewString(), asgnID, stuID, subID); err != nil {
		t.Fatalf("seed assignment_submission: %v", err)
	}

	resID := env.seedResult(subID, "1", 0, ptrF(5), 5, "correct", "ok")
	// Teacher changes correct -> wrong, creating a returned student mistake and returning undoToken.
	rr := env.doJSON(http.MethodPatch, "/api/results/"+resID, tCookie, map[string]any{"score": 2, "verdict": "partial"})
	if rr.Code != http.StatusOK {
		t.Fatalf("patch result: %d %s", rr.Code, rr.Body.String())
	}
	undoTok := rr.Header().Get("X-Undo-Token")
	if undoTok == "" {
		t.Fatal("missing X-Undo-Token")
	}
	// Student adds a correction to their mistake!
	_, err := env.pool.Exec(ctx,
		`UPDATE mistakes SET corrections = '[{"id":"c1","note":"my fix","createdAt":"2026-01-01T00:00:00.000Z"}]'::jsonb, updated_at = updated_at + interval '1 second' WHERE owner_id = $1`,
		stuID,
	)
	if err != nil {
		t.Fatalf("update student mistake: %v", err)
	}
	// Teacher tries to undo -> MUST return 409 Conflict to protect student's correction!
	rrUndo := env.doJSON(http.MethodPost, "/api/results/"+resID+"/undo", tCookie, map[string]any{"token": undoTok})
	if rrUndo.Code != http.StatusConflict {
		t.Fatalf("expected 409 when student mistake modified, got %d %s", rrUndo.Code, rrUndo.Body.String())
	}
}

func TestRemediation_R1P1_ReplaySubmissionNoDoubleEnqueue(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	tID, tCookie := env.createUserSession("r1p1rep_t", "teacher")
	bID := env.seedBatch(tID, "ReplayBatch", nil)
	reqID := uuid.NewString()
	payload := map[string]any{
		"label":     "学生甲",
		"requestId": reqID,
		"files": []map[string]any{{
			"name": "a.pdf",
			"mime": "application/pdf",
			"data": base64.StdEncoding.EncodeToString(samplePDFBytes),
		}},
	}
	rr1 := env.doJSON(http.MethodPost, "/api/batches/"+bID+"/submissions", tCookie, payload)
	if rr1.Code != http.StatusCreated {
		t.Fatalf("first create submission: %d %s", rr1.Code, rr1.Body.String())
	}
	var sub struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rr1.Body.Bytes(), &sub)

	// Replay same requestId while still queued -> 200 OK and STILL only 1 river_job!
	rr2 := env.doJSON(http.MethodPost, "/api/batches/"+bID+"/submissions", tCookie, payload)
	if rr2.Code != http.StatusOK {
		t.Fatalf("replay create submission: %d %s", rr2.Code, rr2.Body.String())
	}
	var jobCount int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind = 'grade_submission' AND args->>'submissionId' = $1`, sub.ID).Scan(&jobCount); err != nil {
		t.Fatalf("count river jobs: %v", err)
	}
	if jobCount != 1 {
		t.Fatalf("expected exactly 1 river_job on replay, got %d", jobCount)
	}
}

func TestRemediation_R2P1_StudentMistakePreserveLatestNoLeak(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	tID, tCookie := env.createUserSession("r2p1leak_t", "teacher")
	stuID, _ := env.createUserSession("r2p1leak_stu", "student")

	// Seed formal paper + question with secret analysis.
	paperID, qID := uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, progress_text, full_latex, source_kind, created_at, updated_at) VALUES ($1,$2,'P','math','[{"key":"k","mime":"application/pdf","name":"a.pdf","bytes":1}]'::jsonb,'[]'::jsonb,1,'done','','','library',now(),now())`, paperID, tID)
	_, _ = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, content_fingerprint, usage_count, normalized_text, embedding_space, created_at, updated_at) VALUES ($1,$2,'verified','math','written',10,'stem','[]'::jsonb,'[]'::jsonb,'auto','[]'::jsonb,'ans','SECRET_ANALYSIS','none','none','auto','[]'::jsonb,'[]'::jsonb,'fp1',1,'stem','',now(),now())`, qID, tID)
	_, _ = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES ($1,$2,$3,$4,0,'1',10,now(),now())`, qID, paperID, qID, tID)
	_, _ = env.pool.Exec(ctx, `INSERT INTO paper_questions (id, paper_id, owner_id, question_id, order_index, no, kind, max_score, stem_latex, options_json, structured_options, option_layout, parts, answer_latex, analysis_latex, answer_source, figure_kind, figure_mode, knowledge_points, rubric, normalized_text, embedding_space, created_at, updated_at) VALUES ($1,$2,$3,$4,0,'1','written',10,'stem','[]'::jsonb,'[]'::jsonb,'auto','[]'::jsonb,'ans','SECRET_ANALYSIS','none','none','auto','[]'::jsonb,'[]'::jsonb,'stem','',now(),now())`, qID, paperID, tID, qID)

	classID := uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'C','222333',now())`, classID, tID)

	// Old batch B1 (published=true, showAnswers=true) and newer batch B2 (published=true, showAnswers=false).
	b1 := env.seedBatch(tID, "Exam1", &paperID)
	b2 := env.seedBatch(tID, "Exam2", &paperID)
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET class_id=$2, published=true, show_answers=true WHERE id=$1`, b1, classID)
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET class_id=$2, published=true, show_answers=false WHERE id=$1`, b2, classID)
	s1 := env.seedSubmission(b1, "Stu", "done", 1, &stuID)
	s2 := env.seedSubmission(b2, "Stu", "done", 1, &stuID)
	for _, pair := range [][2]string{{b1, s1}, {b2, s2}} {
		aid := uuid.NewString()
		if _, err := env.pool.Exec(ctx, `INSERT INTO assignments (id, class_id, batch_id, owner_id, title, description, attachments, allow_resubmit, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'HW','','[]'::jsonb,false,'closed',now(),now())`, aid, classID, pair[0], tID); err != nil {
			t.Fatalf("seed assignment: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at) VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned','',now(),now(),now())`, uuid.NewString(), aid, stuID, pair[1]); err != nil {
			t.Fatalf("seed assignment_submission: %v", err)
		}
	}
	r1 := env.seedResult(s1, "1", 0, ptrF(0), 10, "wrong", "ok")
	r2 := env.seedResult(s2, "1", 0, ptrF(2), 10, "wrong", "ok")
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET question_id=$1, paper_question_id=$1, paper_item_id=$1, student_answer_latex='OLD_ANS' WHERE id=$2`, qID, r1)
	_, _ = env.pool.Exec(ctx, `UPDATE question_results SET question_id=$1, paper_question_id=$1, paper_item_id=$1, student_answer_latex='LATEST_ANS' WHERE id=$2`, qID, r2)

	// Student mistake currently has history [r1, r2], pointing to latest r2 with hidden analysis.
	_, err := env.pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, figure_mode, topic_ids, favorite, mastered, corrections, similar_items, attempt_count, history_result_ids, normalized_text, embedding_space, created_at, updated_at)
		 VALUES ($1,$2,$3,$4,$4,'第 1 题','stem','LATEST_ANS','','auto','[]'::jsonb,false,false,'[]'::jsonb,'[]'::jsonb,2,$5::jsonb,'stem','',now(),now())`,
		uuid.NewString(), stuID, r2, qID, `["`+r1+`","`+r2+`"]`,
	)
	if err != nil {
		t.Fatalf("seed student mistake: %v", err)
	}

	// Teacher edits OLD batch B1's result r1 -> MUST preserve r2 pointer & LATEST_ANS and MUST NOT leak SECRET_ANALYSIS!
	rr := env.doJSON(http.MethodPatch, "/api/results/"+r1, tCookie, map[string]any{"score": 1, "comment": "old comment"})
	if rr.Code != http.StatusOK {
		t.Fatalf("patch old r1: %d %s", rr.Code, rr.Body.String())
	}
	var curQRID, curWrong, curAnalysis string
	if err := env.pool.QueryRow(ctx, `SELECT question_result_id, student_wrong_latex, analysis_latex FROM mistakes WHERE owner_id=$1 AND question_id=$2`, stuID, qID).Scan(&curQRID, &curWrong, &curAnalysis); err != nil {
		t.Fatalf("query student mistake: %v", err)
	}
	if curQRID != r2 || curWrong != "LATEST_ANS" || curAnalysis != "" {
		t.Fatalf("preserveLatest violated: qrID=%s (want %s), wrong=%q (want LATEST_ANS), analysis=%q (want empty)", curQRID, r2, curWrong, curAnalysis)
	}
}
