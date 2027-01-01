package grading_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPGStudentDerivedReadsReauthorize(t *testing.T) {
	e := newTestEnv(t)
	ctx := t.Context()
	teacher, _ := e.createUserSession("access-t", "teacher")
	student, cookie := e.createUserSession("access-s", "student")
	batch := e.seedBatch(teacher, "撤权测试", nil)
	sub := e.seedSubmission(batch, "学生", "done", 1, &student)
	result := e.seedResult(sub, "1", 0, ptrF(0), 5, "wrong", "ok")
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := e.pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO classes(id,owner_id,name,code,created_at) VALUES ('cl',$1,'班级','620001',now())`, teacher)
	exec(`INSERT INTO memberships(id,class_id,student_id,joined_at) VALUES ('mem','cl',$1,now())`, student)
	exec(`UPDATE batches SET published=true,show_answers=true,class_id='cl' WHERE id=$1`, batch)
	exec(`INSERT INTO assignments(id,owner_id,class_id,batch_id,title,created_at,updated_at) VALUES ('asgn',$1,'cl',$2,'作业',now(),now())`, teacher, batch)
	exec(`INSERT INTO assignment_submissions(id,assignment_id,student_id,submission_id,state,submitted_at,returned_at,updated_at) VALUES ('ret','asgn',$1,$2,'returned',now(),now(),now())`, student, sub)
	key := "submissions/" + sub + "/slices/test.webp"
	if err := e.store.Put(ctx, key, sampleWebPBytes); err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE question_results SET answer_slice_key=$1 WHERE id=$2`, key, result)
	exec(`INSERT INTO mistakes(id,owner_id,question_result_id,title,stem_latex,student_wrong_latex,analysis_latex,created_at,updated_at) VALUES ('mist',$1,$2,'个人历史','题干','个人作答','SECRETANALYSIS',now(),now())`, student, result)
	get := func(method, path, etag string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, nil)
		req.AddCookie(cookie)
		if etag != "" {
			req.Header.Set("If-None-Match", etag)
		}
		rr := httptest.NewRecorder()
		e.srv.Handler().ServeHTTP(rr, req)
		if rr.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("%s %s cache=%v", method, path, rr.Header())
		}
		return rr
	}
	path := "/api/results/" + result + "/slice?v=old"
	first := get(http.MethodGet, path, "")
	etag := first.Header().Get("ETag")
	if first.Code != 200 || etag == "" {
		t.Fatalf("initial slice %d %s", first.Code, first.Body)
	}
	if got := get(http.MethodHead, path, etag); got.Code != 304 {
		t.Fatalf("authorized conditional HEAD: %d", got.Code)
	}
	emptySearch := "/api/student/mistakes?q=nomatch987654"
	if rr := get(http.MethodGet, emptySearch, ""); rr.Code != 200 || strings.TrimSpace(rr.Body.String()) != "[]" {
		t.Fatalf("empty GET %d %s", rr.Code, rr.Body)
	}
	if rr := get(http.MethodHead, emptySearch, ""); rr.Code != 200 || rr.Body.Len() != 0 {
		t.Fatalf("empty HEAD %d %s", rr.Code, rr.Body)
	}
	mistake := "/api/student/mistakes/mist"
	export := "/api/student/mistakes/export?format=md&mistakeIds=mist&includeAnswers=true"
	for _, url := range []string{mistake, export} {
		rr := get(http.MethodGet, url, "")
		if rr.Code != 200 || !strings.Contains(rr.Body.String(), "SECRETANALYSIS") {
			t.Fatalf("missing positive control %s %d %s", url, rr.Code, rr.Body)
		}
	}
	for _, tc := range []struct{ name, change, restore string }{
		{"hidden", "UPDATE batches SET show_answers=false", "UPDATE batches SET show_answers=true"},
		{"unreturned", "UPDATE assignment_submissions SET state='graded'", "UPDATE assignment_submissions SET state='returned'"},
		{"unpublished", "UPDATE batches SET published=false", "UPDATE batches SET published=true"},
		{"left", "DELETE FROM memberships", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exec(tc.change)
			if tc.restore != "" {
				t.Cleanup(func() { exec(tc.restore) })
			}
			for _, method := range []string{http.MethodGet, http.MethodHead} {
				for _, tag := range []string{"", etag} {
					if rr := get(method, path, tag); rr.Code != 403 {
						t.Fatalf("stale %s slice %d", method, rr.Code)
					}
				}
				for _, url := range []string{mistake, export} {
					wantCode := http.StatusOK
					if url == mistake && (tc.name == "unreturned" || tc.name == "unpublished") {
						wantCode = http.StatusNotFound
					}
					rr := get(method, url, etag)
					if rr.Code != wantCode || strings.Contains(rr.Body.String(), "SECRETANALYSIS") || strings.Contains(rr.Body.String(), "/slice") || (method == http.MethodHead && rr.Body.Len() != 0) {
						t.Fatalf("%s %s want %d got %d %s", method, url, wantCode, rr.Code, rr.Body)
					}
				}
			}
		})
	}
}

func TestPGRebuildLegacyTruncatedSlice(t *testing.T) {
	e := newTestEnv(t)
	teacher, cookie := e.createUserSession("legacy-t", "teacher")
	batch := e.seedBatch(teacher, "历史切片", nil)
	sub := e.seedSubmission(batch, "学生", "done", 1, nil)
	result := e.seedResult(sub, "1", 0, ptrF(0), 5, "wrong", "ok")
	key := "submissions/" + sub + "/slices/legacy.webp"
	if err := e.store.Put(t.Context(), key, []byte("only first three")); err != nil {
		t.Fatal(err)
	}
	_, err := e.pool.Exec(t.Context(), `UPDATE question_results SET answer_slice_key=$1, answer_regions='[
		{"page":1,"bbox":[10,10,100,100],"kind":"work"},
		{"page":1,"bbox":[10,200,100,300],"kind":"work"},
		{"page":1,"bbox":[10,400,100,500],"kind":"work"},
		{"page":1,"bbox":[10,600,100,700],"kind":"annotated_figure"}
	]' WHERE id=$2`, key, result)
	if err != nil {
		t.Fatal(err)
	}
	rr := e.doJSON(http.MethodGet, "/api/results/"+result+"/slice", cookie, nil)
	if rr.Code != http.StatusOK || rr.Body.String() != string(sampleWebPBytes) {
		t.Fatalf("expected rebuilt slice, got %d %q", rr.Code, rr.Body.String())
	}
}
