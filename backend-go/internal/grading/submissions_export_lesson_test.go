package grading_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func exportEnv(t *testing.T, handler http.HandlerFunc) *testEnv {
	t.Helper()
	env := newTestEnv(t)
	upstream := httptest.NewServer(handler)
	t.Cleanup(upstream.Close)
	client, err := pytools.NewClient(pytools.Config{BaseURL: upstream.URL})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(client.Close)
	cfg := *env.srv.Config()
	cfg.PyToolsURL = upstream.URL
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: &cfg, Pool: env.pool, Storage: env.store, Box: env.srv.SecretBox(), PyTools: client,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { httpx.CloseM3BHubs(srv); httpx.CloseM2CHubs(srv) })
	env.srv = srv
	return env
}

// @regression HB-REG-REAL-E2E-20261229
func TestLessonReportScopeAndPayloadPG16(t *testing.T) {
	t.Setenv("APP_BRAND_NAME", "墨竹学堂")
	reports := make(chan pytools.LessonReport, 4)
	e := exportEnv(t, func(w http.ResponseWriter, r *http.Request) {
		var body pytools.LessonReport
		if r.URL.Path != "/v2/pdf/lesson-report" || r.Header.Get("Content-Type") != "application/json" || json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("unexpected upstream request", r.URL)
			http.Error(w, "invalid", 400)
			return
		}
		reports <- body
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write(samplePDFBytes)
	})
	owner, cookie := e.createUserSession("lesson_owner", "teacher")
	_, other := e.createUserSession("lesson_other", "teacher")
	batch := e.seedBatch(owner, "三角形", nil)
	sub := e.seedSubmission(batch, "张梓玥", "done", 1, nil)
	res := e.seedResult(sub, "12", 0, ptrF(0), 0, "partial", "ok")
	unrelated := e.seedSubmission(batch, "李宸睿", "done", 1, nil)
	foreign := e.seedResult(unrelated, "1", 0, ptrF(1), 1, "correct", "ok")
	e.execPageFixture(`INSERT INTO questions(id,owner_id,stem_latex,answer_latex,analysis_latex,parts,figure_svg,created_at,updated_at)
 VALUES('q',$1,'题干','答案','第一步','[{"partNo":"(1)","stemLatex":"求面积","analysisLatex":"底乘高"}]',
 '<svg viewBox="0 0 120 80"><path d="M10 10L110 70H10Z" fill="#124578"/></svg>',now(),now())`, owner)
	e.execPageFixture(`UPDATE question_results SET question_id='q',answer_slice_key='clip.webp',
 part_results='[{"partNo":"1","score":0,"maxScore":0,"verdict":"wrong","comment":"漏除以二"}]' WHERE id=$1`, res)
	e.execPageFixture(`INSERT INTO mistakes(id,owner_id,question_result_id,title,stem_latex,student_wrong_latex,analysis_latex,similar_items,created_at,updated_at)
 VALUES('mist',$1,$2,'题目','题干','作答','解析','[{"stemLatex":"第一题"},{"stemLatex":"再练","answerLatex":"24"}]',now(),now())`, owner, res)
	if err := e.store.Put(context.Background(), "clip.webp", sampleWebPBytes); err != nil {
		t.Fatal(err)
	}
	url := "/api/submissions/" + sub + "/export.pdf?mode=lesson&resultId="
	for _, tc := range []struct {
		query  string
		actor  *http.Cookie
		status int
	}{
		{"", cookie, 400}, {res, other, 403}, {foreign, cookie, 404}, {res + "&page=2", cookie, 400},
	} {
		rr := e.doJSON("GET", url+tc.query, tc.actor, nil)
		if rr.Code != tc.status {
			t.Fatalf("scope: %d %s", rr.Code, rr.Body)
		}
	}
	if len(reports) != 0 {
		t.Fatal("invalid export reached renderer")
	}
	rr := e.doJSON("GET", url+res+"&practice=1", cookie, nil)
	if rr.Code != 200 || rr.Header().Get("Content-Type") != "application/pdf" || !bytes.Equal(rr.Body.Bytes(), samplePDFBytes) || len(reports) != 1 {
		t.Fatalf("lesson: %d %s", rr.Code, rr.Body)
	}
	got := <-reports
	if got.Brand != "墨竹学堂" || got.Student != "张梓玥" || got.Batch != "三角形" || got.QuestionNo != "12" ||
		!bytes.Equal(got.Evidence, sampleWebPBytes) || !strings.Contains(got.Stem, "求面积") || len(got.Figures) != 1 ||
		len(got.Steps) != 2 || got.Answer != "答案" || got.Practice != "再练" || got.PracticeAnswer != "24" ||
		len(got.Parts) != 1 || !strings.Contains(got.Parts[0], "漏除以二") || strings.Contains(got.Diagnosis, "0/0") {
		t.Fatalf("wrong lesson data: %+v", got)
	}
	e.execPageFixture("UPDATE question_results SET answer_slice_key=NULL WHERE id=$1", res)
	rr = e.doJSON("GET", url+res, cookie, nil)
	if rr.Code != 200 || len(reports) != 1 || !bytes.Equal((<-reports).Evidence, sampleJPEGBytes) {
		t.Fatal("missing rendered page fallback")
	}
}

