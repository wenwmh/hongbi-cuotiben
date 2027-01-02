package classroom_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_DeleteAssignmentMistakeRevoke_CorrectionScrub_And_AutoDraftReleasePG(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	now := time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)
	f.setClock(now)

	f.seedUser("t-del4", "teacher_del4", "teacher", "TeacherDel4!2027", false)
	f.seedUser("s-nocorr", "stu_nocorr4", "student", "StuNoCorr4!2027", false)
	f.seedUser("s-corr", "stu_corr4", "student", "StuCorr4!2027", false)
	cT := f.loginAs("teacher_del4", "TeacherDel4!2027")
	cNoCorr := f.loginAs("stu_nocorr4", "StuNoCorr4!2027")
	cCorr := f.loginAs("stu_corr4", "StuCorr4!2027")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "删作业回滚班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cNoCorr, nil)
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cCorr, nil)

	// Put slice & auto-draft figure assets in storage to verify retirement cleanup.
	for _, k := range []string{"figs/draft-q1.jpg", "figs/tm-crop1.jpg", "slices/qr-nc-1.jpg", "slices/qr-c-1.jpg"} {
		if err := f.store.Put(ctx, k, tinyJPG); err != nil {
			t.Fatal(err)
		}
	}

	// Auto-draft paper (source_kind='draft', source_files='[]') with two incomplete placeholder questions.
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-autodraft-del', 't-del4', '自动草稿占位卷', '数学', '[]'::jsonb, 'done', 'draft', $1, $1)`, now)
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, figure_kind, figure_image_key, answer_latex, answer_source, usage_count, created_at, updated_at) VALUES
		('q-auto-inc-1', 't-del4', 'incomplete', '数学', 'written', 5, '自动草稿第1题', 'illustration', 'figs/draft-q1.jpg', '7', 'none', 1, $1, $1),
		('q-auto-inc-2', 't-del4', 'incomplete', '数学', 'written', 5, '自动草稿第2题', 'none',         NULL,               '9', 'none', 1, $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi-auto-1', 'p-autodraft-del', 'q-auto-inc-1', 't-del4', 0, '1', 5, $1, $1),
		('pi-auto-2', 'p-autodraft-del', 'q-auto-inc-2', 't-del4', 1, '2', 5, $1, $1)
	`, now)

	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "待删草稿在线作业", "paperId": "p-autodraft-del", "showAnswers": false,
	}, cT, nil))
	f.mustExec(`
		INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at) VALUES
		('sub-nc', $1, 's-nocorr', '无订正生', '[]'::jsonb, 1, 'done', 0, 10, $2, $2),
		('sub-c',  $1, 's-corr',   '有订正生', '[]'::jsonb, 1, 'done', 0, 10, $2, $2)
	`, asgn.BatchID, now)
	f.mustExec(`
		INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES
		('as-nc', $1, 's-nocorr', 'sub-nc', 'graded', $2, $2),
		('as-c',  $1, 's-corr',   'sub-c',  'graded', $2, $2)
	`, asgn.ID, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, answer_slice_key, updated_at) VALUES
		('qr-nc-1', 'sub-nc', 'pi-auto-1', 'pi-auto-1', 'q-auto-inc-1', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 5, 'ok', '3', 'slices/qr-nc-1.jpg', $1),
		('qr-c-1',  'sub-c',  'pi-auto-1', 'pi-auto-1', 'q-auto-inc-1', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 5, 'ok', '4', 'slices/qr-c-1.jpg',  $1),
		('qr-c-2',  'sub-c',  'pi-auto-2', 'pi-auto-2', 'q-auto-inc-2', 1, '2', 1, '[1]'::jsonb, 'wrong', 0, 5, 'ok', '5', NULL,                 $1)
	`, now)

	// Seed teacher mistakes for this batch before returning to students.
	f.mustExec(`
		INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, attempt_count, title, stem_latex, student_wrong_latex, figure_image_key, figure_mode, created_at, updated_at) VALUES
		('tm-del-1', 't-del4', 'qr-nc-1', 'pi-auto-1', 'q-auto-inc-1', '["qr-nc-1"]'::jsonb, 1, '第1题', '自动草稿第1题', '3', 'figs/tm-crop1.jpg', 'image', $1, $1),
		('tm-del-2', 't-del4', 'qr-c-2',  'pi-auto-2', 'q-auto-inc-2', '["qr-c-2"]'::jsonb,  1, '第2题', '自动草稿第2题', '5', NULL,                'auto',  $1, $1)
	`, now)

	retRec := f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/return", nil, cT, nil)
	if retRec.Code != http.StatusOK {
		t.Fatalf("return assignment: %d %s", retRec.Code, retRec.Body.String())
	}

	// s-corr uploads a handwritten correction image on question 1 mistake, and receives an internal aiReview.
	corrList := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cCorr, nil))
	if len(corrList) != 2 {
		t.Fatalf("expected 2 student mistakes for s-corr, got %d", len(corrList))
	}
	var mCorrQ1ID string
	for _, m := range corrList {
		if m.QuestionID != nil && *m.QuestionID == "q-auto-inc-1" {
			mCorrQ1ID = m.ID
		}
	}
	addCorrRec := f.doJSON(http.MethodPost, "/api/student/mistakes/"+mCorrQ1ID+"/corrections", map[string]any{
		"answer": "我的手写重算过程",
		"image":  map[string]any{"mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(tinyJPG)},
	}, cCorr, nil)
	if addCorrRec.Code != http.StatusCreated {
		t.Fatalf("add student correction: %d %s", addCorrRec.Code, addCorrRec.Body.String())
	}
	// Simulate persisted AI review + stale analysis_latex on the unrevealed batch mistake before assignment delete.
	f.mustExec(`
		UPDATE mistakes
		SET analysis_latex = 'HIDDEN_BATCH_ANAL_SECRET',
		    corrections = jsonb_set(
		      corrections, '{0,aiReview}',
		      '{"verdict":"correct","summary":"HIDDEN_AI_SUMMARY_7","missingPoints":["HIDDEN_POINT_7"],"suggestMastered":true,"antiOracle":true,"model":"m1","checkedAt":"2027-01-02T09:05:00.000Z"}'::jsonb
		    )
		WHERE id = $1`, mCorrQ1ID)

	// Delete online assignment!
	delRec := f.doJSON(http.MethodDelete, "/api/assignments/"+asgn.ID, nil, cT, nil)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE /api/assignments/%s: %d %s", asgn.ID, delRec.Code, delRec.Body.String())
	}

	// 1. All teacher mistakes and uncorrected student mistakes MUST be deleted!
	var tmCnt, ncCnt, cUncorrectedCnt int
	_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = 't-del4'`).Scan(&tmCnt)
	_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = 's-nocorr'`).Scan(&ncCnt)
	_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = 's-corr' AND id <> $1`, mCorrQ1ID).Scan(&cUncorrectedCnt)
	if tmCnt != 0 || ncCnt != 0 || cUncorrectedCnt != 0 {
		t.Fatalf("orphan mistakes leaked after assignment delete: teacher=%d stuNoCorr=%d stuCorrOther=%d", tmCnt, ncCnt, cUncorrectedCnt)
	}

	// 2. Both auto-draft paper AND incomplete placeholder questions MUST be deleted (zero leaked incomplete questions)!
	var remPapers, remQuestions int
	_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM papers WHERE id = 'p-autodraft-del'`).Scan(&remPapers)
	_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM questions WHERE id IN ('q-auto-inc-1', 'q-auto-inc-2')`).Scan(&remQuestions)
	if remPapers != 0 || remQuestions != 0 {
		t.Fatalf("auto-draft paper (%d) or incomplete placeholder questions (%d) leaked!", remPapers, remQuestions)
	}

	// 3. Retained corrected student mistake MUST have FKs cleared, analysis_latex='', aiReview scrubbed, and correction image intact!
	var qrID, pqID, qID *string
	var histText, analText, corrText string
	if err := f.pg.Pool.QueryRow(ctx,
		`SELECT question_result_id, paper_question_id, question_id, history_result_ids::text, analysis_latex, corrections::text FROM mistakes WHERE id = $1`,
		mCorrQ1ID,
	).Scan(&qrID, &pqID, &qID, &histText, &analText, &corrText); err != nil {
		t.Fatalf("retained corrected mistake missing: %v", err)
	}
	if qrID != nil || pqID != nil || qID != nil || histText != "[]" || analText != "" {
		t.Fatalf("expected nulled FKs, empty history & analysis on retained mistake, got qr=%v pq=%v q=%v hist=%s anal=%q",
			qrID, pqID, qID, histText, analText)
	}
	for _, secret := range []string{"HIDDEN_BATCH_ANAL_SECRET", "HIDDEN_AI_SUMMARY_7", "HIDDEN_POINT_7", `"verdict":"correct"`, `"verdict": "correct"`, `"suggestMastered":true`, `"suggestMastered": true`, "antiOracle"} {
		if strings.Contains(corrText, secret) {
			t.Fatalf("retained mistake DB corrections leaked %q: %s", secret, corrText)
		}
	}
	afterViews := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cCorr, nil))
	if len(afterViews) != 1 || afterViews[0].ID != mCorrQ1ID || len(afterViews[0].Corrections) != 1 {
		t.Fatalf("expected 1 retained corrected mistake visible to student, got %+v", afterViews)
	}
	imgRec := f.doJSON(http.MethodGet, "/api/student/mistakes/"+mCorrQ1ID+"/corrections/0/image", nil, cCorr, nil)
	if imgRec.Code != http.StatusOK || !bytes.Equal(imgRec.Body.Bytes(), tinyJPG) {
		t.Fatalf("student handwritten correction image lost after assignment delete: code=%d len=%d", imgRec.Code, imgRec.Body.Len())
	}

	// 4. Retired teacher/draft figure & slice keys MUST be removed from storage!
	for _, retiredKey := range []string{"figs/draft-q1.jpg", "figs/tm-crop1.jpg", "slices/qr-nc-1.jpg", "slices/qr-c-1.jpg"} {
		if _, gErr := f.store.Get(ctx, retiredKey, 1024); !errors.Is(gErr, storage.ErrNotFound) {
			t.Fatalf("expected retired storage key %q deleted, got err=%v", retiredKey, gErr)
		}
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_FeedbackMask_PruneImgProtect_PlaceholderGate_WithdrawnBilling_And_SolveDefaultPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	now := time.Date(2027, 1, 2, 11, 0, 0, 0, time.UTC)
	f.setClock(now)

	f.seedUser("t-w4", "teacher_w4", "teacher", "TeacherW4!2027", false)
	f.seedUser("s-w4", "student_w4", "student", "StudentW4!2027", false)
	f.mustExec(`UPDATE users SET prefs = '{"defaultSolveBeforeGrade":false}'::jsonb WHERE id = 't-w4'`)
	cT := f.loginAs("teacher_w4", "TeacherW4!2027")
	cS := f.loginAs("student_w4", "StudentW4!2027")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "终态门禁综合班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS, nil)

	// --- Item 9 (0822-P2-1a): Formal paper with missing-answer slot defaults solveBeforeGrade=true ---
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, rubric, parts, created_at, updated_at) VALUES
		('q-no-truth', 't-w4', 'verified', '数学', 'written', 10, '无答案正式题干', '', '', 'none', '[]'::jsonb, '[]'::jsonb, $1, $1),
		('q-warn-top', 't-w4', 'verified', '数学', 'written', 10, '冲突告警题干', 'WARN_ANS_81', '解析\n[多窗口答案冲突待核]', 'teacher', '[{"id":"r1","step":"WARN_RUB_81","points":10}]'::jsonb, '[]'::jsonb, $1, $1),
		('q-warn-prt', 't-w4', 'verified', '数学', 'written', 10, '未验算复合题干', 'WARN_ANS_82', '顶层解析82', 'official', '[]'::jsonb,
		 '[{"id":"p1","partNo":"(1)","stemLatex":"求角","maxScore":10,"answerLatex":"WARN_PANS_82","analysisLatex":"推导[几何定锚未经数值沙箱验证]","rubric":[{"id":"pr","step":"WARN_PRUB_82","points":10}]}]'::jsonb, $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at) VALUES
		('p-missing-ans', 't-w4', '无答案正式卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":10}]'::jsonb, 'done', 'upload', $1, $1),
		('p-full-ans',    't-w4', '有答案正式卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":10}]'::jsonb, 'done', 'upload', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		('pi-miss-1', 'p-missing-ans', 'q-no-truth', 't-w4', 0, '1', 10, $1, $1),
		('pi-full-1', 'p-full-ans',    'q-warn-top', 't-w4', 0, '1', 10, $1, $1),
		('pi-full-2', 'p-full-ans',    'q-warn-prt', 't-w4', 1, '2', 10, $1, $1)
	`, now)

	asgnNoAns := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "绑定无答案正式卷作业", "paperId": "p-missing-ans",
	}, cT, nil))
	var solveMissing, solveFull bool
	_ = f.pg.Pool.QueryRow(ctx, `SELECT solve_before_grade FROM batches WHERE id = $1`, asgnNoAns.BatchID).Scan(&solveMissing)
	asgnFull := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "绑定有答案正式卷作业", "paperId": "p-full-ans", "showAnswers": true,
	}, cT, nil))
	_ = f.pg.Pool.QueryRow(ctx, `SELECT solve_before_grade FROM batches WHERE id = $1`, asgnFull.BatchID).Scan(&solveFull)
	if !solveMissing || solveFull {
		t.Fatalf("solveBeforeGrade default mismatch: missingTruthPaper=%v (want true), fullTruthPaper=%v (want false)", solveMissing, solveFull)
	}

	// --- Item 7B (0423-P2-1b): Placeholder question_no MUST block return with 409 Conflict ---
	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, created_at, updated_at)
		VALUES ('sub-w4', $1, 's-w4', 'student_w4', '[]'::jsonb, 1, 'done', 4, 20, 0, $2, $2)`, asgnFull.BatchID, now)
	f.mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at)
		VALUES ('as-w4', $1, 's-w4', 'sub-w4', 'graded', $2, $2)`, asgnFull.ID, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex, comment, step_scores, part_results, error_tag, answer_slice_key, updated_at) VALUES
		('qr-w4-1', 'sub-w4', 'pi-full-1', 'pi-full-1', 'q-warn-top', 0, '未识别题号', 1, '[1]'::jsonb, 120, 'partial', 4, 10, 'ok', 'x=1', 'DRAFT_INTERNAL_COMMENT_1', '[{"step":"s1","score":4,"maxScore":10,"note":"DRAFT_STEP_1"}]'::jsonb, '[{"partNo":"(1)","score":4,"maxScore":10,"comment":"DRAFT_PART_1"}]'::jsonb, 'calculation', 'slices/w4-1.jpg', $1),
		('qr-w4-2', 'sub-w4', 'pi-full-2', 'pi-full-2', 'q-warn-prt', 1, '2',          1, '[1]'::jsonb, 240, 'wrong',   0, 10, 'ok', '30',  'SETTLED_COMMENT_2',        '[]'::jsonb, '[]'::jsonb, 'concept', NULL, $1)
	`, now)

	retPlaceholder := f.doJSON(http.MethodPost, "/api/assignments/"+asgnFull.ID+"/return", nil, cT, nil)
	if retPlaceholder.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict when returning placeholder question_no, got %d %s", retPlaceholder.Code, retPlaceholder.Body.String())
	}

	// Fix question_no to '1' and return -> Item 4 (0024-P0-1c) suppresses warning-tagged analysis on write & read!
	f.mustExec(`UPDATE question_results SET question_no = '1' WHERE id = 'qr-w4-1'`)
	if r := f.doJSON(http.MethodPost, "/api/assignments/"+asgnFull.ID+"/return", nil, cT, nil); r.Code != http.StatusOK {
		t.Fatalf("return after fixing placeholder qno: %d %s", r.Code, r.Body.String())
	}
	var nonEmptyAnalCnt int
	_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = 's-w4' AND analysis_latex <> ''`).Scan(&nonEmptyAnalCnt)
	if nonEmptyAnalCnt != 0 {
		t.Fatalf("expected 0 persisted analysis_latex for warning-tagged questions, got %d", nonEmptyAnalCnt)
	}
	for _, ep := range []struct {
		path   string
		cookie *http.Cookie
	}{
		{"/api/student/assignments/" + asgnFull.ID, cS},
		{"/api/student/mistakes", cS},
		{"/api/classes/" + cls.ID + "/students/s-w4/mistakes", cT},
	} {
		rr := f.doJSON(http.MethodGet, ep.path, nil, ep.cookie, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("GET %s: %d %s", ep.path, rr.Code, rr.Body.String())
		}
		for _, secret := range []string{"冲突待核", "未经数值沙箱验证", "顶层解析82"} {
			if strings.Contains(rr.Body.String(), secret) {
				t.Fatalf("GET %s leaked warned analysis %q: %s", ep.path, secret, rr.Body.String())
			}
		}
		if ep.cookie == cS {
			for _, ansSec := range []string{"WARN_ANS_81", "WARN_RUB_81", "WARN_ANS_82", "WARN_PANS_82", "WARN_PRUB_82"} {
				if strings.Contains(rr.Body.String(), ansSec) {
					t.Fatalf("student GET %s leaked warned answer/rubric %q: %s", ep.path, ansSec, rr.Body.String())
				}
			}
		}
	}

	// --- Item 2 (0822-P0-2b) & Item 6 (0024-P2-1b): Unsettled result & grading_anomalies masking/filtering ---
	f.mustExec(`UPDATE question_results SET status = 'regrading' WHERE id = 'qr-w4-1'`)
	detUnsettled := decodeRec[classroom.StudentAssignmentDetailView](t, f.doJSON(http.MethodGet, "/api/student/assignments/"+asgnFull.ID, nil, cS, nil))
	if detUnsettled.Feedback == nil || detUnsettled.Feedback.TotalScore != nil {
		t.Fatalf("expected nil TotalScore when a result is unsettled, got %+v", detUnsettled.Feedback)
	}
	r1 := detUnsettled.Feedback.Results[0]
	if r1.Verdict != "review" || r1.Score != nil || r1.Comment != "" || string(r1.StepScores) != "[]" ||
		string(r1.PartResults) != "[]" || r1.ErrorTag != nil || r1.AnswerSliceURL != nil {
		t.Fatalf("unsettled result leaked draft score/comment/steps/slice: %+v", r1)
	}

	// Restore qr-w4-1 to ok, then set grading_anomalies on sub-w4 -> Feedback.TotalScore nil AND excluded from class_mistakes & student history!
	f.mustExec(`UPDATE question_results SET status = 'ok' WHERE id = 'qr-w4-1'`)
	f.mustExec(`UPDATE submissions SET grading_anomalies = '[{"kind":"duplicate_question_no","questionNo":"1"}]'::jsonb WHERE id = 'sub-w4'`)
	detAnom := decodeRec[classroom.StudentAssignmentDetailView](t, f.doJSON(http.MethodGet, "/api/student/assignments/"+asgnFull.ID, nil, cS, nil))
	if detAnom.Feedback == nil || detAnom.Feedback.TotalScore != nil {
		t.Fatalf("expected nil TotalScore when grading_anomalies active, got %+v", detAnom.Feedback)
	}
	clsAnom := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON(http.MethodGet, "/api/classes/"+cls.ID+"/students/s-w4/mistakes", nil, cT, nil))
	if len(clsAnom.Items) != 0 {
		t.Fatalf("expected 0 class_mistakes items while submission has grading_anomalies, got %+v", clsAnom.Items)
	}
	stuAnom := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil))
	if len(stuAnom) != 0 {
		t.Fatalf("expected 0 student mistakes while linked submission has grading_anomalies and no corrections, got %+v", stuAnom)
	}
	f.mustExec(`UPDATE submissions SET grading_anomalies = '[]'::jsonb WHERE id = 'sub-w4'`)

	// --- Item 7A (0423-P1-2c): Re-return after overriding wrong->correct MUST protect student handwritten correction image & scrub aiReview when showAnswers=false ---
	f.mustExec(`UPDATE batches SET show_answers = false WHERE id = $1`, asgnFull.BatchID)
	var mPruneID string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT id FROM mistakes WHERE owner_id = 's-w4' AND question_result_id = 'qr-w4-2'`).Scan(&mPruneID)
	addPruneCorr := f.doJSON(http.MethodPost, "/api/student/mistakes/"+mPruneID+"/corrections", map[string]any{
		"answer": "订正几何题",
		"image":  map[string]any{"mime": "image/jpeg", "data": base64.StdEncoding.EncodeToString(tinyJPG)},
	}, cS, nil)
	if addPruneCorr.Code != http.StatusCreated {
		t.Fatalf("upload correction image before re-return: %d %s", addPruneCorr.Code, addPruneCorr.Body.String())
	}
	f.mustExec(`
		UPDATE mistakes
		SET analysis_latex = 'PRUNE_SECRET_ANAL',
		    corrections = jsonb_set(corrections, '{0,aiReview}', '{"verdict":"correct","summary":"PRUNE_SECRET_SUM","missingPoints":["PRUNE_PT"],"suggestMastered":true}'::jsonb)
		WHERE id = $1`, mPruneID)
	f.mustExec(`UPDATE question_results SET verdict = 'correct', score = 10 WHERE id = 'qr-w4-2'`)
	if r := f.doJSON(http.MethodPost, "/api/assignments/"+asgnFull.ID+"/return", map[string]any{"studentIds": []string{"s-w4"}}, cT, nil); r.Code != http.StatusOK {
		t.Fatalf("re-return assignment: %d %s", r.Code, r.Body.String())
	}
	pruneImgRec := f.doJSON(http.MethodGet, "/api/student/mistakes/"+mPruneID+"/corrections/0/image", nil, cS, nil)
	if pruneImgRec.Code != http.StatusOK || !bytes.Equal(pruneImgRec.Body.Bytes(), tinyJPG) {
		t.Fatalf("handwritten correction image deleted on re-return prune! code=%d", pruneImgRec.Code)
	}
	var pQR, pPQ *string
	var pHist, pAnal, pCorrs string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT question_result_id, paper_question_id, history_result_ids::text, analysis_latex, corrections::text FROM mistakes WHERE id = $1`, mPruneID).
		Scan(&pQR, &pPQ, &pHist, &pAnal, &pCorrs)
	if pQR != nil || pPQ != nil || pHist != "[]" || pAnal != "" ||
		strings.Contains(pCorrs, "PRUNE_SECRET_SUM") || strings.Contains(pCorrs, `"verdict":"correct"`) || strings.Contains(pCorrs, `"verdict": "correct"`) {
		t.Fatalf("pruneCorrectAttempt failed FK unlink or aiReview scrub: qr=%v pq=%v hist=%s anal=%q corrs=%s", pQR, pPQ, pHist, pAnal, pCorrs)
	}

	// --- Item 8 (0822-P1-2b): Withdrawn student MUST NOT use or bill former teacher's private provider ---
	privKey, _ := f.box.Seal("sk-teacher-private-w4", "prov-priv-w4")
	f.mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, encrypted_key, shared, input_cost, output_cost, created_at)
		VALUES ('prov-priv-w4', 't-w4', '原教师私有Key', 'openai-completions', 'https://api.example.com/v1', 'priv-teacher-model', 'off', $1, false, 5.0, 15.0, $2)`, privKey, now)
	var usedModels []string
	httpx.ClassroomService(f.srv).SetStudentHintHooks(f.box, nil, func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		usedModels = append(usedModels, req.Config.Model)
		return &agent.RunResult{
			Data: map[string]any{"hint": "先检查已知条件与所求量的几何关系。"},
			Meta: agent.AIMeta{InputTokens: 100, OutputTokens: 50, CostUsd: 0.02, Model: req.Config.Model},
		}, nil
	}, &classroom.StudentAIBudgetConfig{
		GlobalDailyRequests: 20, GlobalDailyBudgetUSD: 5, StudentDailyRequests: 10, StudentDailyBudgetUSD: 2,
		UnenrolledEnabled: true, UnenrolledDailyRequests: 5, UnenrolledDailyUSD: 1,
	})

	// Withdraw student from class! mPruneID still retains question_id='q-warn-prt' owned by 't-w4'.
	if leaveRec := f.doJSON(http.MethodDelete, "/api/student/classes/"+cls.ID, nil, cS, nil); leaveRec.Code != http.StatusOK {
		t.Fatalf("leave class: %d %s", leaveRec.Code, leaveRec.Body.String())
	}
	// With only former teacher's private provider in DB -> MUST return 503 (never open prov-priv-w4)!
	hintBlocked := f.doJSON(http.MethodPost, "/api/student/mistakes/"+mPruneID+"/hint", map[string]any{"step": 1}, cS, nil)
	if hintBlocked.Code != http.StatusServiceUnavailable || len(usedModels) != 0 {
		t.Fatalf("withdrawn student stole former teacher's private provider! code=%d models=%v body=%s",
			hintBlocked.Code, usedModels, hintBlocked.Body.String())
	}

	// Add an admin shared provider -> hint succeeds using shared provider & 0 usage billed to former teacher t-w4!
	f.seedUser("adm-w4", "admin_w4", "admin", "AdminW4!2027", false)
	sharedKey, _ := f.box.Seal("sk-shared-w4", "prov-shared-w4")
	f.mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, encrypted_key, shared, input_cost, output_cost, created_at)
		VALUES ('prov-shared-w4', 'adm-w4', '公共共享Key', 'openai-completions', 'https://api.example.com/v1', 'shared-public-model', 'off', $1, true, 1.0, 2.0, $2)`, sharedKey, now)
	hintShared := f.doJSON(http.MethodPost, "/api/student/mistakes/"+mPruneID+"/hint", map[string]any{"step": 1}, cS, nil)
	if hintShared.Code != http.StatusOK || len(usedModels) != 1 || usedModels[0] != "shared-public-model" {
		t.Fatalf("expected shared-public-model for withdrawn student, got code=%d models=%v body=%s",
			hintShared.Code, usedModels, hintShared.Body.String())
	}
	var teacherEvents int
	_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id = 't-w4'`).Scan(&teacherEvents)
	if teacherEvents != 0 {
		t.Fatalf("former teacher t-w4 was billed %d ai_usage_events after student withdrawal!", teacherEvents)
	}
	var checkJSON map[string]any
	if err := json.Unmarshal(hintShared.Body.Bytes(), &checkJSON); err != nil {
		t.Fatal(err)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestPatchAssignmentShowAnswersSyncsReturnedStudentMistakesPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	f.seedUser("t-sa", "teacher_sa", "teacher", "TeacherSA!2027", false)
	f.seedUser("s-sa", "student_sa", "student", "StudentSA!2027", false)
	cT := f.loginAs("teacher_sa", "TeacherSA!2027")
	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "八年级二班"}, cT, nil))
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mem-sa', $1, 's-sa', $2)`, cls.ID, now)

	f.mustExec(`
		INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		VALUES ('p-sa', 't-sa', '周末测验', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'library', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, created_at, updated_at)
		VALUES
		  ('q-sa-ver', 't-sa', 'verified',  '数学', 'written', 5, '解方程 $x+2=5$', '$x=3$', 'VERIFIED_PUBLIC_ANA_SA', 'teacher', $1, $1),
		  ('q-sa-unv', 't-sa', 'candidate', '数学', 'written', 5, '解方程 $x-1=4$', '$x=5$', 'UNVERIFIED_AI_ANA_SA',   'ai_generated', $1, $1)
	`, now)
	f.mustExec(`
		INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES
		  ('pi-sa-1', 'p-sa', 'q-sa-ver', 't-sa', 0, '1', 5, $1, $1),
		  ('pi-sa-2', 'p-sa', 'q-sa-unv', 't-sa', 1, '2', 5, $1, $1)
	`, now)

	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId":     cls.ID,
		"title":       "作业先关后开答案",
		"paperId":     "p-sa",
		"showAnswers": false,
	}, cT, nil))
	f.mustExec(`
		INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, total_score, max_score, needs_review_count, created_at, updated_at)
		VALUES ('sub-sa', $1, 's-sa', '学生甲', '[]'::jsonb, 'done', 0, 10, 0, $2, $2)
	`, asgn.BatchID, now)
	f.mustExec(`
		INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at)
		VALUES ('asub-sa', $1, 's-sa', 'sub-sa', 'graded', $2, $2)
	`, asgn.ID, now)
	f.mustExec(`
		INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES
		  ('qr-sa-1', 'sub-sa', 'pi-sa-1', 'pi-sa-1', 'q-sa-ver', 0, '1', 'wrong', 0, 5, 'ok', '1', $1),
		  ('qr-sa-2', 'sub-sa', 'pi-sa-2', 'pi-sa-2', 'q-sa-unv', 1, '2', 'wrong', 0, 5, 'ok', '2', $1)
	`, now)

	// Return while showAnswers=false -> student mistakes created with analysis_latex == ""
	retRec := f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/return", nil, cT, nil)
	if retRec.Code != http.StatusOK {
		t.Fatalf("return assignment: %d %s", retRec.Code, retRec.Body.String())
	}
	readAna := func(qid string) string {
		t.Helper()
		var ana string
		if err := f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE owner_id = 's-sa' AND question_id = $1`, qid).Scan(&ana); err != nil {
			t.Fatalf("query student mistake (%s): %v", qid, err)
		}
		return ana
	}
	if got := readAna("q-sa-ver"); got != "" {
		t.Fatalf("expected empty analysis_latex when returned with showAnswers=false, got %q", got)
	}

	// Toggle showAnswers: false -> true via PATCH /api/assignments/{id}: verified backfills, unverified stays empty!
	openRec := f.doJSON(http.MethodPatch, "/api/assignments/"+asgn.ID, map[string]any{"showAnswers": true}, cT, nil)
	if openRec.Code != http.StatusOK {
		t.Fatalf("patch showAnswers=true: %d %s", openRec.Code, openRec.Body.String())
	}
	if got := readAna("q-sa-ver"); got != "VERIFIED_PUBLIC_ANA_SA" {
		t.Fatalf("expected verified analysis backfilled on showAnswers=true, got %q", got)
	}
	if got := readAna("q-sa-unv"); got != "" {
		t.Fatalf("unverified AI analysis leaked into student mistakes on showAnswers=true: %q", got)
	}

	// Toggle showAnswers: true -> false via PATCH /api/assignments/{id}: persisted analysis_latex MUST be cleared!
	closeRec := f.doJSON(http.MethodPatch, "/api/assignments/"+asgn.ID, map[string]any{"showAnswers": false}, cT, nil)
	if closeRec.Code != http.StatusOK {
		t.Fatalf("patch showAnswers=false: %d %s", closeRec.Code, closeRec.Body.String())
	}
	if got := readAna("q-sa-ver"); got != "" {
		t.Fatalf("expected persisted analysis_latex scrubbed when showAnswers toggled back to false, got %q", got)
	}
}
