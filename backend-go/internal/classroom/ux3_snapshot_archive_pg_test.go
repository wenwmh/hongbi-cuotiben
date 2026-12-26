package classroom_test

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	figuresdb "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/figures/sqlcgen"
	graderdb "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	gradingdb "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading/sqlcgen"
	mistakesdb "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/mistakes/sqlcgen"
	papersdb "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers/sqlcgen"
	pooldb "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool/sqlcgen"
)

type uxClass struct {
	*classroomFixture
	teacher, student, other *http.Cookie
	class                   classroom.ClassView
}

func newUXClass(t *testing.T) uxClass {
	return archiveVolumeFixture(t, "")
}

func setupUXClass(t *testing.T, f *classroomFixture) uxClass {
	login := func(id, role string) *http.Cookie {
		f.seedUser(id, id, role, "Password!2026", false)
		return f.loginAs(id, "Password!2026")
	}
	u := uxClass{classroomFixture: f, teacher: login("teacher_one", "teacher"), student: login("student_one", "student"), other: login("student_two", "student")}
	u.class = decodeRec[classroom.ClassView](t, f.doJSON("POST", "/api/classes", map[string]string{"name": "数学一班"}, u.teacher, nil))
	u.join(u.student)
	return u
}

func (u uxClass) join(cookie *http.Cookie) {
	r := u.doJSON("POST", "/api/student/classes/join", map[string]string{"classCode": u.class.Code}, cookie, nil)
	if r.Code != 200 {
		u.t.Fatalf("join: %d %s", r.Code, r.Body)
	}
}

func (u uxClass) leave() {
	r := u.doJSON("DELETE", "/api/student/classes/"+u.class.ID, nil, u.student, nil)
	if r.Code != 200 {
		u.t.Fatalf("leave: %d %s", r.Code, r.Body)
	}
}

func (u uxClass) get(path string, cookie *http.Cookie, status int) *httptest.ResponseRecorder {
	u.t.Helper()
	r := u.doJSON("GET", path, nil, cookie, nil)
	if r.Code != status {
		u.t.Fatalf("%s: want %d, got %d %s", path, status, r.Code, r.Body)
	}
	return r
}

