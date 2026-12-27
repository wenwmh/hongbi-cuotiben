package classroom_test

import (
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
)

func TestAssessmentHistoryAndExportPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	f.seedUser("teacher", "teacher_history", "teacher", "TeacherPass!2026", false)
	f.seedUser("student", "student_history", "student", "StudentPass!2026", false)
	teacher := f.loginAs("teacher_history", "TeacherPass!2026")
	student := f.loginAs("student_history", "StudentPass!2026")
	f.mustExec(`INSERT INTO classes(id,owner_id,name,code,created_at) VALUES('class','teacher','一班','314159',now())`)
	f.mustExec(`INSERT INTO memberships(id,class_id,student_id,joined_at) VALUES('member','class','student',now())`)
	f.mustExec(`INSERT INTO questions(id,owner_id,stem_latex,knowledge_points,created_at,updated_at) VALUES('q','teacher','SAMESTEM','["function"]',now(),now())`)
	for _, x := range []struct {
		id, date, source string
		visible          bool
	}{
		{"a", "2025-12-31", "homework", true}, {"b", "2026-01-01", "exit_ticket", true},
		{"c", "2026-01-02", "homework", false}} {
		f.mustExec(`INSERT INTO batches(id,owner_id,class_id,title,published,created_at) VALUES($1,'teacher','class','小测',$2,now())`, "batch-"+x.id, x.visible)
		rr := f.doJSON("PATCH", "/api/batches/batch-"+x.id, map[string]any{"assessmentDate": x.date, "assessmentSource": x.source}, teacher, nil)
		if rr.Code != 200 {
			t.Fatal(rr.Code, rr.Body.String())
		}
		f.mustExec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,status,created_at,updated_at) VALUES($1,$2,'student','甲','[]','done',now(),now())`, "s-"+x.id, "batch-"+x.id)
		f.mustExec(`INSERT INTO question_results(id,submission_id,question_id,order_index,question_no,verdict,score,max_score,status,student_answer_latex,updated_at)
   VALUES($1,$2,'q',0,'1','wrong',0,5,'ok',$3,now())`, "r-"+x.id, "s-"+x.id, "answer-"+x.id)
	}
	f.mustExec(`INSERT INTO result_review_events(result_id,version,actor_id,action,verdict,score) VALUES('r-a',now(),'teacher','alternate','wrong',0)`)
	f.mustExec(`INSERT INTO mistakes(id,owner_id,question_id,question_result_id,history_result_ids,attempt_count,title,stem_latex,created_at,updated_at)
 VALUES('m','student','q','r-b','["r-a","r-b","r-c"]',3,'错题','SAMESTEM',now(),now())`)
	f.mustExec(`UPDATE questions SET knowledge_points='["new"]' WHERE id='q'`)
	base := "/api/student/mistakes"
	for _, x := range []struct {
		query string
		count int
	}{
		{"?window=midterm&from=2025-12-31&to=2026-01-02&topic=function&mastery=unmastered", 2},
		{"?window=final&from=2025-12-31&to=2026-01-01", 1},
		{"?window=custom&from=2025-10-01&to=2026-02-01&source=exit_ticket", 1},
		{"?window=quarter&from=2026-01-01&to=2026-04-01&source=homework", 0},
		{"?mastery=mastered", 0}, {"?source=all", 2}} {
		rr := f.doJSON("GET", base+x.query, nil, student, nil)
		if rr.Code != 200 || strings.Contains(rr.Body.String(), "answer-c") {
			t.Fatal(rr.Code, rr.Body.String())
		}
		items := decodeRec[[]classroom.StudentMistakeView](t, rr)
		if x.count == 0 && len(items) != 0 || x.count > 0 && (len(items) != 1 || int(items[0].AttemptCount) != x.count || len(items[0].Attempts) != x.count) {
			t.Fatal(x.query, rr.Body.String())
		}
		if x.count == 2 && !strings.Contains(rr.Body.String(), "alternate") {
			t.Fatal("missing decision")
		}
	}
	if rr := f.doJSON("GET", base+"?window=final", nil, student, nil); rr.Code != 400 {
		t.Fatal(rr.Code)
	}
	class := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON("GET", "/api/classes/class/students/student/mistakes?source=all", nil, teacher, nil))
	if len(class.Items) != 1 || class.Items[0].AttemptCount != 3 {
		t.Fatal(class)
	}
	rr := f.doJSON("GET", base+"/export?source=homework&format=md&includeStudentWrong=true&mistakeIds=m,m", nil, student, nil)
	if rr.Code != 200 || strings.Count(rr.Body.String(), "SAMESTEM") != 1 || !strings.Contains(rr.Body.String(), "answer-a") || strings.Contains(rr.Body.String(), "answer-b") {
		t.Fatal(rr.Code, rr.Body.String())
	}
}
