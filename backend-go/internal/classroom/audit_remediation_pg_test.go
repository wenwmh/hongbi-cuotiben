package classroom_test

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

// @regression HB-REG-CARBON-AUDIT-20270101
func TestStemlessAssignmentAutoSolveProxyPrefsAndAnomalyReturnGatePG(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()

	f.seedUser("admin-1", "admin_proxy", "admin", "AdminPass!2026", false)
	f.seedUser("teacher-1", "teacher_target", "teacher", "TeacherPass!2026", false)
	f.seedUser("stu-1", "stu_anom", "student", "StudentPass!2026", false)

	// Admin has defaultHighRes=false & defaultRecheckMode="off"; target teacher has defaultHighRes=true & defaultRecheckMode="smart".
	f.mustExec(`UPDATE users SET prefs = '{"defaultHighRes":false,"defaultSolveBeforeGrade":false,"defaultRecheckMode":"off"}'::jsonb WHERE id = 'admin-1'`)
	f.mustExec(`UPDATE users SET prefs = '{"defaultHighRes":true,"defaultSolveBeforeGrade":false,"defaultRecheckMode":"smart"}'::jsonb WHERE id = 'teacher-1'`)

	cAdmin := f.loginAs("admin_proxy", "AdminPass!2026")
	cTeacher := f.loginAs("teacher_target", "TeacherPass!2026")
	cStu := f.loginAs("stu_anom", "StudentPass!2026")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "初三(1)班"}, cTeacher, nil))
	if jr := f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cStu, nil); jr.Code != http.StatusOK {
		t.Fatalf("join class: %d %s", jr.Code, jr.Body.String())
	}

	// 1. P1-1: Admin creates a stemless assignment (no paperId, no referenceText, omitted highRes/solveBeforeGrade/recheckMode)
	//    on behalf of teacher-1 -> MUST auto-enable solve_before_grade=true AND honor teacher-1's high_res=true & recheck_mode='smart'!
	recCreate := f.doMultipart("/api/assignments", map[string]any{
		"classId": cls.ID,
		"title":   "周五几何拍照作业（无结构化卷）",
	}, nil, cAdmin)
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("create stemless assignment: %d %s", recCreate.Code, recCreate.Body.String())
	}
	created := decodeRec[classroom.AssignmentDetailView](t, recCreate)
	var highRes, solveBefore bool
	var recheckMode string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT high_res, solve_before_grade, recheck_mode FROM batches WHERE id = $1`, created.BatchID).
		Scan(&highRes, &solveBefore, &recheckMode); err != nil {
		t.Fatal(err)
	}
	if !solveBefore {
		t.Fatal("expected stemless online assignment to default solve_before_grade=true")
	}
	if !highRes || recheckMode != "smart" {
		t.Fatalf("expected admin proxy creation to honor target teacher prefs (high_res=true, recheck_mode=smart), got high_res=%v recheck_mode=%q", highRes, recheckMode)
	}

	// 2. P0-2: Online assignment return MUST block submissions with unresolved grading_anomalies even when all question_results are status='ok'!
	subID := uuid.NewString()
	asSubID := uuid.NewString()
	resID := uuid.NewString()
	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, total_score, max_score, needs_review_count, grading_anomalies, created_at, updated_at)
		VALUES ($1, $2, 'stu-1', 'stu_anom', '[]'::jsonb, 1, 'done', 5, 5, 0, '[{"kind":"duplicate_question_no","questionNo":"1","detail":"重复题号"}]'::jsonb, now(), now())`,
		subID, created.BatchID)
	f.mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ($1, $2, 0, '1', 1, '[1]'::jsonb, 'correct', 5, 5, 'ok', '70^\circ', '正确', now())`,
		resID, subID)
	f.mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, updated_at)
		VALUES ($1, $2, 'stu-1', $3, '[]'::jsonb, '', 1, 'graded', '', now(), now())`,
		asSubID, created.ID, subID)

	recRet := f.doJSON(http.MethodPost, "/api/assignments/"+created.ID+"/return", map[string]any{}, cTeacher, nil)
	if recRet.Code != http.StatusOK {
		t.Fatalf("return assignment HTTP status: %d %s", recRet.Code, recRet.Body.String())
	}
	retOut := decodeRec[classroom.ReturnAssignmentResult](t, recRet)
	if len(retOut.ReturnedIDs) != 0 || len(retOut.Skipped) != 1 || !strings.Contains(retOut.Skipped[0].Reason, "越界或重复题号异常") {
		t.Fatalf("expected grading_anomalies submission blocked from return, got %+v", retOut)
	}

	// Clear grading_anomalies -> return succeeds!
	f.mustExec(`UPDATE submissions SET grading_anomalies = NULL WHERE id = $1`, subID)
	recRetOK := f.doJSON(http.MethodPost, "/api/assignments/"+created.ID+"/return", map[string]any{}, cTeacher, nil)
	retOutOK := decodeRec[classroom.ReturnAssignmentResult](t, recRetOK)
	if len(retOutOK.ReturnedIDs) != 1 || retOutOK.ReturnedIDs[0] != "stu-1" {
		t.Fatalf("expected ReturnedIDs=[stu-1] after clearing grading_anomalies, got %+v", retOutOK)
	}
}
