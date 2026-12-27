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
	seedPaperWithSlots(t, e.pg.Pool, user.ID, "组卷", "done", ids[:1])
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
}
