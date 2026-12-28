package pool_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

func TestUnifiedGenerationLifecycle(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	db := env.pg.Pool
	owner := env.teacher1
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	const route = "/api/admin/search-index/generations"
	command := func(action, id string, status int) []pool.GenerationCoverage {
		t.Helper()
		body := map[string]string{"action": action, "ownerId": owner.ID, "corpus": "questions", "generationId": id}
		rec := env.do(env.admin.Cookie, "POST", route, body)
		if rec.Code != status {
			t.Fatalf("%s: %d %s", action, rec.Code, rec.Body.String())
		}
		if status != 200 {
			return nil
		}
		return decodeJSON[[]pool.GenerationCoverage](t, rec)
	}
	worker := extract.IndexVectorsWorker{Pool: db, Box: env.box}
	drain := func() {
		t.Helper()
		for range 50 {
			found, err := worker.IndexGeneration(ctx, "", "", "")
			if err != nil {
				t.Fatal(err)
			}
			if !found {
				return
			}
		}
		t.Fatal("generation did not settle")
	}
	search := func(text string) pool.SearchPage {
		t.Helper()
		rec := env.do(owner.Cookie, "POST", "/api/v2/search", map[string]any{"q": text, "scope": "pool", "intent": "original"})
		if rec.Code != 200 {
			t.Fatalf("search: %d %s", rec.Code, rec.Body.String())
		}
		return decodeJSON[pool.SearchPage](t, rec)
	}
	if rec := env.do(owner.Cookie, "POST", route, map[string]string{}); rec.Code != 403 {
		t.Fatalf("admin guard %d", rec.Code)
	}
	exec(`INSERT INTO questions(id,owner_id,stem_latex,created_at,updated_at)
 VALUES ('a',$1,'x²，求最小值',now(),now()),('b',$1,'x^2，求最大值',now(),now()),('c',$1,'2-x',now(),now()),
 ('d',$1,'x-2',now(),now()),('e',$1,'\frac{a}{b}',now(),now()),('f',$1,'\frac{b}{a}',now(),now())`, owner.ID)
	for q, want := range map[string]string{"x^2，求最小值": "a", "x²，求最大值": "b", "x-2": "d", "2-x": "c", `\frac{b}{a}`: "f"} {
		if page := search(q); !page.Degraded || page.Reason == "" || len(page.Items) != 1 || page.Items[0].ID != want {
			t.Fatalf("%s: %+v", q, page)
		}
	}
	first := command("build", "", 200)[0]
	if first.Ready != 0 || first.Total != 6 {
		t.Fatal(first)
	}
	command("activate", first.ID, 409)
	drain()
	command("activate", first.ID, 200)
	if page := search("x²"); page.Degraded || len(page.Items) != 2 {
		t.Fatal(page)
	}
	second := command("build", "", 200)[1]
	if second.Role != "building" {
		t.Fatal(second)
	}
	exec(`INSERT INTO questions(id,owner_id,stem_latex,figure_caption,created_at,updated_at) VALUES ('g',$1,'x²','直角',now(),now()),('h',$1,'x²','锐角',now(),now())`, owner.ID)
	exec(`UPDATE questions SET structured_options='[{"contentLatex":"椭圆焦点"}]',parts='[{"stemLatex":"双曲线","answerLatex":"隐藏答案"}]' WHERE id='c'`)
	exec("DELETE FROM questions WHERE id='f'")
	if page := search("椭圆焦点"); page.Degraded || len(page.Items) != 1 {
		t.Fatal(page)
	}
	if page := search("隐藏答案"); len(page.Items) != 0 {
		t.Fatal(page)
	}
	if page := search("直角"); len(page.Items) == 0 || page.Items[0].ID != "g" {
		t.Fatal(page)
	}
	drain()
	exec("DELETE FROM search_generation_entries WHERE generation_id=$1 AND document_id=(SELECT id FROM search_documents WHERE source_id='c')", second.ID)
	command("activate", second.ID, 409)
	gaps := command("reconcile", second.ID, 200)
	if gaps[0].Ready != 7 || gaps[1].Ready != 6 {
		t.Fatal(gaps)
	}
	drain()
	rows := command("activate", second.ID, 200)
	if rows[0].ID != second.ID || rows[1].ID != first.ID || rows[1].Role != "previous" {
		t.Fatal(rows)
	}
	exec("UPDATE questions SET stem_latex='变更测试' WHERE id='h'")
	command("rollback", first.ID, 409)
	drain()
	if rows := command("rollback", first.ID, 200); rows[0].ID != first.ID {
		t.Fatal(rows)
	}
	if page := search("变更测试"); page.Degraded || len(page.Items) == 0 {
		t.Fatal(page)
	}
	var valid bool
	if err := db.QueryRow(ctx, `SELECT (SELECT count(*) FROM search_generation_entries)=14 AND
 (SELECT count(*) FROM search_generation_embeddings)=14 AND bool_and(updated_at=created_at AND embedding IS NULL) FROM questions`).Scan(&valid); err != nil || !valid {
		t.Fatalf("dual write or source changed: %v", err)
	}
	command("retire", second.ID, 200)
}