func TestUX3Snapshot_PG16(t *testing.T) {
	u := newUXClass(t)
	ctx := context.Background()
	u.mustExec(`INSERT INTO papers(id,owner_id,title,source_files,status,created_at,updated_at)
 VALUES('paper','teacher_one','数学','[]','done',now(),now())`)
	u.mustExec(`INSERT INTO questions(id,owner_id,stem_latex,options_json,structured_options,parts,figure_image_key,
 figure_svg,answer_latex,analysis_latex,figure_tikz,created_at,updated_at)
 VALUES('q','teacher_one','题干','["选项"]',
 '[{"key":"A+","contentLatex":"正文","figureImageKey":"private/opt","answerLatex":"SECRET"},{"key":"C","figureImageKey":"private/main"}]',
 '[{"id":"p1","partNo":"(1)","stemLatex":"子问","maxScore":5,"answerLatex":"SECRET",
 "analysisLatex":"SECRET","rubric":[{"step":"SECRET"}],"figureImageKey":"private/part",
 "structuredOptions":[{"key":"B","text":"子选项","figureImageKey":"private/nested","diagramSpec":"SECRET"}]}]',
 'private/main','<svg/>','SECRET','SECRET','SECRET',now(),now()),
 ('plain','teacher_one','末题','[]','[]','[]',NULL,NULL,'','','',now(),now())`)
	u.mustExec(`INSERT INTO paper_items(id,paper_id,question_id,owner_id,order_index,no,max_score,created_at,updated_at)
 VALUES('b','paper','plain','teacher_one',7,'2',5,now(),now()),
 ('a','paper','q','teacher_one',7,'1',5,now(),now())`)
	images := map[string]string{"": "main", "?partId=p1": "part", "?optionKey=A%2B": "opt", "?optionKey=B&partId=p1": "nested"}
	for _, name := range images {
		if err := u.store.Put(ctx, "private/"+name, append(bytes.Clone(tinyPNG), name...)); err != nil {
			t.Fatal(err)
		}
	}
	payload := map[string]any{"title": "练习", "classId": u.class.ID, "paperId": "paper"}
	create := func(multipart bool) classroom.AssignmentDetailView {
		var r *httptest.ResponseRecorder
		if multipart {
			r = u.doMultipart("/api/assignments", payload, nil, u.teacher)
		} else {
			r = u.doJSON("POST", "/api/assignments", payload, u.teacher, nil)
		}
		if r.Code != 201 {
			t.Fatalf("create: %d %s", r.Code, r.Body)
		}
		return decodeRec[classroom.AssignmentDetailView](t, r)
	}
	legacy := create(false)
	if legacy.HasQuestionSnapshot || legacy.QuestionSnapshotCount != 0 || strings.Contains(u.get("/api/student/assignments/"+legacy.ID, u.student, 200).Body.String(), "questionSnapshot") {
		t.Fatal("unexpected default snapshot")
	}
	payload["includePaperQuestions"] = true
	a := create(true)
	if !a.HasQuestionSnapshot || a.QuestionSnapshotCount != 2 || create(false).QuestionSnapshotCount != 2 {
		t.Fatal("snapshot count")
	}
	list := decodeRec[[]classroom.AssignmentSummaryView](t, u.get("/api/assignments", u.teacher, 200))
	if len(list) != 3 {
		t.Fatal(list)
	}
	for _, item := range list {
		if item.ID == a.ID && (!item.HasQuestionSnapshot || item.QuestionSnapshotCount != 2) {
			t.Fatal(item)
		}
	}
	var indexed bool
	if err := u.pg.Pool.QueryRow(ctx, `SELECT cardinality(question_snapshot_figure_keys)=4 AND
 question_snapshot_figure_keys @> ARRAY['private/main','private/part','private/opt','private/nested']
 FROM assignments WHERE id=$1`, a.ID).Scan(&indexed); err != nil || !indexed {
		t.Fatalf("missing or duplicate snapshot keys: %v", err)
	}
	u.mustExec("DELETE FROM paper_items WHERE id='a'")
	plain := create(false)
	var noKeys bool
	if err := u.pg.Pool.QueryRow(ctx, "SELECT question_snapshot_figure_keys IS NULL FROM assignments WHERE id=$1", plain.ID).Scan(&noKeys); err != nil || !noKeys || plain.QuestionSnapshotCount != 1 {
		t.Fatalf("plain snapshot must use NULL keys: %v", err)
	}
	detail := "/api/student/assignments/" + a.ID
	base := detail + "/snapshot-figures/0"
	before := u.get(detail, u.student, 200)
	var raw string
	if err := u.pg.Pool.QueryRow(ctx, "SELECT question_snapshot::text FROM assignments WHERE id=$1", a.ID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"SECRET", "answerLatex", "analysisLatex", "rubric", "maxScore", "partScoresOverride", "answerSource", "diagramSpec", "figureTikz", "figureImageKey"} {
		if strings.Contains(raw, field) || strings.Contains(before.Body.String(), field) {
			t.Fatalf("leaked %s", field)
		}
	}
	if !strings.Contains(raw, "figureKey") || strings.Contains(before.Body.String(), "figureKey") || strings.Contains(before.Body.String(), "private/") {
		t.Fatal("storage key boundary")
	}
	view := decodeRec[classroom.StudentAssignmentDetailView](t, before)
	if len(view.QuestionSnapshot) != 2 || view.Feedback != nil || view.Submission != nil {
		t.Fatal(before.Body)
	}
	q := view.QuestionSnapshot[0]
	if q.Index != 0 || q.OrderIndex != 7 || q.No != "1" || q.StemLatex != "题干" || *q.FigureSVG != "<svg/>" || q.OptionsJSON[0] != "选项" || q.StructuredOptions[0].Text != "正文" || q.Parts[0].No != "(1)" || q.Parts[0].StemLatex != "子问" {
		t.Fatal(q)
	}
	urls := []string{*q.FigureImageURL, *q.StructuredOptions[0].FigureImageURL, *q.Parts[0].FigureImageURL, *q.Parts[0].StructuredOptions[0].FigureImageURL}
	u.mustExec(`UPDATE questions SET stem_latex='改动',answer_latex='新版',figure_svg=NULL,parts='[]' WHERE id='q'`)
	u.mustExec("DELETE FROM paper_items WHERE paper_id='paper'")
	u.mustExec("DELETE FROM questions WHERE id IN ('q','plain')")
	if got := u.get(detail, u.student, 200); !bytes.Equal(before.Body.Bytes(), got.Body.Bytes()) {
		t.Fatalf("snapshot changed %s", got.Body)
	}
	// With the source rows gone, only the frozen snapshots can protect these keys.
	checkReferences := func(key string, want bool) {
		t.Helper()
		check := func(module string, found bool, err error) {
			t.Helper()
			if err != nil || found != want {
				t.Fatalf("%s reference for %s: got %v, want %v, err=%v", module, key, found, want, err)
			}
		}
		empty := []byte("[]")
		pool := u.pg.Pool
		ref, err := pooldb.New(pool).IsFigureKeyReferenced(ctx, pooldb.IsFigureKeyReferencedParams{FigureKey: key, OptNeedle: empty, PartOptNeedle: empty})
		check("pool", ref != nil && *ref, err)
		ref, err = figuresdb.New(pool).IsFigureKeyStillReferenced(ctx, figuresdb.IsFigureKeyStillReferencedParams{FigureImageKey: &key, Column2: empty, Column3: empty})
		check("figures", ref != nil && *ref, err)
		found, err := gradingdb.New(pool).IsFigureKeyReferenced(ctx, key)
		check("grading", found, err)
		found, err = graderdb.New(pool).IsFigureKeyReferenced(ctx, graderdb.IsFigureKeyReferencedParams{FigureImageKey: &key, Column2: empty, Column3: empty})
		check("grader", found, err)
		found, err = papersdb.New(pool).IsFigureKeyReferenced(ctx, papersdb.IsFigureKeyReferencedParams{FigureImageKey: &key, Column2: empty, Column3: empty})
		check("papers", found, err)
		found, err = mistakesdb.New(pool).IsMistakeFigureKeyReferenced(ctx, mistakesdb.IsMistakeFigureKeyReferencedParams{FigureImageKey: &key, Column2: empty, Column3: empty})
		check("mistakes", found, err)
	}
	checkReferences("private/absent", false)
	for _, path := range urls {
		name := images[strings.TrimPrefix(path, base)]
		if name == "" {
			t.Fatalf("unexpected url %s", path)
		}
		checkReferences("private/"+name, true)
		r := u.get(path, u.student, 200)
		if !bytes.Equal(r.Body.Bytes(), append(bytes.Clone(tinyPNG), name...)) || r.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("wrong image %s", path)
		}
		head := u.doJSON("HEAD", path, nil, u.student, nil)
		if head.Code != 200 || head.Body.Len() != 0 || head.Header().Get("Content-Length") != strconv.Itoa(r.Body.Len()) {
			t.Fatal(head)
		}
	}
	for _, suffix := range []string{"1", "2", "-1", "0?partId=missing", "0?optionKey=B", "0?partId=p1&optionKey=A%2B"} {
		u.get(detail+"/snapshot-figures/"+suffix, u.student, 404)
	}
	if err := u.store.Delete(ctx, "private/part"); err != nil {
		t.Fatal(err)
	}
	u.get(base+"?partId=p1", u.student, 404)
	u.get(base, u.other, 403)
	u.get(base, u.teacher, 403)
	u.leave()
	u.get(base, u.student, 403)
}

