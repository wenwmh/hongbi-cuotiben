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
	for _, query := range []string{"", "?source=all", "?mastery=all"} {
		class := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON("GET", "/api/classes/class/students/student/mistakes"+query, nil, teacher, nil))
		if len(class.Items) != 1 || class.Items[0].AttemptCount != 3 || len(class.Items[0].Attempts) != 3 || class.Summary.TotalCount != 1 {
			t.Errorf("class query %q: %+v", query, class)
		}
	}
	rr := f.doJSON("GET", base+"/export?source=homework&format=md&includeStudentWrong=true&mistakeIds=m,m", nil, student, nil)
	if rr.Code != 200 || strings.Count(rr.Body.String(), "SAMESTEM") != 1 || !strings.Contains(rr.Body.String(), "answer-a") || strings.Contains(rr.Body.String(), "answer-b") {
		t.Fatal(rr.Code, rr.Body.String())
	}
}

func TestStudentHistoryStableIDsAndCrossClassExportPG(t *testing.T) {
	f := newClassroomFixture(t, false)
	f.seedUser("teacher", "history_owner", "teacher", "TeacherPass!2026", false)
	f.seedUser("student", "history_student", "student", "StudentPass!2026", false)
	student := f.loginAs("history_student", "StudentPass!2026")
	f.mustExec(`INSERT INTO questions(id,owner_id,stem_latex,knowledge_points,created_at,updated_at)
 VALUES('q','teacher','Version one','["algebra"]',now(),now())`)
	for _, x := range []struct{ id, code, date, source string }{
		{"old", "314151", "2026-01-01", "exam"}, {"new", "314152", "2026-02-01", "homework"},
	} {
		f.mustExec(`INSERT INTO classes(id,owner_id,name,code,created_at) VALUES($1,'teacher','班级',$2,now())`, x.id, x.code)
		f.mustExec(`INSERT INTO memberships(id,class_id,student_id,joined_at) VALUES($1,$1,'student',now())`, x.id)
		f.mustExec(`INSERT INTO batches(id,owner_id,class_id,title,published,show_answers,assessment_date,assessment_source,created_at)
 VALUES($1,'teacher',$1,'测评',true,false,$2::text::date,$3,now())`, x.id, x.date, x.source)
		f.mustExec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,status,created_at,updated_at)
 VALUES($1,$1,'student','甲','[]','done',now(),now())`, x.id)
		f.mustExec(`INSERT INTO question_results(id,submission_id,question_id,order_index,question_no,verdict,score,max_score,status,student_answer_latex,updated_at)
 VALUES($1,$1,'q',0,'1','wrong',0,5,'ok',$2,now())`, x.id, "work-"+x.id)
		f.mustExec(`UPDATE questions SET stem_latex='Version two' WHERE id='q'`)
	}
	f.mustExec(`INSERT INTO mistakes(id,owner_id,question_id,question_result_id,history_result_ids,attempt_count,title,stem_latex,created_at,updated_at)
 VALUES('merged','student','q','new','["old","new"]',2,'错题','Merged',now(),now()),
 ('personal','student',NULL,NULL,'[]',1,'自建','Personal',now(),now())`)
	base := "/api/student/mistakes"
	list := func(query string) []classroom.StudentMistakeView {
		t.Helper()
		rr := f.doJSON("GET", base+query, nil, student, nil)
		if rr.Code != 200 {
			t.Errorf("list %s: %d %s", query, rr.Code, rr.Body.String())
			return nil
		}
		return decodeRec[[]classroom.StudentMistakeView](t, rr)
	}
	for _, query := range []string{"", "?source=all", "?mastery=unmastered", "?mastery=all&source=all"} {
		items := list(query)
		byID := map[string]classroom.StudentMistakeView{}
		for _, item := range items {
			byID[item.ID] = item
		}
		m := byID["merged"]
		if len(items) != 2 || byID["personal"].ID == "" || m.AttemptCount != 2 || len(m.Attempts) != 2 || m.Attempts[0].Version == m.Attempts[1].Version {
			t.Errorf("query %q: items=%d unique=%d attempts=%d", query, len(items), len(byID), len(m.Attempts))
		}
	}
	detail := decodeRec[classroom.StudentMistakeView](t, f.doJSON("GET", base+"/merged", nil, student, nil))
	if len(detail.Attempts) != 2 || detail.AttemptCount != 2 {
		t.Errorf("detail attempts=%d", len(detail.Attempts))
	}
	for _, query := range []string{"source=exam", "from=2026-01-01&to=2026-02-01"} {
		items := list("?" + query)
		if len(items) != 1 || len(items[0].Attempts) != 1 || items[0].Attempts[0].ResultID != "old" {
			t.Errorf("expected old result for %s", query)
		}
		rr := f.doJSON("GET", base+"/export?format=md&mistakeIds=merged&includeStudentWrong=true&"+query, nil, student, nil)
		if rr.Code != 200 || !strings.Contains(rr.Body.String(), "work-old") || strings.Contains(rr.Body.String(), "work-new") {
			t.Errorf("cross-class export %s: %d %s", query, rr.Code, rr.Body.String())
		}
	}
	rr := f.doJSON("GET", base+"/export?format=md&source=all&mastery=unmastered&mistakeIds=personal", nil, student, nil)
	if rr.Code != 200 || !strings.Contains(rr.Body.String(), "Personal") {
		t.Errorf("personal export: %d %s", rr.Code, rr.Body.String())
	}
	f.mustExec(`INSERT INTO assignments(id,owner_id,class_id,batch_id,title,created_at,updated_at)
 VALUES('assignment','teacher','old','old','试卷',now(),now())`)
	f.mustExec(`INSERT INTO assignment_submissions(id,assignment_id,student_id,submission_id,state,submitted_at,updated_at)
 VALUES('as','assignment','student','old','graded',now(),now())`)
	exportExam := func() int {
		body := map[string]any{"source": "exam", "mistakeIds": []string{"merged"}, "format": "md"}
		return f.doJSON("POST", base+"/export", body, student, nil).Code
	}
	if len(list("?source=exam")) != 0 || exportExam() != 409 {
		t.Fatal("unreturned attempt exposed")
	}
	f.mustExec(`UPDATE assignment_submissions SET state='returned',returned_at=now() WHERE id='as'`)
	if len(list("?source=exam")) != 1 || exportExam() != 200 {
		t.Fatal("returned attempt not available in both list and export")
	}
	f.mustExec(`DELETE FROM memberships WHERE class_id='old'`)
	if len(list("?source=exam")) != 0 {
		t.Fatal("withdrawn membership is visible")
	}
	rr = f.doJSON("GET", base+"/export?format=md&source=exam&mistakeIds=merged", nil, student, nil)
	if rr.Code != 409 || strings.Contains(rr.Body.String(), "work-old") {
		t.Fatalf("withdrawn export: %d %s", rr.Code, rr.Body.String())
	}
}