func TestUnifiedScopeAndReplacement(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	db := env.pg.Pool
	teacher := env.teacher1
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	a := createSimplePoolQ(t, env, teacher.Cookie, "三角函数 周期")
	b := createSimplePoolQ(t, env, teacher.Cookie, "三角函数 幅度")
	other := createSimplePoolQ(t, env, env.teacher2.Cookie, "三角函数 私库")
	exec(`UPDATE questions SET knowledge_points='["三角函数"]',pool_status='verified' WHERE owner_id=$1`, teacher.ID)
	paper, items := seedPaperWithSlots(t, db, teacher.ID, "练习甲", "done", []string{a.ID})
	original, _ := seedPaperWithSlots(t, db, teacher.ID, "练习乙", "done", []string{a.ID})
	exec("UPDATE questions SET usage_count=2 WHERE id=$1", a.ID)
	const search = "/api/v2/search"
	body := map[string]any{"intent": "find", "scope": "occurrences", "q": "三角函数"}
	rec := env.do(teacher.Cookie, "POST", search, body)
	page := decodeJSON[pool.SearchPage](t, rec)
	if len(page.Items) != 1 || len(page.Items[0].Occurrences) != 2 || !page.Degraded || strings.Contains(rec.Body.String(), other.ID) {
		t.Fatal(rec.Body.String())
	}
	if rec := env.do(env.student.Cookie, "POST", search, body); rec.Code != 403 {
		t.Fatal(rec.Code)
	}
	body["exclude"] = []string{a.ID}
	if result := decodeJSON[pool.SearchPage](t, env.do(teacher.Cookie, "POST", search, body)); len(result.Items) != 0 {
		t.Fatal(result)
	}
	body["classId"] = "unknown"
	if rec := env.do(teacher.Cookie, "POST", search, body); rec.Code != 403 {
		t.Fatal(rec.Code)
	}
	exec(`INSERT INTO mistakes(id,owner_id,title,stem_latex,analysis_latex,created_at,updated_at)
 VALUES('mine',$1,'错题','三角函数','敏感解析',$3,$3),('other',$2,'另一题','三角函数','',$3,$3)`, env.student.ID, teacher.ID, time.Now())
	rec = env.do(env.student.Cookie, "POST", search, map[string]string{"q": "三角函数", "intent": "practice", "scope": "ownMistakes"})
	page = decodeJSON[pool.SearchPage](t, rec)
	if len(page.Items) != 1 || page.Items[0].ID != "mine" || len(page.Items[0].Occurrences) > 0 || strings.Contains(rec.Body.String(), "敏感解析") {
		t.Fatal(rec.Body.String())
	}
	variant := map[string]any{"input": map[string]string{"questionId": a.ID}, "intent": "variant", "scope": "pool", "excludePaperId": paper}
	rec = env.do(teacher.Cookie, "POST", search, variant)
	page = decodeJSON[pool.SearchPage](t, rec)
	if len(page.Items) != 1 || page.Items[0].ID != b.ID {
		t.Fatal(rec.Body.String())
	}
	path := "/api/papers/" + paper + "/questions/" + items[0] + "/replace"
	swap := map[string]string{"expectedQuestionId": a.ID, "questionId": b.ID}
	check := func(id string, count int) {
		t.Helper()
		var valid bool
		if err := db.QueryRow(ctx, `SELECT pi.question_id=$1 AND pi.no='1' AND pi.max_score=$2 AND
 (SELECT question_id FROM paper_items WHERE paper_id=$3)=$4 AND
 (SELECT usage_count FROM questions WHERE id=$4)=$5 AND (SELECT usage_count FROM questions WHERE id=$6)=2-$5
 FROM paper_items pi WHERE pi.id=$7`, id, a.DefaultMaxScore, original, a.ID, count, b.ID, items[0]).Scan(&valid); err != nil || !valid {
			t.Fatalf("slot invariant %s: %v", id, err)
		}
	}
	for _, user := range []testUser{env.teacher2, env.student} {
		if rec := env.do(user.Cookie, "POST", path, swap); rec.Code != 403 {
			t.Fatalf("cross-owner replacement: %d", rec.Code)
		}
	}
	if rec := env.do(teacher.Cookie, "POST", path, map[string]string{"expectedQuestionId": a.ID, "questionId": other.ID}); rec.Code != 404 {
		t.Fatalf("foreign candidate: %d", rec.Code)
	}
	rec = env.do(teacher.Cookie, "POST", path, swap)
	if rec.Code != 200 {
		t.Fatalf("replace %d %s", rec.Code, rec.Body.String())
	}
	result := decodeJSON[map[string]string](t, rec)
	if stale := env.do(teacher.Cookie, "POST", path, swap); stale.Code != 409 {
		t.Fatalf("stale swap: %d", stale.Code)
	}
	if forged := env.do(teacher.Cookie, "POST", path, map[string]string{
		"expectedQuestionId": b.ID, "questionId": a.ID, "undoToken": "unrelated",
	}); forged.Code != 409 {
		t.Fatalf("stale undo: %d", forged.Code)
	}
	check(b.ID, 1)
	undo := map[string]string{"expectedQuestionId": b.ID, "questionId": result["previousQuestionId"], "undoToken": result["undoToken"]}
	if rec := env.do(teacher.Cookie, "POST", path, undo); rec.Code != 200 {
		t.Fatal(rec.Body.String())
	}
	check(a.ID, 2)
	exec(`INSERT INTO batches(id,owner_id,paper_id,title,published,created_at) VALUES ('batch',$1,$2,'已发',true,now())`, teacher.ID, paper)
	for range 2 {
		rec := env.do(teacher.Cookie, "POST", path, swap)
		if rec.Code != 409 || !strings.Contains(rec.Body.String(), "复制为草稿") {
			t.Fatal(rec.Code, rec.Body.String())
		}
		check(a.ID, 2)
		exec(`UPDATE batches SET published=false WHERE id='batch';
 INSERT INTO submissions(id,batch_id,label,source_files,status,created_at,updated_at) VALUES('sub','batch','1','[]','done',now(),now()) ON CONFLICT DO NOTHING`)
	}
}
