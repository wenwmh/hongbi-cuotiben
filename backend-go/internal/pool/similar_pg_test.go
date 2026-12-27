package pool_test

import (
	"context"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

func TestReplacementAndClassHistoryPG(t *testing.T) {
	e := setupPGEnv(t)
	user := e.teacher1
	var ids []string
	for _, stem := range []string{"seed", "candidate", "basket", "hard"} {
		rec := e.do(user.Cookie, "POST", "/api/questions", map[string]any{"stemLatex": stem, "difficulty": "medium", "tags": []string{"函数", "图像"}, "assessmentSource": "homework"})
		if rec.Code != 201 {
			t.Fatal(rec.Code, rec.Body.String())
		}
		q := decodeJSON[struct{ Question pool.PoolQuestionView }](t, rec).Question
		if q.PrimaryTopic != "函数" || len(q.SecondaryTopics) != 1 || q.SecondaryTopics[0] != "图像" || q.Difficulty == nil || *q.Difficulty != "medium" {
			t.Fatal(rec.Body.String())
		}
		ids = append(ids, q.ID)
	}
	rec := e.do(user.Cookie, "PATCH", "/api/questions/"+ids[3], map[string]any{"difficulty": "hard"})
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	path := "/api/questions/" + ids[0] + "/similar?excludeIds=" + ids[2]
	if other := e.do(e.teacher2.Cookie, "GET", path, nil); other.Code != 403 {
		t.Fatal(other.Code)
	}
	rec = e.do(user.Cookie, "GET", path, nil)
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	page := decodeJSON[pool.ListPoolQuestionsResponse](t, rec)
	if page.Total != 1 || page.Items[0].ID != ids[1] {
		t.Fatal(rec.Body.String())
	}
	for _, query := range []string{"?excludeIds=", "?excludeIds=" + ids[2] + ",", "?excludeIds=,&excludeIds=" + ids[2]} {
		rr := e.do(user.Cookie, "GET", "/api/questions/"+ids[0]+"/similar"+query, nil)
		want := 1
		if query == "?excludeIds=" {
			want = 2
		}
		if rr.Code != 200 || decodeJSON[pool.ListPoolQuestionsResponse](t, rr).Total != want {
			t.Errorf("%s: %d %s", query, rr.Code, rr.Body.String())
		}
	}
	for _, suffix := range []string{"?classId=bad%20id", "/similar?excludeIds=bad%20id,"} {
		if rr := e.do(user.Cookie, "GET", "/api/questions/"+ids[0]+suffix, nil); rr.Code != 400 {
			t.Errorf("%s: got %d", suffix, rr.Code)
		}
	}
	_, slots := seedPaperWithSlots(t, e.pg.Pool, user.ID, "组卷", "done", ids[:1])
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := e.pg.Pool.Exec(context.Background(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO classes(id,owner_id,name,code,created_at) VALUES('class-1',$1,'实验班','543211',now())`, user.ID)
	exec(`INSERT INTO batches(id,owner_id,title,class_id,created_at) VALUES('batch-1',$1,'测验','class-1',now())`, user.ID)
	exec(`INSERT INTO submissions(id,batch_id,label,source_files,status,created_at,updated_at) VALUES('sub-1','batch-1','甲','[]','done',now(),now())`)
	exec(`INSERT INTO question_results(id,submission_id,order_index,question_no,question_id,score,max_score,verdict,status,updated_at)
 VALUES('r1','sub-1',1,'1',$1,0,4,'wrong','ok',now())`, ids[0])
	exec(`UPDATE questions SET figure_svg='<svg/>' WHERE id=$1`, ids[0])
	page = decodeJSON[pool.ListPoolQuestionsResponse](t, e.do(user.Cookie, "GET", "/api/questions?classId=class-1&pendingVector=true", nil))
	if page.Total != 1 || page.Items[0].AssemblyCount != 1 || page.Items[0].ClassErrorRate == nil || *page.Items[0].ClassErrorRate != 1 {
		t.Fatalf("statistics %+v", page)
	}
	page = decodeJSON[pool.ListPoolQuestionsResponse](t, e.do(user.Cookie, "GET", "/api/questions?classId=class-1&hideTested=true&limit=1", nil))
	if page.Total != 3 || page.Items[0].ID == ids[0] {
		t.Fatal(page)
	}

	exec(`UPDATE question_results SET question_id=NULL, paper_item_id=$1 WHERE id='r1'`, slots[0])
	exec(`INSERT INTO submissions(id,batch_id,label,source_files,status,created_at,updated_at) VALUES('sub-2','batch-1','乙','[]','grading',now(),now())`)
	exec(`INSERT INTO question_results(id,submission_id,order_index,question_no,question_id,score,max_score,verdict,status,updated_at)
 VALUES('r2','sub-2',0,'1',$1,4,4,'correct','ok',now()),('r3','sub-2',1,'2',$2,4,4,'correct','ok',now())`, ids[0], ids[1])
	for _, column := range []string{"paper_item_id", "paper_question_id"} {
		if column == "paper_question_id" {
			exec(`UPDATE question_results SET paper_question_id=paper_item_id, paper_item_id=NULL WHERE id='r1'`)
		}
		detail := decodeJSON[pool.PoolQuestionDetailView](t, e.do(user.Cookie, "GET", "/api/questions/"+ids[0]+"?classId=class-1", nil))
		q := detail.PoolQuestionView
		if q.ClassApplicableCount != 1 || q.ClassErrorRate == nil || *q.ClassErrorRate != 1 {
			t.Errorf("%s: count %d rate %v", column, q.ClassApplicableCount, q.ClassErrorRate)
		}
		page = decodeJSON[pool.ListPoolQuestionsResponse](t, e.do(user.Cookie, "GET", "/api/questions?classId=class-1&hideTested=true", nil))
		found := map[string]bool{}
		for _, item := range page.Items {
			found[item.ID] = true
		}
		if page.Total != 3 || found[ids[0]] || !found[ids[1]] {
			t.Errorf("%s: hideTested %v", column, found)
		}
	}
	exec(`UPDATE questions SET reviewed_svg_hash=md5(figure_svg) WHERE id=$1`, ids[0])
	rec = e.do(user.Cookie, "PATCH", "/api/questions/"+ids[0], map[string]any{"editMode": "fork_variant", "stemLatex": "changed prompt"})
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	fork := decodeJSON[struct{ Question pool.PoolQuestionView }](t, rec).Question
	if fork.ID == ids[0] || fork.FigureSvg == nil || fork.PendingVector {
		t.Fatalf("text fork: %s", rec.Body.String())
	}
	for _, test := range []struct {
		stem    string
		svg     string
		pending bool
	}{
		{"second text change", *fork.FigureSvg, false},
		{"new geometry", `<svg><circle cx="5" cy="5" r="3"/></svg>`, true},
	} {
		rr := e.do(user.Cookie, "PATCH", "/api/questions/"+fork.ID, map[string]any{
			"editMode": "fork_variant", "stemLatex": test.stem, "figureSvg": test.svg,
		})
		if rr.Code != 200 || decodeJSON[struct{ Question pool.PoolQuestionView }](t, rr).Question.PendingVector != test.pending {
			t.Errorf("fork %s: %d %s", test.stem, rr.Code, rr.Body.String())
		}
	}
}
