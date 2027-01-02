package classroom_test

import (
	"bytes"
	"encoding/json"
	"net/http"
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
		f.mustExec(`INSERT INTO batches(id,owner_id,class_id,title,published,created_at) VALUES($1,'teacher','class','小测',false,now())`, "batch-"+x.id)
		rr := f.doJSON("PATCH", "/api/batches/batch-"+x.id, map[string]any{"assessmentDate": x.date, "assessmentSource": x.source}, teacher, nil)
		if rr.Code != 200 {
			t.Fatal(rr.Code, rr.Body.String())
		}
		if x.visible {
			f.mustExec(`UPDATE batches SET published=true WHERE id=$1`, "batch-"+x.id)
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
		if x.count == 2 {
			row := decodeRec[[]map[string]json.RawMessage](t, rr)[0]
			if string(row["corrections"]) != "[]" || items[0].Attempts[0].Version != items[0].Attempts[1].Version {
				t.Errorf("same-version history: %s", rr.Body)
			}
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

func newMergedHistory(t *testing.T) (*classroomFixture, *http.Cookie) {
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
	f.mustExec("UPDATE mistakes SET analysis_latex='hidden-analysis' WHERE id='merged'")
	return f, student
}

func TestStudentHistoryStableIDsAndCrossClassExportPG(t *testing.T) {
	f, student := newMergedHistory(t)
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

// Keep the wire representation: decoding into slices hides null vs [].
func TestIssue177StudentMistakeJSONPG(t *testing.T) {
	f, student := newMergedHistory(t)
	const base = "/api/student/mistakes"
	f.mustExec(`UPDATE question_results SET assessed_topics='null'::jsonb WHERE id='old'`)
	check := func(query, result string, count int) {
		t.Helper()
		rr := f.doJSON("GET", base+query, nil, student, nil)
		if rr.Code != 200 {
			t.Fatalf("%s: %d %s", query, rr.Code, rr.Body)
		}
		rows := decodeRec[[]map[string]json.RawMessage](t, rr)
		merged := 0
		for _, row := range rows {
			for _, key := range []string{"corrections", "parts", "optionsJson", "structuredOptions"} {
				if !bytes.Equal(row[key], []byte("[]")) {
					t.Errorf("%q %s %s: got %s, want []", query, row["id"], key, row[key])
				}
			}
			if string(row["id"]) == `"personal"` {
				if string(row["attempts"]) != "[]" {
					t.Errorf("personal attempts: got %s, want []", row["attempts"])
				}
				continue
			}
			merged++
			var attempts []map[string]json.RawMessage
			if err := json.Unmarshal(row["attempts"], &attempts); err != nil || len(attempts) != count {
				t.Fatalf("%q attempts: %s", query, row["attempts"])
			}
			for _, a := range attempts {
				if !bytes.HasPrefix(a["topics"], []byte("[")) || string(a["decisions"]) != "[]" {
					t.Errorf("invalid attempt arrays: %s", row["attempts"])
				}
			}
		}
		if merged != 1 {
			t.Fatalf("expected one merged mistake: %s", rr.Body)
		}
		for _, m := range decodeRec[[]classroom.StudentMistakeView](t, rr) {
			if m.ID == "merged" && (m.Source == nil || m.Source.QuestionResultID == nil || *m.Source.QuestionResultID != result ||
				m.StudentWrongLatex != "work-"+result || int(m.AttemptCount) != count || m.AnalysisLatex != "" || m.Source.ShowAnswers) {
				t.Errorf("%q expected %s: %s", query, result, rr.Body)
			}
		}
		if count == 1 && (strings.Contains(rr.Body.String(), "work-new") || strings.Contains(rr.Body.String(), `"new"`)) {
			t.Errorf("exposed other attempt: %s", rr.Body)
		}
	}
	check("", "new", 2)
	check("?source=exam", "old", 1)
	check("?questionResultId=old", "old", 2)
	check("?questionResultId=new", "new", 2)
	f.mustExec("UPDATE mistakes SET student_wrong_latex='work-new' WHERE id='merged'")
	f.mustExec("UPDATE batches SET published=false WHERE id='new'")
	check("", "old", 1)
	rr := f.doJSON("GET", base+"?questionResultId=new", nil, student, nil)
	if rr.Code != 200 || strings.TrimSpace(rr.Body.String()) != "[]" {
		t.Errorf("withdrawn result matched: %s", rr.Body)
	}
}

func TestIssue177CanonicalCorrectionsPG(t *testing.T) {
	f, student := newMergedHistory(t)
	const base = "/api/student/mistakes/"
	for _, id := range []string{"old", "new"} {
		if rr := f.doJSON("GET", base+id, nil, student, nil); rr.Code != 404 {
			t.Fatalf("result ID %s opened a mistake: %d", id, rr.Code)
		}
		if rr := f.doJSON("POST", base+id+"/corrections", map[string]string{"answer": "invalid"}, student, nil); rr.Code != 404 {
			t.Fatalf("result ID %s accepted a correction: %d", id, rr.Code)
		}
	}
	for i, answer := range []string{"first", "second"} {
		rr := f.doJSON("POST", base+"merged/corrections", map[string]string{"answer": answer}, student, nil)
		m := decodeRec[classroom.StudentMistakeView](t, rr)
		if rr.Code != 201 || m.ID != "merged" || len(m.Attempts) != 2 || len(m.Corrections) != i+1 || m.Corrections[i].Answer != answer {
			t.Fatalf("correction %d: %d %s", i, rr.Code, rr.Body)
		}
	}
	f.mustExec(`UPDATE batches SET show_answers=true WHERE id='new'`)
	f.mustExec(`UPDATE mistakes SET corrections=jsonb_set(corrections, '{0,aiReview}', '{"summary":"private-review"}') WHERE id='merged'`)
	for _, link := range []string{"old", "new"} {
		rr := f.doJSON("GET", "/api/student/mistakes?questionResultId="+link, nil, student, nil)
		rows := decodeRec[[]classroom.StudentMistakeView](t, rr)
		if rr.Code != 200 || len(rows) != 1 || rows[0].ID != "merged" || rows[0].StudentWrongLatex != "work-"+link ||
			len(rows[0].Corrections) != 2 || rows[0].Corrections[0].Answer != "first" || rows[0].Corrections[1].Answer != "second" {
			t.Fatalf("link %s: %d %s", link, rr.Code, rr.Body)
		}
		for _, secret := range []string{"private-review", "hidden-analysis"} {
			if strings.Contains(rr.Body.String(), secret) != (link == "new") {
				t.Fatalf("unexpected %s visibility for %s: %s", secret, link, rr.Body)
			}
		}
	}
	rr := f.doJSON("PATCH", base+"merged", map[string]bool{"favorite": true}, student, nil)
	if rr.Code != 200 || !bytes.HasPrefix(decodeRec[map[string]json.RawMessage](t, rr)["attempts"], []byte("[{")) {
		t.Fatalf("patch: %d %s", rr.Code, rr.Body)
	}
	rr = f.doJSON("GET", base+"merged", nil, student, nil)
	m := decodeRec[classroom.StudentMistakeView](t, rr)
	if rr.Code != 200 || m.ID != "merged" || !m.Favorite || m.StudentWrongLatex != "work-new" || len(m.Attempts) != 2 ||
		len(m.Corrections) != 2 || m.Corrections[0].Answer != "first" || m.Corrections[1].Answer != "second" {
		t.Fatalf("canonical detail: %s", rr.Body)
	}
	rr = f.doJSON("GET", base+"personal", nil, student, nil)
	row := decodeRec[map[string]json.RawMessage](t, rr)
	if rr.Code != 200 || string(row["corrections"]) != "[]" || string(row["attempts"]) != "[]" || string(row["favorite"]) != "false" {
		t.Fatalf("unrelated personal mistake changed: %s", rr.Body)
	}
}

func TestIssue177AssignmentStemPG(t *testing.T) {
	f, student := newMergedHistory(t)
	const path = "/api/student/mistakes?questionResultId=old"
	checkStem := func(source, stem string) {
		t.Helper()
		rr := f.doJSON("GET", path, nil, student, nil)
		rows := decodeRec[[]classroom.StudentMistakeView](t, rr)
		if rr.Code != 200 || len(rows) != 1 || rows[0].StemSource != source || rows[0].StemLatex != stem ||
			rows[0].StudentWrongLatex != "work-old" || strings.Contains(rr.Body.String(), "private-key") {
			t.Fatalf("expected %s %q: %d %s", source, stem, rr.Code, rr.Body)
		}
	}
	checkStem("current_mistake", "Merged")
	f.mustExec(`INSERT INTO assignments(id,owner_id,class_id,batch_id,title,question_snapshot,created_at,updated_at)
 VALUES('exam','teacher','old','old','试卷',
 '[{"no":"2","stemLatex":"Other"},{"no":"第１题","stemLatex":"Version one","figureKey":"private-key"}]',now(),now())`)
	f.mustExec(`INSERT INTO assignment_submissions(id,assignment_id,student_id,submission_id,state,submitted_at,updated_at)
 VALUES('sub','exam','student','old','graded',now(),now())`)
	if rr := f.doJSON("GET", path, nil, student, nil); rr.Code != 200 || strings.TrimSpace(rr.Body.String()) != "[]" {
		t.Fatalf("unreturned snapshot exposed: %s", rr.Body)
	}
	f.mustExec("UPDATE assignment_submissions SET state='returned',returned_at=now() WHERE id='sub'")
	checkStem("assignment_snapshot", "Version one")
	f.mustExec(`UPDATE question_results SET part_results='null',answer_regions='null',step_scores='null',pages='null' WHERE id='old'`)
	f.mustExec(`UPDATE questions SET options_json='null',structured_options='null',parts='null',knowledge_points='null' WHERE id='q'`)
	rr := f.doJSON("GET", "/api/student/assignments/exam", nil, student, nil)
	var detail struct {
		Snapshot []map[string]json.RawMessage `json:"questionSnapshot"`
		Feedback struct {
			Results []map[string]json.RawMessage `json:"results"`
		} `json:"feedback"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &detail); err != nil || rr.Code != 200 || len(detail.Feedback.Results) != 1 || len(detail.Snapshot) != 2 {
		t.Fatalf("assignment detail: %d %s", rr.Code, rr.Body)
	}
	for _, key := range []string{"pages", "partResults", "stepScores", "parts", "optionsJson", "structuredOptions", "rubric"} {
		if raw := detail.Feedback.Results[0][key]; string(raw) != "[]" {
			t.Errorf("feedback %s: got %s, want []", key, raw)
		}
	}
	for _, key := range []string{"parts", "optionsJson", "structuredOptions"} {
		if raw := detail.Snapshot[1][key]; string(raw) != "[]" {
			t.Errorf("snapshot %s: got %s, want []", key, raw)
		}
	}
	f.mustExec(`UPDATE assignments SET question_snapshot=question_snapshot || '[{"no":"1","stemLatex":"Ambiguous"}]' WHERE id='exam'`)
	checkStem("current_mistake", "Merged")
}
