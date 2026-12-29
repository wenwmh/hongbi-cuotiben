package classroom_test

import (
	"context"
	"strings"
	"testing"
)

// @regression HB-REG-REAL-E2E-20261229
func TestReturnedPDFUsesSortedMasteryAndCompactPartsPG16(t *testing.T) {
	u := newUXClass(t)
	u.report("掌握情况", "student_one", "returned", true, false, 0)
	for _, key := range []string{"back.png", "front.jpg"} {
		if err := u.store.Put(context.Background(), key, tinyJPG); err != nil {
			t.Fatal(err)
		}
	}
	u.mustExec(`UPDATE submissions SET rendered_page_set_id='render',page_count=2,total_score=0,max_score=0,
 source_files='[{"key":"back.png","mime":"image/png"},{"key":"front.jpg","mime":"image/jpeg"}]'`)
	u.mustExec(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,source_file_index,width_px,height_px,full_image_key,preview_image_key)
 SELECT 'sheet-'||n,'submission',id,'render',n,2-n,800,1000,'full','preview' FROM submissions CROSS JOIN generate_series(1,2) n`)
	u.mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, part_results,updated_at)
 SELECT 'result', id, 0, '9', 2, '[2]', 'correct', 0, 0, 'ok', '', 'SECRET',
 '[{"partNo":"1","verdict":"correct","maxScore":0,"comment":"SECRET"},{"partNo":"2","verdict":"correct","score":1,"maxScore":1}]',now() FROM submissions`)
	var id string
	if err := u.pg.Pool.QueryRow(context.Background(), "SELECT assignment_id FROM assignment_submissions").Scan(&id); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		u.get("/api/student/assignments/"+id+"/export.pdf?mode=detailed", u.student, 200)
	}
	calls := u.lastAnnotateMarks()
	if len(calls) != 2 || calls[0].Mime != "image/jpeg" || calls[0].Header != "已掌握 1 题，共 1 题" ||
		len(calls[0].Marks) != 0 || calls[1].Mime != "image/png" || calls[1].Header != "" || len(calls[1].Marks) != 1 {
		t.Fatalf("wrong page or stale cache: %+v", calls)
	}
	mark := calls[1].Marks[0]
	if mark.Page != 1 || !strings.Contains(mark.Text, "(1) 已掌握") || !strings.Contains(mark.Text, "(2) 已掌握 1/1") ||
		strings.Contains(mark.Text, "0/0") || strings.Contains(mark.Text, "SECRET") {
		t.Fatalf("incorrect student mark: %+v", mark)
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestReturnedLegacyPDFWithLazyRegionOnPageTwoPG16(t *testing.T) {
	u := newUXClass(t)
	u.report("历史作业", "student_one", "returned", true, false, 0)
	for _, key := range []string{"first.jpg", "second.png"} {
		if err := u.store.Put(context.Background(), key, tinyJPG); err != nil {
			t.Fatal(err)
		}
	}
	u.mustExec(`UPDATE submissions SET rendered_page_set_id=NULL,page_count=2,
 source_files='[{"key":"first.jpg","mime":"image/jpeg"},{"key":"second.png","mime":"image/png"}]'`)
	u.mustExec(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,source_file_index,source_page_no,width_px,height_px,full_image_key,preview_image_key)
 SELECT 'manual','submission',id,id,2,0,2,1600,2200,'full','preview' FROM submissions`)
	u.mustExec(`INSERT INTO question_results (id,submission_id,order_index,question_no,page,pages,verdict,score,max_score,status,student_answer_latex,comment,updated_at)
 SELECT 'q',id,0,'9',2,'[2]','correct',1,1,'ok','','',now() FROM submissions`)
	var id string
	if err := u.pg.Pool.QueryRow(context.Background(), "SELECT assignment_id FROM assignment_submissions").Scan(&id); err != nil {
		t.Fatal(err)
	}
	u.get("/api/student/assignments/"+id+"/export.pdf", u.student, 200)
	calls := u.lastAnnotateMarks()
	if len(calls) != 2 || calls[0].Mime != "image/jpeg" || len(calls[0].Marks) != 0 ||
		calls[1].Mime != "image/png" || len(calls[1].Marks) != 1 || calls[1].Marks[0].Page != 1 {
		t.Fatalf("wrong legacy page: %+v", calls)
	}
}
