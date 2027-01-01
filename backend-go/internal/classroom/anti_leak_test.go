package classroom_test

import (
	"context"
	"encoding/base64"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/assets"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

func TestAntiLeakAndAuthorizationMatrix_PG16(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()

	f.seedUser("admin-1", "admin_main", "admin", "AdminPass!2026", false)
	f.seedUser("teacher-1", "teacher_one", "teacher", "Teacher1!2026", false)
	f.seedUser("teacher-2", "teacher_two", "teacher", "Teacher2!2026", false)
	f.seedUser("stu-a", "student_a", "student", "StudentA!2026", false)
	f.seedUser("stu-b", "student_b", "student", "StudentB!2026", false)
	f.seedUser("stu-out", "student_out", "student", "StudentOut!2026", false)

	cAdmin := f.loginAs("admin_main", "AdminPass!2026")
	cT1 := f.loginAs("teacher_one", "Teacher1!2026")
	cT2 := f.loginAs("teacher_two", "Teacher2!2026")
	cStuA := f.loginAs("student_a", "StudentA!2026")
	cStuB := f.loginAs("student_b", "StudentB!2026")
	cOut := f.loginAs("student_out", "StudentOut!2026")

	// Create classes: T1 owns clsA1 & clsA2; T2 owns clsT2.
	clsA1 := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "高二1班"}, cT1, nil))
	clsA2 := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "高二2班"}, cT1, nil))
	clsT2 := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "二师实验班"}, cT2, nil))

	// Student A joins clsA1, clsA2, and clsT2; Student B joins clsA1; Outsider joins clsA2.
	for _, code := range []string{clsA1.Code, clsA2.Code, clsT2.Code} {
		if r := f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": code}, cStuA, nil); r.Code != http.StatusOK {
			t.Fatalf("stuA join %s: %d %s", code, r.Code, r.Body.String())
		}
	}
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": clsA1.Code}, cStuB, nil)
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": clsA2.Code}, cOut, nil)

	// Seed a formal paper + pool question with standard answer, analysis, rubric, parts, and figure for T1.
	figKey := "figures/q1-stem.png"
	if err := f.store.Put(ctx, figKey, tinyPNG); err != nil {
		t.Fatalf("store figure: %v", err)
	}
	now := time.Now().UTC()
	_, err := f.pg.Pool.Exec(ctx, `
		INSERT INTO questions (
			id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			parts, answer_latex, analysis_latex, answer_source, figure_image_key, figure_mode,
			rubric, created_at, updated_at
		) VALUES (
			'pool-q1', 'teacher-1', 'verified', '数学', 'written', 10, '求函数 $f(x)=x^2-4x$ 极值',
			'[{"id":"p1","partNo":"(1)","stemLatex":"求导","maxScore":5,"answerLatex":"2x-4","analysisLatex":"幂函数求导","rubric":[{"id":"rp1","step":"导数","points":5}]}]'::jsonb,
			'极小值 $-4$', '配方法得 $(x-2)^2-4$', 'official', $1, 'image',
			'[{"id":"s1","step":"配方","points":5},{"id":"s2","step":"极值","points":5}]'::jsonb, $2, $2
		)`, figKey, now)
	if err != nil {
		t.Fatalf("seed pool question: %v", err)
	}
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('paper-1', 'teacher-1', '周测标准卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":50}]'::jsonb, 'done', 'library', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pq-1', 'paper-1', 'pool-q1', 'teacher-1', 0, '1', 10, $1, $1)`, now)

	// Create assignment in clsA1 with showAnswers = false and 1 attachment.
	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doMultipart("/api/assignments", map[string]any{
		"classId":     clsA1.ID,
		"title":       "防泄题专测作业",
		"paperId":     "paper-1",
		"showAnswers": false,
	}, []multipartFileSpec{{Field: "attachments", Filename: "guide.png", Mime: "image/png", Data: tinyPNG}}, cT1))

	// Student A submits 1 image; teacher grades; simulate worker completion (state='graded', sub.status='done', page rendered).
	subRec := f.doMultipart("/api/student/assignments/"+asgn.ID+"/submit", map[string]any{"note": "已交"}, []multipartFileSpec{
		{Field: "files", Filename: "ans.jpg", Mime: "image/jpeg", Data: tinyJPG},
	}, cStuA)
	if subRec.Code != http.StatusCreated {
		t.Fatalf("stuA submit: %d %s", subRec.Code, subRec.Body.String())
	}
	gradeRec := f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/grade", nil, cT1, nil)
	if gradeRec.Code != http.StatusOK {
		t.Fatalf("grade: %d %s", gradeRec.Code, gradeRec.Body.String())
	}

	var subID string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 'stu-a'`, asgn.ID).Scan(&subID); err != nil {
		t.Fatalf("scan subID: %v", err)
	}
	pageKey := assets.PageKey("submission", subID, 1, "preview")
	_ = f.store.Put(ctx, pageKey, tinyJPG)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 4, max_score = 10, needs_review_count = 0 WHERE id = $1`, subID)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1 AND student_id = 'stu-a'`, asgn.ID)
	f.mustExec(`INSERT INTO question_results (
			id, submission_id, paper_question_id, question_id, paper_item_id, order_index, question_no,
			page, pages, anchor_y, verdict, score, max_score, status, student_answer_latex, comment,
			step_scores, part_results, error_tag, updated_at
		) VALUES (
			'qr-a1', $1, 'pq-1', 'pool-q1', 'pq-1', 0, '1',
			1, '[1]'::jsonb, 320, 'partial', 4, 10, 'ok', '极小值 4', '配方符号错',
			'[{"stepId":"s1","step":"配方","score":4,"maxScore":5,"note":"常数项符号错"},{"stepId":"s2","step":"极值","score":0,"maxScore":5,"note":"结论错"}]'::jsonb,
			'[{"partId":"p1","no":"(1)","score":4,"maxScore":5,"verdict":"partial","stepScores":[{"stepId":"rp1","step":"导数","score":4,"maxScore":5,"note":"漏写常数"}]}]'::jsonb,
			'calculation', now()
		)`, subID)

	// ── REDLINE 1A: Unreturned (state='graded', batch.published=false) ──
	listBefore := decodeRec[[]classroom.StudentAssignmentListItem](t, f.doJSON(http.MethodGet, "/api/student/assignments", nil, cStuA, nil))
	if len(listBefore) != 1 || listBefore[0].TotalScore != nil || listBefore[0].ReturnedAt != nil || listBefore[0].TeacherNote != nil {
		t.Fatalf("unreturned list leaked score/note: %+v", listBefore)
	}
	detBefore := decodeRec[classroom.StudentAssignmentDetailView](t, f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn.ID, nil, cStuA, nil))
	if detBefore.Feedback != nil {
		t.Fatalf("expected feedback == nil before return, got %+v", detBefore.Feedback)
	}
	for _, ep := range []struct {
		method, url string
		want        int
	}{
		{http.MethodGet, "/api/student/assignments/" + asgn.ID + "/results/qr-a1/figure", http.StatusForbidden},
		{http.MethodHead, "/api/student/assignments/" + asgn.ID + "/results/qr-a1/figure", http.StatusForbidden},
		{http.MethodGet, "/api/student/assignments/" + asgn.ID + "/pages/1", http.StatusForbidden},
		{http.MethodHead, "/api/student/assignments/" + asgn.ID + "/pages/1", http.StatusForbidden},
		{http.MethodGet, "/api/student/assignments/" + asgn.ID + "/export.pdf?mode=detailed", http.StatusConflict},
	} {
		if r := f.doJSON(ep.method, ep.url, nil, cStuA, nil); r.Code != ep.want {
			t.Fatalf("unreturned %s %s expected %d, got %d %s", ep.method, ep.url, ep.want, r.Code, r.Body.String())
		}
	}

	// ── Return assignment while showAnswers == false ──
	retRec := f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/return", map[string]any{"teacherNote": "请订正第1题"}, cT1, nil)
	if retRec.Code != http.StatusOK {
		t.Fatalf("return assignment: %d %s", retRec.Code, retRec.Body.String())
	}

	// ── REDLINE 2: showAnswers == false strictly strips answers, analysis, rubric, stepScores & downgrades PDF to compact ──
	var dbStuMistakeID, dbStuAnalysis string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT id, analysis_latex FROM mistakes WHERE owner_id = 'stu-a' AND question_result_id = 'qr-a1'`).Scan(&dbStuMistakeID, &dbStuAnalysis); err != nil {
		t.Fatalf("query student mistake: %v", err)
	}
	if dbStuAnalysis != "" {
		t.Fatalf("DB student mistake leaked analysis_latex when showAnswers=false: %q", dbStuAnalysis)
	}

	f.mustExec(`UPDATE questions SET structured_options='[{"key":"A","contentLatex":"option","figureImageKey":"private/opt"}]',
 parts=jsonb_set(parts, '{0}', (parts->0) || '{"figureImageKey":"private/part",
 "structuredOptions":[{"key":"B","contentLatex":"配图","figureImageKey":"private/nested"}]}'::jsonb) WHERE id='pool-q1'`)
	readReturned := func() classroom.StudentAssignmentDetailView {
		rec := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn.ID, nil, cStuA, nil)
		if strings.Contains(rec.Body.String(), "private/") || !strings.Contains(rec.Body.String(), "配图") || !strings.Contains(rec.Body.String(), `"option"`) {
			t.Fatalf("returned feedback figure projection: %s", rec.Body)
		}
		return decodeRec[classroom.StudentAssignmentDetailView](t, rec)
	}
	detReturned := readReturned()
	if detReturned.Feedback == nil || detReturned.Feedback.ShowAnswers || len(detReturned.Feedback.Results) != 1 {
		t.Fatalf("unexpected returned feedback: %+v", detReturned.Feedback)
	}
	fbQ1 := detReturned.Feedback.Results[0]
	if fbQ1.AnswerLatex != "" || fbQ1.AnalysisLatex != "" || string(fbQ1.Rubric) != "[]" || string(fbQ1.StepScores) != "[]" {
		t.Fatalf("showAnswers=false leaked answer/analysis/rubric/stepScores: %+v", fbQ1)
	}
	if strings.Contains(string(fbQ1.PartResults), "漏写常数") || !strings.Contains(string(fbQ1.PartResults), `"stepScores":[]`) {
		t.Fatalf("showAnswers=false leaked partResults[].stepScores: %s", string(fbQ1.PartResults))
	}
	if strings.Contains(string(fbQ1.Parts), "2x-4") || strings.Contains(string(fbQ1.Parts), "幂函数求导") {
		t.Fatalf("showAnswers=false leaked parts answerLatex/analysisLatex: %s", string(fbQ1.Parts))
	}
	if fbQ1.Score == nil || *fbQ1.Score != 4 || fbQ1.Comment != "" {
		t.Fatalf("expected score=4 and main comment masked when showAnswers=false, got %+v", fbQ1)
	}

	stuMistakes := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cStuA, nil))
	if len(stuMistakes) != 1 || stuMistakes[0].AnalysisLatex != "" || strings.Contains(string(stuMistakes[0].Parts), "2x-4") {
		t.Fatalf("GET /student/mistakes leaked analysis/parts under showAnswers=false: %+v", stuMistakes)
	}
	stuMistakeOne := decodeRec[classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes/"+dbStuMistakeID, nil, cStuA, nil))
	if stuMistakeOne.AnalysisLatex != "" {
		t.Fatalf("GET /student/mistakes/:id leaked analysisLatex: %q", stuMistakeOne.AnalysisLatex)
	}

	pdfRec := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn.ID+"/export.pdf?mode=detailed", nil, cStuA, nil)
	if pdfRec.Code != http.StatusOK || !strings.Contains(pdfRec.Header().Get("Content-Type"), "application/pdf") {
		t.Fatalf("export.pdf failed: %d %s", pdfRec.Code, pdfRec.Body.String())
	}
	calls := f.lastAnnotateMarks()
	if len(calls) != 1 || len(calls[0].Marks) != 1 || strings.Contains(calls[0].Marks[0].Text, "常数项符号错") || strings.Contains(calls[0].Marks[0].Text, "计算错误") {
		t.Fatalf("export.pdf?mode=detailed did NOT downgrade to compact when showAnswers=false: %+v", calls)
	}
	var expCompact, expDetailed *string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT export_key, export_detailed_key FROM submissions WHERE id = $1`, subID).Scan(&expCompact, &expDetailed)
	if expCompact == nil || expDetailed != nil {
		t.Fatalf("expected compact export_key set and export_detailed_key nil, got compact=%v detailed=%v", expCompact, expDetailed)
	}

	// ── REDLINE 1B: Batch unpublished after return (!batch.published) ──
	_, _ = f.pg.Pool.Exec(ctx, `UPDATE batches SET published = false WHERE id = $1`, asgn.BatchID)
	if d := decodeRec[classroom.StudentAssignmentDetailView](t, f.doJSON(http.MethodGet, "/api/student/assignments/"+asgn.ID, nil, cStuA, nil)); d.Feedback != nil {
		t.Fatalf("unpublished batch must hide feedback, got %+v", d.Feedback)
	}
	for _, tc := range []struct {
		url  string
		want int
	}{
		{"/api/student/assignments/" + asgn.ID + "/results/qr-a1/figure", http.StatusForbidden},
		{"/api/student/assignments/" + asgn.ID + "/pages/1", http.StatusForbidden},
		{"/api/student/assignments/" + asgn.ID + "/export.pdf", http.StatusConflict},
	} {
		if r := f.doJSON(http.MethodGet, tc.url, nil, cStuA, nil); r.Code != tc.want {
			t.Fatalf("unpublished %s expected %d, got %d", tc.url, tc.want, r.Code)
		}
	}
	if ms := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cStuA, nil)); len(ms) != 0 {
		t.Fatalf("unpublished batch without student corrections must hide mistake on GET /api/student/mistakes, got %+v", ms)
	}

	// Re-publish and enable showAnswers = true -> answers & detailed PDF unlock cleanly!
	_, _ = f.pg.Pool.Exec(ctx, `UPDATE batches SET published = true WHERE id = $1`, asgn.BatchID)
	f.doJSON(http.MethodPatch, "/api/assignments/"+asgn.ID, map[string]any{"showAnswers": true}, cT1, nil)
	detShown := readReturned()
	if detShown.Feedback.Results[0].AnswerLatex == "" || detShown.Feedback.Results[0].AnalysisLatex == "" || detShown.Feedback.Results[0].Comment != "配方符号错" || string(detShown.Feedback.Results[0].StepScores) == "[]" {
		t.Fatalf("showAnswers=true should reveal answer/analysis/comment/stepScores: %+v", detShown.Feedback.Results[0])
	}

	// Add photo correction for Student A so we can test cross-student correction image isolation.
	corrRec := f.doJSON(http.MethodPost, "/api/student/mistakes/"+dbStuMistakeID+"/corrections", map[string]any{
		"answer": "重算得极小值 -4",
		"image":  map[string]any{"mime": "image/png", "data": base64.StdEncoding.EncodeToString(tinyPNG)},
	}, cStuA, nil)
	if corrRec.Code != http.StatusCreated {
		t.Fatalf("stuA add correction: %d %s", corrRec.Code, corrRec.Body.String())
	}

	// ── REDLINE 3A: Cross-student & Outsider isolation ──
	for _, tc := range []struct {
		cookie *http.Cookie
		method string
		url    string
		body   any
		want   int
	}{
		{cStuB, http.MethodGet, "/api/student/assignments/" + asgn.ID + "/files/0", nil, http.StatusNotFound},
		{cStuB, http.MethodGet, "/api/student/assignments/" + asgn.ID + "/pages/1", nil, http.StatusNotFound},
		{cStuB, http.MethodGet, "/api/student/assignments/" + asgn.ID + "/export.pdf", nil, http.StatusNotFound},
		{cStuB, http.MethodGet, "/api/student/assignments/" + asgn.ID + "/results/qr-a1/figure", nil, http.StatusForbidden},
		{cStuB, http.MethodGet, "/api/student/mistakes/" + dbStuMistakeID, nil, http.StatusForbidden},
		{cStuB, http.MethodPatch, "/api/student/mistakes/" + dbStuMistakeID, map[string]any{"favorite": true}, http.StatusForbidden},
		{cStuB, http.MethodPost, "/api/student/mistakes/" + dbStuMistakeID + "/corrections", map[string]any{"answer": "越权"}, http.StatusForbidden},
		{cStuB, http.MethodGet, "/api/student/mistakes/" + dbStuMistakeID + "/corrections/0/image", nil, http.StatusForbidden},
		{cOut, http.MethodGet, "/api/student/assignments/" + asgn.ID, nil, http.StatusForbidden},
		{cOut, http.MethodGet, "/api/assignments/" + asgn.ID + "/attachments/0", nil, http.StatusForbidden},
	} {
		if r := f.doJSON(tc.method, tc.url, tc.body, tc.cookie, nil); r.Code != tc.want {
			t.Fatalf("%s %s want %d, got %d %s", tc.method, tc.url, tc.want, r.Code, r.Body.String())
		}
	}

	// ── REDLINE 3B: Cross-class / Cross-teacher isolation on teacher class-student mistakes + Admin compatibility ──
	// Seed extra wrong submissions for stu-a in clsA2 (same teacher T1!) and clsT2 (different teacher T2!).
	f.mustExec(`INSERT INTO batches (id, owner_id, title, class_id, published, show_answers, created_at)
		VALUES ('b-a2', 'teacher-1', '二班批次', $1, true, true, now()),
		       ('b-t2', 'teacher-2', '二师批次', $2, true, true, now())`, clsA2.ID, clsT2.ID)
	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at)
		VALUES ('sub-a2', 'b-a2', 'stu-a', 'student_a', '[]'::jsonb, 'done', now(), now()),
		       ('sub-t2', 'b-t2', 'stu-a', 'student_a', '[]'::jsonb, 'done', now(), now())`)
	f.mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ('qr-a2', 'sub-a2', 0, '9', 'wrong', 0, 5, 'ok', '二班错答', now()),
		       ('qr-t2', 'sub-t2', 0, '8', 'wrong', 0, 5, 'ok', '二师错答', now())`)

	clsA1Mistakes := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON(http.MethodGet, "/api/classes/"+clsA1.ID+"/students/stu-a/mistakes", nil, cT1, nil))
	if len(clsA1Mistakes.Items) != 1 || clsA1Mistakes.Items[0].QuestionResultID != "qr-a1" {
		t.Fatalf("P0 class isolation violated: clsA1 leaked other class results: %+v", clsA1Mistakes.Items)
	}
	if r := f.doJSON(http.MethodGet, "/api/classes/"+clsA1.ID+"/students/stu-a/mistakes/qr-a2/figure", nil, cT1, nil); r.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for cross-class result figure, got %d", r.Code)
	}
	if r := f.doJSON(http.MethodGet, "/api/classes/"+clsT2.ID+"/students/stu-a/mistakes", nil, cT1, nil); r.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-teacher class mistakes, got %d", r.Code)
	}
	adminT2View := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON(http.MethodGet, "/api/classes/"+clsT2.ID+"/students/stu-a/mistakes", nil, cAdmin, nil))
	if len(adminT2View.Items) != 1 || adminT2View.Items[0].QuestionResultID != "qr-t2" {
		t.Fatalf("admin cross-teacher view must strictly scope to clsT2: %+v", adminT2View.Items)
	}

	// ── REDLINE 3C: Leaving class revokes assignment attachment access while preserving historical personal mistakes ──
	if r := f.doJSON(http.MethodDelete, "/api/student/classes/"+clsA1.ID, nil, cStuA, nil); r.Code != http.StatusOK {
		t.Fatalf("leave class: %d %s", r.Code, r.Body.String())
	}
	if r := f.doJSON(http.MethodGet, "/api/assignments/"+asgn.ID+"/attachments/0", nil, cStuA, nil); r.Code != http.StatusForbidden {
		t.Fatalf("post-leave attachment expected 403, got %d", r.Code)
	}
	if ms := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cStuA, nil)); len(ms) != 1 {
		t.Fatalf("leaving class must NOT delete student personal mistakes, got %d", len(ms))
	}

	// ── REDLINE 3D: Role misuse 403 ──
	for _, path := range []string{"/api/classes", "/api/assignments"} {
		if r := f.doJSON(http.MethodGet, path, nil, cStuA, nil); r.Code != http.StatusForbidden {
			t.Fatalf("student GET %s expected 403, got %d", path, r.Code)
		}
	}
	for _, path := range []string{"/api/student/classes", "/api/student/assignments", "/api/student/mistakes"} {
		if r := f.doJSON(http.MethodGet, path, nil, cT1, nil); r.Code != http.StatusForbidden {
			t.Fatalf("teacher GET %s expected 403, got %d", path, r.Code)
		}
	}
}
