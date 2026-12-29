package classroom_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

// @regression HB-REG-REAL-E2E-20261229
func TestDuplicateAssignmentGradeRollbackAndConfirmation(t *testing.T) {
	f := newClassroomFixture(t, false)
	f.seedUser("gate-t", "gate_teacher", "teacher", "GradeTeacher2026!", false)
	teacher := f.loginAs("gate_teacher", "GradeTeacher2026!")
	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "重复卷班"}, teacher, nil))
	assignment := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments",
		map[string]any{"classId": cls.ID, "title": "课后练习"}, teacher, nil))
	for _, id := range []string{"student_a", "student_b"} {
		f.seedUser(id, id, "student", "GradeStudent2026!", false)
		student := f.loginAs(id, "GradeStudent2026!")
		f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, student, nil)
		rec := f.doMultipart("/api/student/assignments/"+assignment.ID+"/submit", map[string]any{},
			[]multipartFileSpec{{Field: "files", Filename: id + ".jpg", Mime: "image/jpeg", Data: tinyJPG}}, student)
		if rec.Code != http.StatusCreated || strings.Contains(rec.Body.String(), "sha256") {
			t.Fatalf("student submit: %d %s", rec.Code, rec.Body)
		}
	}
	path := "/api/assignments/" + assignment.ID + "/grade"
	rec := f.doJSON(http.MethodPost, path, nil, teacher, nil)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "student_a") || !strings.Contains(rec.Body.String(), "student_b") {
		t.Fatalf("grade without confirmation: %d %s", rec.Code, rec.Body)
	}
	var pending int
	if err := f.pg.Pool.QueryRow(t.Context(), `SELECT count(*) FROM assignment_submissions
		WHERE assignment_id=$1 AND submission_id IS NULL AND state='submitted'`, assignment.ID).Scan(&pending); err != nil || pending != 2 {
		t.Fatalf("rollback failed: pending=%d err=%v", pending, err)
	}
	confirmed := decodeRec[classroom.GradeAssignmentResult](t, f.doJSON(http.MethodPost, path+"?allowDuplicates=true", nil, teacher, nil))
	if len(confirmed.QueuedIDs) != 2 {
		t.Fatalf("confirmed retry: %+v", confirmed)
	}
	// One confirmed batch consumes one of the teacher's 12 slots, even for two students.
	for range 11 {
		if err := f.srv.TakeAILimit("gate-t"); err != nil {
			t.Fatal(err)
		}
	}
	if f.srv.CheckAILimit("gate-t") == nil {
		t.Fatal("confirmed batch did not consume its slot")
	}
	rec = f.doJSON(http.MethodPost, path, map[string]any{"studentIds": confirmed.QueuedIDs}, teacher, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("already queued submissions must not consume quota: %d %s", rec.Code, rec.Body)
	}
	again := decodeRec[classroom.GradeAssignmentResult](t, rec)
	if len(again.QueuedIDs) != 0 || len(again.Skipped) != 2 {
		t.Fatalf("expected already queued students to be skipped: %+v", again)
	}
}
