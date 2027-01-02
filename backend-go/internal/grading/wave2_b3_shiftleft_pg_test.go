package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B3_AdHocRosterClaimAndAutoClaimStudentsPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_w2b3_claim", "teacher")

	clsID := uuid.NewString()
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'高一(3)班','663311',now())`, clsID, teacherID)

	existingStuID, _ := env.createUserSession("stu_w2b3_existing", "student")
	mustExec(`UPDATE users SET display_name='林知夏' WHERE id=$1`, existingStuID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at, allow_password_reset) VALUES ($1,$2,$3,now(),true)`,
		uuid.NewString(), clsID, existingStuID)

	paperID, qID, piID := seedWave3FormalPaper(t, env, teacherID, "1", 10)
	batchID := env.seedBatch(teacherID, "随堂测即席建生", &paperID)
	mustExec(`UPDATE batches SET class_id=$2, published=true, show_answers=false WHERE id=$1`, batchID, clsID)
	// Attach an unreviewed slice key on the teacher mistake to verify show_answers=false + ReusableImageKey blocks leaking figure keys to student mistakes.
	subCreate := env.seedSubmission(batchID, "IMG_1234.jpg", "done", 1, nil)
	mustExec(`UPDATE submissions SET detected_student_name='丁晨曦', total_score=0, max_score=10 WHERE id=$1`, subCreate)
	qrCreate := env.seedResult(subCreate, "1", 0, ptrF(0), 10, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3, student_answer_latex='x=0' WHERE id=$1`,
		qrCreate, piID, qID)
	mustExec(`UPDATE questions SET figure_kind='illustration', figure_image_key='slices/unreviewed-crop.webp', figure_svg='<svg></svg>' WHERE id=$1`, qID)

	// 1. Verify detectedStudentName is projected on GET /api/batches/{id} and GET /api/submissions/{id}.
	rrBatch := env.doJSON(http.MethodGet, "/api/batches/"+batchID, tCookie, nil)
	if rrBatch.Code != http.StatusOK || !strings.Contains(rrBatch.Body.String(), `"detectedStudentName":"丁晨曦"`) {
		t.Fatalf("GET batch missing detectedStudentName: %d %s", rrBatch.Code, rrBatch.Body.String())
	}
	rrSubGet := env.doJSON(http.MethodGet, "/api/submissions/"+subCreate, tCookie, nil)
	if rrSubGet.Code != http.StatusOK || !strings.Contains(rrSubGet.Body.String(), `"detectedStudentName":"丁晨曦"`) {
		t.Fatalf("GET submission missing detectedStudentName: %d %s", rrSubGet.Code, rrSubGet.Body.String())
	}

	// 2. PATCH /api/submissions/{id} with createStudentName creates internal roster_<uuid>, updates machine label, and syncs published mistake without leaking figures when show_answers=false.
	rrClaim := env.doJSON(http.MethodPatch, "/api/submissions/"+subCreate, tCookie, map[string]any{
		"createStudentName": "丁晨曦",
	})
	if rrClaim.Code != http.StatusOK {
		t.Fatalf("PATCH createStudentName failed: %d %s", rrClaim.Code, rrClaim.Body.String())
	}
	var claimedView grading.SubmissionView
	if err := json.Unmarshal(rrClaim.Body.Bytes(), &claimedView); err != nil {
		t.Fatal(err)
	}
	if claimedView.StudentID == nil || *claimedView.StudentID == "" || claimedView.Label != "丁晨曦" {
		t.Fatalf("expected bound studentId and auto-updated label=丁晨曦, got %+v", claimedView)
	}
	createdRosterID := *claimedView.StudentID
	var rosterUsername string
	var allowReset bool
	if err := env.pool.QueryRow(ctx,
		`SELECT u.username, m.allow_password_reset FROM users u JOIN memberships m ON m.student_id=u.id WHERE u.id=$1 AND m.class_id=$2`,
		createdRosterID, clsID,
	).Scan(&rosterUsername, &allowReset); err != nil {
		t.Fatalf("query created roster student: %v", err)
	}
	if !strings.HasPrefix(rosterUsername, "roster_") || allowReset {
		t.Fatalf("expected roster_ username and allow_password_reset=false, got user=%q allow=%v", rosterUsername, allowReset)
	}
	var stuMistakeFigKey, stuMistakeFigSvg *string
	if err := env.pool.QueryRow(ctx,
		`SELECT figure_image_key, figure_svg FROM mistakes WHERE owner_id=$1 AND question_result_id=$2`,
		createdRosterID, qrCreate,
	).Scan(&stuMistakeFigKey, &stuMistakeFigSvg); err != nil {
		t.Fatalf("expected synced student mistake on published batch: %v", err)
	}
	if stuMistakeFigKey != nil || stuMistakeFigSvg != nil {
		t.Fatalf("expected zero figure write when show_answers=false, got key=%v svg=%v", stuMistakeFigKey, stuMistakeFigSvg)
	}

	// 3. Another submission in the same batch trying createStudentName="丁晨曦" hits 409 duplicate-in-batch conflict.
	subDup := env.seedSubmission(batchID, "S02", "done", 1, nil)
	qrDup := env.seedResult(subDup, "1", 0, ptrF(10), 10, "correct", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, qrDup, piID, qID)
	rrDup := env.doJSON(http.MethodPatch, "/api/submissions/"+subDup, tCookie, map[string]any{
		"createStudentName": "丁晨曦",
	})
	if rrDup.Code != http.StatusConflict || !strings.Contains(rrDup.Body.String(), "该学生在本批次已关联另一份答卷") {
		t.Fatalf("expected 409 same-batch student conflict, got %d %s", rrDup.Code, rrDup.Body.String())
	}

	// 4. POST /api/batches/{id}/auto-claim-students matches existing, creates missing when createMissing=true, skips machine-only & ambiguous names.
	batchAuto := env.seedBatch(teacherID, "整批自动归属测验", nil)
	mustExec(`UPDATE batches SET class_id=$2 WHERE id=$1`, batchAuto, clsID)
	subMatch := env.seedSubmission(batchAuto, "DSC_0088.JPG", "done", 1, nil)
	mustExec(`UPDATE submissions SET detected_student_name='林知夏' WHERE id=$1`, subMatch)
	subNew := env.seedSubmission(batchAuto, "周予安.pdf", "done", 1, nil)  // fallback to clean filename label
	subMachine := env.seedSubmission(batchAuto, "S03", "done", 1, nil)  // machine code -> skipped
	subAmb1 := env.seedSubmission(batchAuto, "scan_01", "done", 1, nil) // duplicate candidate in batch -> skipped
	subAmb2 := env.seedSubmission(batchAuto, "scan_02", "done", 1, nil)
	mustExec(`UPDATE submissions SET detected_student_name='陈重名' WHERE id IN ($1,$2)`, subAmb1, subAmb2)
	_ = subMachine

	rrAuto1 := env.doJSON(http.MethodPost, "/api/batches/"+batchAuto+"/auto-claim-students", tCookie, map[string]any{
		"createMissing": false,
	})
	if rrAuto1.Code != http.StatusOK {
		t.Fatalf("auto-claim createMissing=false: %d %s", rrAuto1.Code, rrAuto1.Body.String())
	}
	var auto1 struct {
		Matched int `json:"matched"`
		Created int `json:"created"`
		Skipped int `json:"skipped"`
	}
	_ = json.Unmarshal(rrAuto1.Body.Bytes(), &auto1)
	if auto1.Matched != 1 || auto1.Created != 0 || auto1.Skipped != 4 {
		t.Fatalf("unexpected createMissing=false counts: %+v", auto1)
	}

	rrAuto2 := env.doJSON(http.MethodPost, "/api/batches/"+batchAuto+"/auto-claim-students", tCookie, map[string]any{
		"createMissing": true,
	})
	if rrAuto2.Code != http.StatusOK {
		t.Fatalf("auto-claim createMissing=true: %d %s", rrAuto2.Code, rrAuto2.Body.String())
	}
	var auto2 struct {
		Matched int `json:"matched"`
		Created int `json:"created"`
		Skipped int `json:"skipped"`
	}
	_ = json.Unmarshal(rrAuto2.Body.Bytes(), &auto2)
	if auto2.Matched != 0 || auto2.Created != 1 || auto2.Skipped != 3 {
		t.Fatalf("unexpected createMissing=true counts: %+v", auto2)
	}
	var matchLabel, newLabel string
	var matchSID, newSID *string
	_ = env.pool.QueryRow(ctx, `SELECT student_id, label FROM submissions WHERE id=$1`, subMatch).Scan(&matchSID, &matchLabel)
	_ = env.pool.QueryRow(ctx, `SELECT student_id, label FROM submissions WHERE id=$1`, subNew).Scan(&newSID, &newLabel)
	if matchSID == nil || *matchSID != existingStuID || matchLabel != "林知夏" {
		t.Fatalf("expected subMatch bound to 林知夏 with updated label, got sid=%v label=%q", matchSID, matchLabel)
	}
	if newSID == nil || *newSID == "" || newLabel != "周予安.pdf" {
		t.Fatalf("expected subNew bound to newly created roster student, got sid=%v label=%q", newSID, newLabel)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B3_Terminal409GuardsAndBatchShiftLeftActionsPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_w2b3_guards", "teacher")
	stuID, _ := env.createUserSession("s_w2b3_guards", "student")

	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'终态门禁班','778899',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now())`, uuid.NewString(), clsID, stuID)

	// 1. Offline published batch blocks PATCH /api/batches/{id}, DELETE /api/submissions/{id}, confirm-draft-standard, and resolve-consensus-group with 409!
	bPub := env.seedBatch(teacherID, "已发布离线批次", nil)
	subPub := env.seedSubmission(bPub, "甲", "done", 1, nil)
	qrPub := env.seedResult(subPub, "1", 0, ptrF(5), 5, "correct", "ok")
	mustExec(`UPDATE batches SET published=true, draft_standard='{"status":"ready","updatedAt":"2026-12-30T00:00:00.000Z","questions":[{"no":"1","kind":"written","maxScore":5,"stemLatex":"x+1=2","answerLatex":"1","analysisLatex":"x=1","rubric":[]}]}'::jsonb WHERE id=$1`, bPub)

	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bPub, tCookie, map[string]any{"solveBeforeGrade": false}); rr.Code != http.StatusConflict {
		t.Fatalf("PATCH published batch expected 409, got %d %s", rr.Code, rr.Body.String())
	}
	var draftStillPresent bool
	_ = env.pool.QueryRow(ctx, `SELECT draft_standard IS NOT NULL FROM batches WHERE id=$1`, bPub).Scan(&draftStillPresent)
	if !draftStillPresent {
		t.Fatal("DraftStandard was wiped on published batch!")
	}
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subPub, tCookie, nil); rr.Code != http.StatusConflict {
		t.Fatalf("DELETE submission on published batch expected 409, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPost, "/api/batches/"+bPub+"/confirm-draft-standard", tCookie, map[string]any{}); rr.Code != http.StatusConflict {
		t.Fatalf("confirm-draft-standard on published batch expected 409, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPost, "/api/batches/"+bPub+"/resolve-consensus-group", tCookie, map[string]any{
		"resultIds": []string{qrPub}, "verdict": "correct", "score": 5, "comment": "ok",
	}); rr.Code != http.StatusConflict {
		t.Fatalf("resolve-consensus-group on published batch expected 409, got %d %s", rr.Code, rr.Body.String())
	}

	// 2. Online assignment guards: closed assignment -> 409, nil studentId -> 409, returned submission DELETE -> 409, returned batch PATCH -> 409.
	bOnline := env.seedBatch(teacherID, "在线作业批次", nil)
	mustExec(`UPDATE batches SET class_id=$2 WHERE id=$1`, bOnline, clsID)
	asgnID := uuid.NewString()
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'在线作业','open',now(),now())`, asgnID, teacherID, clsID, bOnline)
	rrOrphan := env.doMultipart("/api/batches/"+bOnline+"/submissions", tCookie, map[string]any{
		"label": "孤儿卷",
	}, "files", "orphan.pdf", "application/pdf", samplePDFBytes)
	if rrOrphan.Code != http.StatusConflict {
		t.Fatalf("online submission without studentId expected 409, got %d %s", rrOrphan.Code, rrOrphan.Body.String())
	}
	mustExec(`UPDATE assignments SET status='closed' WHERE id=$1`, asgnID)
	rrClosed := env.doMultipart("/api/batches/"+bOnline+"/submissions", tCookie, map[string]any{
		"label": "逾期代传", "studentId": stuID,
	}, "files", "closed.pdf", "application/pdf", samplePDFBytes)
	if rrClosed.Code != http.StatusConflict {
		t.Fatalf("closed assignment submission expected 409, got %d %s", rrClosed.Code, rrClosed.Body.String())
	}
	subRet := env.seedSubmission(bOnline, "已发还生", "done", 1, &stuID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at)
		VALUES ($1,$2,$3,$4,'returned',now(),now(),now())`, uuid.NewString(), asgnID, stuID, subRet)
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subRet, tCookie, nil); rr.Code != http.StatusConflict {
		t.Fatalf("DELETE returned online submission expected 409, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bOnline, tCookie, map[string]any{"title": "篡改标题"}); rr.Code != http.StatusConflict {
		t.Fatalf("PATCH batch with returned online submission expected 409, got %d %s", rr.Code, rr.Body.String())
	}

	// 3. Question-level TeacherConfirmed in PATCH /draft-standard + POST /confirm-draft-standard waking scheduled jobs & regrading selected questions.
	bDraft := env.seedBatch(teacherID, "定锚确认批次", nil)
	mustExec(`UPDATE batches SET solve_before_grade=true, draft_standard='{"status":"ready","sourceSubmissionId":"s0","generatedAt":"2026-12-30T00:00:00.000Z","updatedAt":"2026-12-30T00:00:00.000Z","questions":[
		{"no":"1","kind":"written","maxScore":5,"stemLatex":"Q1","answerLatex":"1","analysisLatex":"A1","rubric":[{"id":"r-1","step":"S1","points":5}]},
		{"no":"2","kind":"written","maxScore":5,"stemLatex":"Q2","answerLatex":"2","analysisLatex":"A2 【冲突待核】","rubric":[{"id":"r-2","step":"S2","points":5}]}
	]}'::jsonb WHERE id=$1`, bDraft)

	// Editing only Q1 sets TeacherConfirmed=true on Q1 while untouched/conflicted Q2 stays TeacherConfirmed=false.
	rrPatchDS := env.doJSON(http.MethodPatch, "/api/batches/"+bDraft+"/draft-standard", tCookie, map[string]any{
		"questions": []map[string]any{
			{"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "Q1-edited", "answerLatex": "1", "analysisLatex": "A1", "rubric": []map[string]any{{"id": "r-1", "step": "S1", "points": 5}}},
			{"no": "2", "kind": "written", "maxScore": 5, "stemLatex": "Q2", "answerLatex": "2", "analysisLatex": "A2 【冲突待核】", "rubric": []map[string]any{{"id": "r-2", "step": "S2", "points": 5}}},
		},
	})
	if rrPatchDS.Code != http.StatusOK {
		t.Fatalf("PATCH draft-standard: %d %s", rrPatchDS.Code, rrPatchDS.Body.String())
	}
	var dsAfterPatch struct {
		DraftStandard *grading.DraftStandard `json:"draftStandard"`
	}
	_ = json.Unmarshal(rrPatchDS.Body.Bytes(), &dsAfterPatch)
	if dsAfterPatch.DraftStandard == nil || !dsAfterPatch.DraftStandard.Questions[0].TeacherConfirmed || dsAfterPatch.DraftStandard.Questions[1].TeacherConfirmed {
		t.Fatalf("expected Q1 TeacherConfirmed=true and Q2 TeacherConfirmed=false, got %+v", dsAfterPatch.DraftStandard)
	}
	// Confirming while Q2 still has 【冲突待核】 must return 409.
	if rr := env.doJSON(http.MethodPost, "/api/batches/"+bDraft+"/confirm-draft-standard", tCookie, map[string]any{}); rr.Code != http.StatusConflict {
		t.Fatalf("confirm-draft-standard with unresolved conflict marker expected 409, got %d %s", rr.Code, rr.Body.String())
	}
	// Clear conflict marker on Q2 (without setting teacherConfirmed), seed a snoozed River job + done submission for regradeQuestionNos=["2"].
	mustExec(`UPDATE batches SET draft_standard = jsonb_set(draft_standard, '{questions,1,analysisLatex}', '"A2-clean"') WHERE id=$1`, bDraft)
	subWait := env.seedSubmission(bDraft, "等待定锚生", "queued", 0, nil)
	subDone := env.seedSubmission(bDraft, "已批待重批生", "done", 1, nil)
	qrDone2 := env.seedResult(subDone, "2", 1, ptrF(2), 5, "partial", "ok")
	_ = subWait

	rrConfirm := env.doJSON(http.MethodPost, "/api/batches/"+bDraft+"/confirm-draft-standard", tCookie, map[string]any{
		"regradeQuestionNos": []string{"2"},
	})
	if rrConfirm.Code != http.StatusOK {
		t.Fatalf("POST confirm-draft-standard failed: %d %s", rrConfirm.Code, rrConfirm.Body.String())
	}
	var confResp struct {
		DraftStandard    *grading.DraftStandard `json:"draftStandard"`
		WokenSubmissions int                    `json:"wokenSubmissions"`
		RegradedCount    int                    `json:"regradedCount"`
	}
	_ = json.Unmarshal(rrConfirm.Body.Bytes(), &confResp)
	if confResp.DraftStandard == nil || !confResp.DraftStandard.Questions[0].TeacherConfirmed || !confResp.DraftStandard.Questions[1].TeacherConfirmed {
		t.Fatalf("expected all draft questions TeacherConfirmed=true after confirm, got %+v", confResp.DraftStandard)
	}
	if confResp.WokenSubmissions != 1 || confResp.RegradedCount != 1 {
		t.Fatalf("expected woken=1 regraded=1, got woken=%d regraded=%d", confResp.WokenSubmissions, confResp.RegradedCount)
	}
	var qr2Status string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id=$1`, qrDone2).Scan(&qr2Status)
	if qr2Status != "regrading" {
		t.Fatalf("expected qrDone2 status=regrading, got %q", qr2Status)
	}

	// 4. POST /api/batches/{id}/resolve-consensus-group settles N same-answer results in one atomic TX.
	bCons := env.seedBatch(teacherID, "同答案批量裁决批次", nil)
	subC1 := env.seedSubmission(bCons, "学生1", "done", 1, nil)
	subC2 := env.seedSubmission(bCons, "学生2", "done", 1, nil)
	oldKey1 := "exports/" + subC1 + "/detailed-old.pdf"
	_ = env.store.Put(ctx, oldKey1, samplePDFBytes)
	mustExec(`UPDATE submissions SET needs_review_count=1, export_detailed_key=$2 WHERE id=$1`, subC1, oldKey1)
	mustExec(`UPDATE submissions SET needs_review_count=1 WHERE id=$1`, subC2)
	rC1 := env.seedResult(subC1, "3", 0, nil, 6, "review", "needs_review")
	rC2 := env.seedResult(subC2, "3", 0, nil, 6, "review", "needs_review")

	rrCons := env.doJSON(http.MethodPost, "/api/batches/"+bCons+"/resolve-consensus-group", tCookie, map[string]any{
		"resultIds": []string{rC2, rC1},
		"verdict":   "partial",
		"score":     3,
		"comment":   "漏写定义域 x≠0，统一给 3 分",
	})
	if rrCons.Code != http.StatusOK {
		t.Fatalf("POST resolve-consensus-group failed: %d %s", rrCons.Code, rrCons.Body.String())
	}
	for _, subID := range []string{subC1, subC2} {
		var nr int
		var tot *float64
		var expDet *string
		if err := env.pool.QueryRow(ctx, `SELECT needs_review_count, total_score, export_detailed_key FROM submissions WHERE id=$1`, subID).Scan(&nr, &tot, &expDet); err != nil {
			t.Fatal(err)
		}
		if nr != 0 || tot == nil || *tot != 3 || expDet != nil {
			t.Fatalf("expected submission %s recomputed (nr=0, total=3, export=nil), got nr=%d tot=%v exp=%v", subID, nr, tot, expDet)
		}
	}
	var teacherMistakeCnt, reviewEventCnt int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id=$1 AND question_result_id IN ($2,$3)`, teacherID, rC1, rC2).Scan(&teacherMistakeCnt)
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM result_review_events WHERE result_id IN ($1,$2) AND action='consensus_batch'`, rC1, rC2).Scan(&reviewEventCnt)
	if teacherMistakeCnt != 2 || reviewEventCnt != 2 {
		t.Fatalf("expected 2 synced teacher mistakes and 2 audit events, got mistakes=%d events=%d", teacherMistakeCnt, reviewEventCnt)
	}

	// 5. POST /api/batches auto-enables solveBeforeGrade when paper has ai_generated answer_source or missing composite part truth.
	aiPaperID := uuid.NewString()
	aiQID := uuid.NewString()
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'AI未审卷','数学','[]'::jsonb,'[]'::jsonb,'done','upload',now(),now())`, aiPaperID, teacherID)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, created_at, updated_at)
		VALUES ($1,$2,'candidate','数学','written',10,'求导 f(x)=x^2','2x','ai_generated',now(),now())`, aiQID, teacherID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$3,$4,0,'1',10,now(),now())`, uuid.NewString(), aiPaperID, aiQID, teacherID)
	rrCreateBatch := env.doJSON(http.MethodPost, "/api/batches", tCookie, map[string]any{
		"title": "自动开启定锚测试", "paperId": aiPaperID,
	})
	if rrCreateBatch.Code != http.StatusCreated || !strings.Contains(rrCreateBatch.Body.String(), `"solveBeforeGrade":true`) {
		t.Fatalf("expected solveBeforeGrade:true for ai_generated paper truth, got %d %s", rrCreateBatch.Code, rrCreateBatch.Body.String())
	}
}
