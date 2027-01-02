package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestWave3_MistakeStateMachine_RegradeUnpublishDelete_And_MultiModuleSlotsPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, cookie := env.createUserSession("t_wave3_grading", "teacher")
	stu1ID, _ := env.createUserSession("s_wave3_g1", "student")
	stu2ID, _ := env.createUserSession("s_wave3_g2", "student")

	// Seed multi-module formal paper with two "1." slots (Module 1 & Module 2)
	paperID, qM1, qM2 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	piM1, piM2 := "w3-slot-m1-"+uuid.NewString()[:8], "w3-slot-m2-"+uuid.NewString()[:8]
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'Wave3多模块测试卷','数学','[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","size":20}]'::jsonb,'[]'::jsonb,1,'done','library',now(),now())`, paperID, teacherID)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ($1,$3,'verified','数学','fill',4,'模块一第1题','A','解析M1','official','fp-w3-m1',now(),now()),
		       ($2,$3,'verified','数学','written',6,'模块二第1题','B','解析M2','official','fp-w3-m2',now(),now())`, qM1, qM2, teacherID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$3,$4,$6,0,'1.',4,now(),now()),
		       ($2,$3,$5,$6,1,'1.',6,now(),now())`, piM1, piM2, paperID, qM1, qM2, teacherID)

	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'Wave3班级','773311',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now()), ($4,$2,$5,now())`,
		uuid.NewString(), clsID, stu1ID, uuid.NewString(), stu2ID)

	// --- Part 1 (1210-P0-3): handleCreateResult slot disambiguation & handleCalibrateQuestion 400 without paperQuestionId ---
	bSlot := env.seedBatch(teacherID, "多模块补录与校准批次", &paperID)
	mustExec(`UPDATE batches SET class_id = $2, published = false, show_answers = true WHERE id = $1`, bSlot, clsID)
	sub1 := env.seedSubmission(bSlot, "学生1", "done", 1, &stu1ID)
	r1M1 := env.seedResult(sub1, "1.", 0, ptrF(0), 4, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3, teacher_overridden=true WHERE id=$1`, r1M1, piM1, qM1)

	// Omitting paperQuestionId when paper has multiple "1." slots MUST return 400!
	rrNoSlot := env.doJSON(http.MethodPost, "/api/submissions/"+sub1+"/results", cookie, map[string]any{
		"questionNo": "1.", "maxScore": 6, "score": 2, "verdict": "partial",
	})
	if rrNoSlot.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 creating ambiguous duplicate '1.' without paperQuestionId, got %d %s", rrNoSlot.Code, rrNoSlot.Body.String())
	}
	// Passing already-occupied piM1 MUST return 400!
	rrDupSlot := env.doJSON(http.MethodPost, "/api/submissions/"+sub1+"/results", cookie, map[string]any{
		"questionNo": "1.", "paperQuestionId": piM1, "maxScore": 4, "score": 0, "verdict": "wrong",
	})
	if rrDupSlot.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for duplicate occupied slot piM1, got %d %s", rrDupSlot.Code, rrDupSlot.Body.String())
	}
	// Passing Module 2 slot piM2 MUST succeed (201 Created) and sync teacher & student mistakes!
	rrAddM2 := env.doJSON(http.MethodPost, "/api/submissions/"+sub1+"/results", cookie, map[string]any{
		"questionNo": "1.", "paperQuestionId": piM2, "maxScore": 6, "score": 0, "verdict": "wrong", "studentAnswerLatex": "错答M2",
	})
	if rrAddM2.Code != http.StatusCreated {
		t.Fatalf("expected 201 creating Module 2 '1.' with paperQuestionId, got %d %s", rrAddM2.Code, rrAddM2.Body.String())
	}
	var createdM2 struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rrAddM2.Body.Bytes(), &createdM2)

	// Sync initial mistakes for sub1 & sub2 via publish toggle check
	sub2 := env.seedSubmission(bSlot, "学生2", "done", 1, &stu2ID)
	r2M1 := env.seedResult(sub2, "1.", 0, ptrF(0), 4, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, r2M1, piM1, qM1)
	r2M2 := env.seedResult(sub2, "1.", 1, ptrF(0), 6, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, r2M2, piM2, qM2)
	mustExec(`UPDATE batches SET published = false WHERE id = $1`, bSlot)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bSlot+"/publish", cookie, map[string]any{"published": true}); rr.Code != http.StatusOK {
		t.Fatalf("publish bSlot: %d %s", rr.Code, rr.Body.String())
	}
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, created_at, updated_at)
		VALUES ($1,$2,$3,$4,$5,$6::jsonb,'教师错题M1','模块一第1题','错',now(),now())`,
		uuid.NewString(), teacherID, r2M1, piM1, qM1, `["`+r2M1+`"]`)

	// Calibrate on published offline batch MUST return 409 Conflict!
	rrCalPub := env.doJSON(http.MethodPost, "/api/batches/"+bSlot+"/calibrate-question", cookie, map[string]any{
		"questionNo":      "1.",
		"paperQuestionId": piM1,
	})
	if rrCalPub.Code != http.StatusConflict {
		t.Fatalf("expected 409 on published offline calibrate-question, got %d %s", rrCalPub.Code, rrCalPub.Body.String())
	}

	// --- Part 2 (1210-P1-1 / 0423-P1-1): Regrade & Calibrate setting status='regrading' rolls back mistakes, recomputes needs_review_count > 0, and clears export_key ---
	countMistakesByQ := func(owner, qid string) int {
		var n int
		_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1 AND question_id = $2`, owner, qid).Scan(&n)
		return n
	}
	if countMistakesByQ(stu2ID, qM1) != 1 || countMistakesByQ(stu2ID, qM2) != 1 {
		t.Fatalf("expected stu2 to have mistakes for qM1 & qM2 after publish")
	}
	expRegrade := "exports/" + sub2 + "/regrade.pdf"
	_ = env.store.Put(ctx, expRegrade, samplePDFBytes)
	mustExec(`UPDATE submissions SET export_key = $2, needs_review_count = 0 WHERE id = $1`, sub2, expRegrade)

	// Regrade on published offline batch MUST return 409 Conflict!
	rrRegradePub := env.doJSON(http.MethodPost, "/api/results/"+r2M2+"/regrade", cookie, map[string]any{})
	if rrRegradePub.Code != http.StatusConflict {
		t.Fatalf("expected 409 on published offline regrade, got %d %s", rrRegradePub.Code, rrRegradePub.Body.String())
	}
	// Unpublish bSlot before regrade & slot-scoped calibration (offline published batches reject both).
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bSlot+"/publish", cookie, map[string]any{"published": false}); rr.Code != http.StatusOK {
		t.Fatalf("unpublish before regrade/calibrate: %d %s", rr.Code, rr.Body.String())
	}
	if countMistakesByQ(stu2ID, qM2) != 0 {
		t.Fatalf("expected stu2 uncorrected mistake for qM2 withdrawn on unpublish, got %d", countMistakesByQ(stu2ID, qM2))
	}
	// Re-seed stu2's mistake for qM2 to verify regrade also rolls back residual mistakes while setting status='regrading'.
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, created_at, updated_at)
		VALUES ($1,$2,$3,$4,$5,$6::jsonb,'残留学生错题M2','模块二第1题','错',now(),now())`,
		uuid.NewString(), stu2ID, r2M2, piM2, qM2, `["`+r2M2+`"]`)

	// Trigger single-question regrade on r2M2 -> sets status='regrading', recomputes needs_review_count > 0, clears export_key, and withdraws stu2's uncorrected qM2 mistake!
	rrRegrade := env.doJSON(http.MethodPost, "/api/results/"+r2M2+"/regrade", cookie, map[string]any{})
	if rrRegrade.Code != http.StatusAccepted {
		t.Fatalf("regrade r2M2: %d %s", rrRegrade.Code, rrRegrade.Body.String())
	}
	if countMistakesByQ(stu2ID, qM2) != 0 {
		t.Fatalf("expected stu2 uncorrected mistake for qM2 withdrawn while status='regrading', got %d", countMistakesByQ(stu2ID, qM2))
	}
	var sub2Rev int
	var sub2Exp *string
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count, export_key FROM submissions WHERE id = $1`, sub2).Scan(&sub2Rev, &sub2Exp)
	if sub2Rev <= 0 || sub2Exp != nil {
		t.Fatalf("expected regrade to set needs_review_count>0 and export_key=NULL, got rev=%d exp=%v", sub2Rev, sub2Exp)
	}
	if _, err := env.store.Get(ctx, expRegrade, 1024); err == nil {
		t.Fatalf("expected retired regrade PDF %q deleted from storage", expRegrade)
	}

	// Calibrate without paperQuestionId (and without single-slot exampleResultIds) on multi-module "1." MUST return 400!
	rrCalAmbig := env.doJSON(http.MethodPost, "/api/batches/"+bSlot+"/calibrate-question", cookie, map[string]any{
		"questionNo": "1.",
	})
	if rrCalAmbig.Code != http.StatusBadRequest || !strings.Contains(rrCalAmbig.Body.String(), "paperQuestionId") {
		t.Fatalf("expected 400 prompting paperQuestionId on ambiguous multi-module calibrate, got %d %s", rrCalAmbig.Code, rrCalAmbig.Body.String())
	}
	// Reset sub2 to settled and attach an export_key + teacher mistake on r2M1 to verify calibrate recomputes & invalidates cache.
	mustExec(`UPDATE question_results SET status = 'ok' WHERE submission_id = $1`, sub2)
	expCal := "exports/" + sub2 + "/cal.pdf"
	_ = env.store.Put(ctx, expCal, samplePDFBytes)
	mustExec(`UPDATE submissions SET export_key = $2, needs_review_count = 0 WHERE id = $1`, sub2, expCal)

	// Trigger slot-scoped calibrate on piM1 (example r1M1, target r2M1) -> withdraws teacher mistake on r2M1, sets needs_review_count > 0, clears export_key!
	rrCalOK := env.doJSON(http.MethodPost, "/api/batches/"+bSlot+"/calibrate-question", cookie, map[string]any{
		"questionNo":      "1.",
		"paperQuestionId": piM1,
	})
	if rrCalOK.Code != http.StatusAccepted {
		t.Fatalf("slot-scoped calibrate piM1: %d %s", rrCalOK.Code, rrCalOK.Body.String())
	}
	var teacherR2M1Cnt int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1 AND question_result_id = $2`, teacherID, r2M1).Scan(&teacherR2M1Cnt)
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count, export_key FROM submissions WHERE id = $1`, sub2).Scan(&sub2Rev, &sub2Exp)
	if teacherR2M1Cnt != 0 || sub2Rev <= 0 || sub2Exp != nil {
		t.Fatalf("expected calibrate to roll back teacher (%d), set needs_review_count>0 (%d), and export_key=NULL (%v)", teacherR2M1Cnt, sub2Rev, sub2Exp)
	}
	if _, err := env.store.Get(ctx, expCal, 1024); err == nil {
		t.Fatalf("expected retired calibrate PDF %q deleted from storage", expCal)
	}

	// --- Part 3 (1210-P1-1): Offline batch unpublish rolls back uncorrected student mistakes, falls back to visible history, and preserves corrected mistakes ---
	// Re-sync publish on bSlot first (since we unpublished before calibrate)
	mustExec(`UPDATE question_results SET status = 'ok' WHERE submission_id = $1`, sub2)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bSlot+"/publish", cookie, map[string]any{"published": true, "showAnswers": false}); rr.Code != http.StatusOK {
		t.Fatalf("re-sync publish: %d %s", rr.Code, rr.Body.String())
	}
	// Give stu1 a correction on qM2, and also a historical published batch bOld for qM1!
	bOld := env.seedBatch(teacherID, "历史已发布批次", &paperID)
	mustExec(`UPDATE batches SET class_id = $2, published = true, show_answers = false WHERE id = $1`, bOld, clsID)
	subOld := env.seedSubmission(bOld, "学生1旧卷", "done", 1, &stu1ID)
	rOldM1 := env.seedResult(subOld, "1.", 0, ptrF(0), 4, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3, student_answer_latex='旧错答M1' WHERE id=$1`, rOldM1, piM1, qM1)
	mustExec(`UPDATE mistakes SET history_result_ids = $3::jsonb, attempt_count = 2 WHERE owner_id = $1 AND question_id = $2`,
		stu1ID, qM1, `["`+rOldM1+`","`+r1M1+`"]`)
	mustExec(`UPDATE mistakes SET corrections = '[{"createdAt":"2027-01-01T01:00:00.000Z","answer":"我的手写订正"}]'::jsonb WHERE owner_id = $1 AND question_id = $2`,
		stu1ID, qM2)
	if countMistakesByQ(stu2ID, qM1) != 1 {
		t.Fatal("expected stu2 mistake synced before unpublish")
	}

	// Unpublish bSlot -> stu2 uncorrected mistakes deleted (0); stu1 qM1 falls back to rOldM1; stu1 qM2 preserved due to corrections!
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bSlot+"/publish", cookie, map[string]any{"published": false}); rr.Code != http.StatusOK {
		t.Fatalf("unpublish bSlot: %d %s", rr.Code, rr.Body.String())
	}
	if countMistakesByQ(stu2ID, qM1) != 0 || countMistakesByQ(stu2ID, qM2) != 0 {
		t.Fatalf("expected stu2 uncorrected mistakes deleted on unpublish, got m1=%d m2=%d", countMistakesByQ(stu2ID, qM1), countMistakesByQ(stu2ID, qM2))
	}
	var stu1M1QR string
	var stu1M1Cnt int
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(question_result_id,''), attempt_count FROM mistakes WHERE owner_id = $1 AND question_id = $2`, stu1ID, qM1).Scan(&stu1M1QR, &stu1M1Cnt)
	if stu1M1QR != rOldM1 || stu1M1Cnt != 1 {
		t.Fatalf("expected stu1 merged qM1 mistake to fall back to visible historical rOldM1 (count=1), got qr=%q count=%d", stu1M1QR, stu1M1Cnt)
	}
	if countMistakesByQ(stu1ID, qM2) != 1 {
		t.Fatalf("expected stu1 corrected qM2 mistake preserved on unpublish")
	}

	// --- Part 4 (1210-P1-1): Delete submission & delete batch clean up teacher & uncorrected student mistakes (zero orphan mistakes) ---
	bDel := env.seedBatch(teacherID, "删卷删批次防孤儿测试", &paperID)
	mustExec(`UPDATE batches SET class_id = $2, published = true WHERE id = $1`, bDel, clsID)
	subDel1 := env.seedSubmission(bDel, "删卷生1", "done", 1, &stu2ID)
	rDel1 := env.seedResult(subDel1, "1.", 0, ptrF(0), 4, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rDel1, piM1, qM1)
	subDel2 := env.seedSubmission(bDel, "删批次生2", "done", 1, &stu2ID)
	rDel2 := env.seedResult(subDel2, "1.", 1, ptrF(0), 6, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rDel2, piM2, qM2)
	tMis1, tMis2 := uuid.NewString(), uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, created_at, updated_at)
		VALUES ($1,$3,$5,$7,$9::jsonb,'T1','S1','W1',now(),now()),
		       ($2,$3,$6,$8,$10::jsonb,'T2','S2','W2',now(),now()),
		       ($11,$4,$5,$7,$9::jsonb,'S1','S1','W1',now(),now()),
		       ($12,$4,$6,$8,$10::jsonb,'S2','S2','W2',now(),now())`,
		tMis1, tMis2, teacherID, stu2ID, rDel1, rDel2, qM1, qM2, `["`+rDel1+`"]`, `["`+rDel2+`"]`, uuid.NewString(), uuid.NewString())

	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subDel1, cookie, nil); rr.Code != http.StatusConflict {
		t.Fatalf("DELETE published submission expected 409: %d %s", rr.Code, rr.Body.String())
	}
	mustExec(`UPDATE batches SET published = false WHERE id = $1`, bDel)
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subDel1, cookie, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("DELETE submission: %d %s", rr.Code, rr.Body.String())
	}
	mustExec(`UPDATE batches SET published = true WHERE id = $1`, bDel)
	var orphanAfterSubDel int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE id = $1 OR (owner_id = $2 AND question_id = $3)`, tMis1, stu2ID, qM1).Scan(&orphanAfterSubDel)
	if orphanAfterSubDel != 0 {
		t.Fatalf("expected 0 orphan mistakes after DELETE submission, got %d", orphanAfterSubDel)
	}

	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+bDel, cookie, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("DELETE batch: %d %s", rr.Code, rr.Body.String())
	}
	var orphanAfterBatchDel int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE id = $1 OR (owner_id = $2 AND question_id = $3)`, tMis2, stu2ID, qM2).Scan(&orphanAfterBatchDel)
	if orphanAfterBatchDel != 0 {
		t.Fatalf("expected 0 orphan mistakes after DELETE batch, got %d", orphanAfterBatchDel)
	}

	// --- Part 5 (1210-P0-3): promoteFastTx binds multi-module duplicate "1." by slot/occurrence order and keeps pool_status='candidate' ---
	autoDraftPaper, autoQ1, autoQ2 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'自动草稿卷','数学','[]'::jsonb,'[]'::jsonb,0,'done','draft',now(),now())`, autoDraftPaper, teacherID)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ($1,$3,'incomplete','数学','fill',3,'自由直批占位1','none','fp-ad1',now(),now()),
		       ($2,$3,'incomplete','数学','written',7,'自由直批占位2','none','fp-ad2',now(),now())`, autoQ1, autoQ2, teacherID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$3,$1,$4,0,'1.',3,now(),now()),
		       ($2,$3,$2,$4,1,'1.',7,now(),now())`, autoQ1, autoQ2, autoDraftPaper, teacherID)

	bProm := env.seedBatch(teacherID, "多模块快速固化批次", &autoDraftPaper)
	subProm := env.seedSubmission(bProm, "固化种子卷", "done", 1, nil)
	_ = env.store.Put(ctx, "originals/sub/"+subProm+".pdf", samplePDFBytes)
	_ = env.store.Put(ctx, "submissions/"+subProm+"/pages/page-0001-preview.jpg", sampleJPEGBytes)
	_ = env.store.Put(ctx, "submissions/"+subProm+"/pages/page-0001-full.jpg", sampleJPEGBytes)
	mustExec(`UPDATE submissions SET source_files = $2::jsonb, page_count = 1 WHERE id = $1`,
		subProm, `[{"key":"originals/sub/`+subProm+`.pdf","name":"s.pdf","mime":"application/pdf","size":100}]`)
	rProm1 := env.seedResult(subProm, "1.", 0, ptrF(0), 3, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$2 WHERE id=$1`, rProm1, autoQ1)
	rProm2 := env.seedResult(subProm, "第1题", 1, ptrF(0), 7, "wrong", "ok")
	dsMulti := `{"status":"ready","questions":[
		{"no":"1.","kind":"fill","maxScore":3,"stemLatex":"已知 x+1=11，求第一模块 x 的值","answerLatex":"10","analysisLatex":"AI草稿解析1","rubric":[]},
		{"no":"1.","kind":"written","maxScore":7,"stemLatex":"已知 2y=40，求第二模块 y 的值","answerLatex":"20","analysisLatex":"AI草稿解析2","rubric":[]}
	]}`
	mustExec(`UPDATE batches SET draft_standard = $2::jsonb WHERE id = $1`, bProm, dsMulti)

	rrProm := env.doJSON(http.MethodPost, "/api/batches/"+bProm+"/promote-paper", cookie, map[string]any{
		"fromDraft": true, "title": "多模块草稿固化卷", "subject": "数学",
	})
	if rrProm.Code != http.StatusCreated {
		t.Fatalf("promote-paper multi-module: %d %s", rrProm.Code, rrProm.Body.String())
	}
	var pq1, pq2, st1, st2, ps1, ps2 string
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(qr.paper_question_id,''), q.stem_latex, q.pool_status FROM question_results qr JOIN questions q ON q.id = qr.question_id WHERE qr.id = $1`, rProm1).Scan(&pq1, &st1, &ps1)
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(qr.paper_question_id,''), q.stem_latex, q.pool_status FROM question_results qr JOIN questions q ON q.id = qr.question_id WHERE qr.id = $1`, rProm2).Scan(&pq2, &st2, &ps2)
	if pq1 == "" || pq2 == "" || pq1 == pq2 || st1 != "已知 x+1=11，求第一模块 x 的值" || st2 != "已知 2y=40，求第二模块 y 的值" {
		t.Fatalf("multi-module promote slot binding mismatch: pq1=%q(%q) pq2=%q(%q)", pq1, st1, pq2, st2)
	}
	if ps1 != "candidate" || ps2 != "candidate" {
		t.Fatalf("promoted AI draft questions must stay pool_status='candidate', got %q / %q", ps1, ps2)
	}
}