func (u uxClass) report(title, student, state string, published, answers bool, age int) {
	a := decodeRec[classroom.AssignmentDetailView](u.t, u.doJSON("POST", "/api/assignments", map[string]any{
		"title": title, "classId": u.class.ID, "showAnswers": answers,
	}, u.teacher, nil))
	u.mustExec("UPDATE batches SET published=$2 WHERE id=$1", a.BatchID, published)
	sub := "sub-" + a.ID
	prefix := "exports/" + sub + "/"
	for _, mode := range []string{"compact", "detailed"} {
		if err := u.store.Put(context.Background(), prefix+mode+"-cached.pdf", []byte("%PDF-"+title+"-"+mode)); err != nil {
			u.t.Fatal(err)
		}
	}
	u.mustExec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,status,total_score,max_score,export_key,export_detailed_key,created_at,updated_at)
 VALUES($1,$2,$3,'答卷','[]','done',8,10,$4,$5,now(),now())`, sub, a.BatchID, student, prefix+"compact-cached.pdf", prefix+"detailed-cached.pdf")
	u.mustExec(`INSERT INTO assignment_submissions(id,assignment_id,student_id,submission_id,state,submitted_at,returned_at,updated_at)
 VALUES($1,$2,$3,$4,$5,now(),timestamptz '2026-01-10 00:00:00+00' - $6::int * interval '1 day',now())`, "h-"+a.ID, a.ID, student, sub, state, age)
}

func TestUX3FeedbackArchive_PG16(t *testing.T) {
	u := newUXClass(t)
	path := "/api/student/classes/" + u.class.ID + "/feedback-archive.zip"
	u.get(path, u.other, 403)
	u.get(path, u.teacher, 403)
	u.join(u.other)
	otherClass := u
	otherClass.class = decodeRec[classroom.ClassView](t, u.doJSON("POST", "/api/classes", map[string]string{"name": "数学二班"}, u.teacher, nil))
	otherClass.join(u.student)
	otherClass.report("别班", "student_one", "returned", true, true, 0)
	u.report("他人", "student_two", "returned", true, true, 0)
	u.report("未发还", "student_one", "graded", true, true, 0)
	u.report("撤回", "student_one", "returned", false, true, 0)
	empty := decodeRec[map[string]string](t, u.get(path, u.student, 404))
	if empty["error"] != "该班级暂无已发还的成绩单可供下载" {
		t.Fatal(empty)
	}
	u.report("旧作业", "student_one", "returned", true, true, 1)
	u.report("新/作业", "student_one", "returned", true, false, 0)
	for _, suffix := range []string{"", "?mode=compact"} {
		r := u.get(path+suffix, u.student, 200)
		h := r.Header()
		if h.Get("Content-Type") != "application/zip" || h.Get("Cache-Control") != "private, no-store" || h.Get("Content-Length") != strconv.Itoa(r.Body.Len()) || !strings.HasPrefix(h.Get("Content-Disposition"), "attachment;") {
			t.Fatal(h)
		}
		zr, err := zip.NewReader(bytes.NewReader(r.Body.Bytes()), int64(r.Body.Len()))
		if err != nil {
			t.Fatal(err)
		}
		if len(zr.File) != 3 {
			t.Fatalf("unexpected entries %d", len(zr.File))
		}
		entries := map[string]string{}
		for _, file := range zr.File {
			rc, err := file.Open()
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(rc)
			if err != nil {
				t.Fatal(err)
			}
			if err := rc.Close(); err != nil {
				t.Fatal(err)
			}
			entries[file.Name] = string(data)
		}
		mode := "detailed"
		if suffix != "" {
			mode = "compact"
		}
		if entries["01_新_作业_成绩单.pdf"] != "%PDF-新/作业-compact" || entries["02_旧作业_成绩单.pdf"] != "%PDF-旧作业-"+mode {
			t.Fatal(entries)
		}
		manifest := entries["00_汇总清单.txt"]
		for _, want := range []string{"数学一班", "导出时间", "新/作业", "2026-01-10", "旧作业", "8/10\tcompact", fmt.Sprintf("8/10\t%s", mode)} {
			if !strings.Contains(manifest, want) {
				t.Fatal(manifest)
			}
		}
		for _, hidden := range []string{"别班", "他人", "撤回", "未发还"} {
			if strings.Contains(manifest, hidden) {
				t.Fatal(manifest)
			}
		}
	}
	// Fail after one successful PDF. No partial ZIP headers or body may escape.
	u.mustExec(`UPDATE submissions SET export_detailed_key=NULL WHERE batch_id IN (SELECT batch_id FROM assignments WHERE title='旧作业')`)
	failed := u.get(path, u.student, 409)
	if failed.Header().Get("Content-Type") == "application/zip" || bytes.HasPrefix(failed.Body.Bytes(), []byte("PK")) {
		t.Fatal("partial ZIP")
	}
	u.get(path, u.student, 429)
	u.get("/api/student/classes/"+otherClass.class.ID+"/feedback-archive.zip", u.student, 429)
	u.leave()
	u.get(path, u.student, 403)
}

func TestUX3ArchiveLimit_PG16(t *testing.T) {
	u := newUXClass(t)
	for age := 50; age >= 0; age-- {
		u.report(fmt.Sprintf("练习%d", age), "student_one", "returned", true, false, age)
	}
	r := u.get("/api/student/classes/"+u.class.ID+"/feedback-archive.zip", u.student, 200)
	zr, err := zip.NewReader(bytes.NewReader(r.Body.Bytes()), int64(r.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	if len(zr.File) != 51 {
		t.Fatalf("got %d entries", len(zr.File))
	}
	for i, file := range zr.File[1:] {
		if file.Name != fmt.Sprintf("%02d_练习%d_成绩单.pdf", i+1, i) {
			t.Fatalf("unexpected entry %s", file.Name)
		}
	}
}

func TestUX3ArchiveRechecksAnswerVisibility_PG16(t *testing.T) {
	u := newUXClass(t)
	u.report("检测", "student_one", "returned", true, true, 0)
	if err := u.store.Put(context.Background(), "answer.pdf", tinyPDF); err != nil {
		t.Fatal(err)
	}
	u.mustExec(`UPDATE submissions SET export_detailed_key=NULL,page_count=1,
 source_files='[{"key":"answer.pdf","name":"answer.pdf","mime":"application/pdf","bytes":50}]'`)
	u.mu.Lock()
	u.onAnnotate = func() {
		if _, err := u.pg.Pool.Exec(context.Background(), "UPDATE batches SET show_answers=false"); err != nil {
			t.Error(err)
		}
	}
	u.mu.Unlock()
	r := u.get("/api/student/classes/"+u.class.ID+"/feedback-archive.zip", u.student, 409)
	if len(u.lastAnnotateMarks()) != 1 || r.Header().Get("Content-Disposition") != "" || bytes.HasPrefix(r.Body.Bytes(), []byte("PK")) {
		t.Fatalf("export after visibility change: %s", r.Body)
	}
}