type annotationCall struct {
	source, header string
	marks          []pytools.PDFAnnotation
}

func annotationEnv(t *testing.T) (*testEnv, <-chan annotationCall) {
	t.Helper()
	calls := make(chan annotationCall, 6)
	e := exportEnv(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/pdf/annotate" {
			input, _, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				http.Error(w, "missing", 400)
				return
			}
			defer input.Close()
			data, _ := io.ReadAll(input)
			c := annotationCall{source: string(data), header: r.FormValue("header")}
			if err = json.Unmarshal([]byte(r.FormValue("annotations")), &c.marks); err != nil {
				t.Error(err)
			}
			calls <- c
		}
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write(samplePDFBytes)
	})
	return e, calls
}

// @regression HB-REG-REAL-E2E-20261229
func TestSortedMasteryMarksAndCachePG16(t *testing.T) {
	e, calls := annotationEnv(t)
	owner, cookie := e.createUserSession("sortpdf", "teacher")
	sub := e.seedSubmission(e.seedBatch(owner, "错序", nil), "王曦昊", "done", 2, nil)
	res := e.seedResult(sub, "7", 0, ptrF(0), 0, "partial", "ok")
	e.execPageFixture(`UPDATE question_results SET page=2,pages='[1,2]',part_results='[
 {"partNo":"1","score":2,"maxScore":2,"verdict":"correct"},
 {"partNo":"2","maxScore":0,"verdict":"blank","comment":"检查符号。第二句"}]' WHERE id=$1`, res)
	old := "exports/" + sub + "/detailed-previous.pdf"
	for _, key := range []string{"front.jpg", "back.jpg", old} {
		if err := e.store.Put(context.Background(), key, []byte(key)); err != nil {
			t.Fatal(err)
		}
	}
	e.execPageFixture(`UPDATE submissions SET rendered_page_set_id='sorted',max_score=0,total_score=0,
 source_files='[{"key":"back.jpg","mime":"image/jpeg"},{"key":"front.jpg","mime":"image/jpeg"}]',export_detailed_key=$2 WHERE id=$1`, sub, old)
	e.execPageFixture(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,source_file_index,width_px,height_px,full_image_key,preview_image_key)
 VALUES ('old','submission',$1,$1,1,0,800,1000,'old','old'),
 ('front','submission',$1,'sorted',1,1,800,1000,'a','a'),
 ('back','submission',$1,'sorted',2,0,800,1000,'b','b')`, sub)
	for range 2 {
		rr := e.doJSON("GET", "/api/submissions/"+sub+"/export.pdf?mode=detailed", cookie, nil)
		if rr.Code != 200 || !bytes.Equal(rr.Body.Bytes(), samplePDFBytes) {
			t.Fatalf("export: %d %s", rr.Code, rr.Body)
		}
	}
	if len(calls) != 2 {
		t.Fatalf("want two physical pages once, got %d", len(calls))
	}
	first, second := <-calls, <-calls
	if first.source != "front.jpg" || second.source != "back.jpg" || first.header != "已掌握 0 题，共 1 题" || second.header != "" ||
		len(first.marks) != 1 || first.marks[0].AnchorY != nil || len(second.marks) != 1 || second.marks[0].Page != 1 || second.marks[0].AnchorY == nil {
		t.Fatalf("misaligned: %+v %+v", first, second)
	}
	mark := second.marks[0].Text
	if strings.Contains(mark, "0/0") || !strings.Contains(mark, "部分掌握") || !strings.Contains(mark, "(1) 已掌握 2/2") ||
		!strings.Contains(mark, "(2) 未作答 检查符号") || strings.Contains(mark, "第二句") {
		t.Fatalf("mark: %s", mark)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestLegacyPDFWithOnlyPageTwoRegionPG16(t *testing.T) {
	e, calls := annotationEnv(t)
	owner, cookie := e.createUserSession("legacy_teacher", "teacher")
	sub := e.seedSubmission(e.seedBatch(owner, "旧答卷", nil), "王曦昊", "done", 2, nil)
	res := e.seedResult(sub, "8", 0, ptrF(1), 1, "correct", "ok")
	for _, key := range []string{"one.jpg", "two.jpg"} {
		if err := e.store.Put(context.Background(), key, []byte(key)); err != nil {
			t.Fatal(err)
		}
	}
	e.execPageFixture(`UPDATE question_results SET page=2,pages='[2]' WHERE id=$1`, res)
	e.execPageFixture(`UPDATE submissions SET rendered_page_set_id=NULL,
 source_files='[{"key":"one.jpg","mime":"image/jpeg"},{"key":"two.jpg","mime":"image/jpeg"}]' WHERE id=$1`, sub)
	e.execPageFixture(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,source_file_index,source_page_no,width_px,height_px,full_image_key,preview_image_key)
 VALUES('manual','submission',$1,$1,2,0,2,1600,2200,'full','preview')`, sub)
	for _, mode := range []string{"compact", "detailed"} {
		rr := e.doJSON("GET", "/api/submissions/"+sub+"/export.pdf?mode="+mode, cookie, nil)
		if rr.Code != 200 || len(calls) != 2 {
			t.Fatalf("legacy export: %d %s", rr.Code, rr.Body)
		}
		first, second := <-calls, <-calls
		if first.source != "one.jpg" || len(first.marks) != 0 || second.source != "two.jpg" || len(second.marks) != 1 || second.marks[0].Page != 1 {
			t.Fatalf("wrong page: %+v %+v", first, second)
		}
		e.execPageFixture("UPDATE submissions SET rendered_page_set_id=id WHERE id=$1", sub)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestTeacherPDFArchiveWithoutSourcesOrResultsPG16(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("archive_teacher", "teacher")
	sub := e.seedSubmission(e.seedBatch(owner, "归档", nil), "张梓玥", "done", 1, nil)
	key := "exports/" + sub + "/compact-historical.pdf"
	if err := e.store.Put(context.Background(), key, []byte("%PDF-archive")); err != nil {
		t.Fatal(err)
	}
	e.execPageFixture("UPDATE submissions SET source_files='[]', export_key=$2 WHERE id=$1", sub, key)
	rr := e.doJSON("GET", "/api/submissions/"+sub+"/export.pdf", cookie, nil)
	if rr.Code != 200 || rr.Body.String() != "%PDF-archive" {
		t.Fatalf("archive: %d %s", rr.Code, rr.Body)
	}
}
