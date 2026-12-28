package pool_test

import (
	"context"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

func (env *testEnv) execSearchFixture(sql string, args ...any) {
	env.t.Helper()
	if _, err := env.pg.Pool.Exec(context.Background(), sql, args...); err != nil {
		env.t.Fatal(err)
	}
}

func TestReplaceHistoryUndoAndSpatialRegions(t *testing.T) {
	env := setupPGEnv(t)
	teacher := env.teacher1
	exec := env.execSearchFixture
	exec(`INSERT INTO questions(id,owner_id,stem_latex,parts,created_at,updated_at)
 VALUES ('a',$1,'原题','[{"id":"old","kind":"fill","maxScore":4}]',now(),now()),
 ('b',$1,'候选','[{"id":"new","kind":"fill","maxScore":3}]',now(),now())`, teacher.ID)
	paper, items := seedPaperWithSlots(t, env.pg.Pool, teacher.ID, "练习", "done", []string{"a"})
	slot := items[0]
	exec(`UPDATE paper_items SET part_scores_override='{"old":5}' WHERE id=$1`, slot)
	exec(`INSERT INTO document_pages(id,owner_type,owner_id,page_set_id,page_index,width_px,height_px,full_image_key,preview_image_key,created_at)
 VALUES('page','paper',$1,'set',1,1000,1400,'full','preview',now())`, paper)
	const region = `INSERT INTO spatial_regions(id,document_page_id,target_type,target_id,bbox_norm,crop_image_key,created_at,updated_at)
 VALUES('r','page','question_stem_figure',$1,'[0,0,100,100]','old-crop',now(),now())`
	exec(region, slot)
	exec(`INSERT INTO mistakes(id,owner_id,paper_question_id,title,stem_latex,created_at,updated_at)
 VALUES('ref',$1,$2,'历史','原题',now(),now())`, env.student.ID, slot)
	path := "/api/papers/" + paper + "/questions/" + slot + "/replace"
	swap := map[string]string{"expectedQuestionId": "a", "questionId": "b"}
	check := func(question string, hasRegion bool, score string) {
		t.Helper()
		var ok bool
		err := env.pg.Pool.QueryRow(context.Background(), `SELECT question_id=$2 AND
 EXISTS(SELECT 1 FROM spatial_regions WHERE target_id=$1)=$3 AND part_scores_override=$4::jsonb
 FROM paper_items WHERE id=$1`, slot, question, hasRegion, score).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("inconsistent slot %s: %v", question, err)
		}
	}
	if rec := env.do(teacher.Cookie, "POST", path, swap); rec.Code != 409 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	check("a", true, `{"old":5}`)
	exec("DELETE FROM mistakes WHERE id='ref'")
	rec := env.do(teacher.Cookie, "POST", path, swap)
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	check("b", false, `{"new":5}`)
	undo := map[string]string{"expectedQuestionId": "b", "questionId": "a", "undoToken": decodeJSON[map[string]string](t, rec)["undoToken"]}
	exec(region, slot)
	for _, parts := range []string{`[{"id":"changed","kind":"fill","maxScore":5}]`, `[{"id":"old","kind":"choice","maxScore":5}]`, `[]`} {
		exec("UPDATE questions SET parts=$1 WHERE id='a'", parts)
		if rec := env.do(teacher.Cookie, "POST", path, undo); rec.Code != 409 || !strings.Contains(rec.Body.String(), "刷新") {
			t.Fatal(rec.Code, rec.Body.String())
		}
		check("b", true, `{"new":5}`)
	}
	exec(`UPDATE questions SET parts='[{"id":"old","kind":"fill","maxScore":4}]' WHERE id='a'`)
	if rec := env.do(teacher.Cookie, "POST", path, undo); rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	check("a", false, `{"old":5}`)
}

func TestUnifiedVariantCompatibilityBeforeLimit(t *testing.T) {
	env := setupPGEnv(t)
	owner := env.teacher1
	exec := env.execSearchFixture
	exec(`INSERT INTO questions(id,owner_id,stem_latex,parts,knowledge_points,created_at,updated_at)
 SELECT 'q'||n,$1,CASE WHEN n=9 THEN '函数另一题' WHEN n=3 THEN '证明函数' ELSE '函数求值'||n END,
 CASE WHEN n=1 THEN '[]' WHEN n=2 THEN '[{"kind":"choice"}]' WHEN n=8 THEN '[{"kind":"fill","figureKind":"geometry"}]'
 ELSE '[{"kind":"fill"}]' END::jsonb,'["函数"]',now(),now() FROM generate_series(0,9)n`, owner.ID)
	exec(`UPDATE questions SET figure_kind='geometry' WHERE id IN ('q4','q5','q6','q7');
 UPDATE questions SET figure_svg='<svg><path d="M2 2L5 5"/></svg>' WHERE id IN ('q4','q5');
 UPDATE questions SET figure_image_key='stale' WHERE id='q6'`)
	const route = "/api/v2/search"
	req := map[string]any{"scope": "pool", "intent": "variant", "input": map[string]string{"questionId": "q0"}, "limit": 8}
	rec := env.do(owner.Cookie, "POST", route, req)
	page := decodeJSON[pool.SearchPage](t, rec)
	if rec.Code != 200 || len(page.Items) != 1 || page.Total != 1 || page.Items[0].ID != "q9" {
		t.Fatal(rec.Code, rec.Body.String())
	}
	exec(`UPDATE questions SET reviewed_svg_hash=md5(figure_svg) WHERE id='q4'`)
	rec = env.do(owner.Cookie, "POST", route, req)
	if rec.Code != 200 || decodeJSON[pool.SearchPage](t, rec).Total != 2 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	for _, input := range []any{nil, map[string]string{}, map[string]string{"text": "函数", "latex": ""}, map[string]string{"invalid": "函数"}} {
		req["input"] = input
		for _, q := range []string{"", "函数"} {
			if q == "" {
				delete(req, "q")
			} else {
				req["q"] = q
			}
			if rec := env.do(owner.Cookie, "POST", route, req); rec.Code != 400 {
				t.Fatal(rec.Code, rec.Body.String())
			}
		}
	}
}

func TestUnifiedDiagramSearchUsesOnlyLabels(t *testing.T) {
	env := setupPGEnv(t)
	env.execSearchFixture(`INSERT INTO questions(id,owner_id,stem_latex,diagram_spec,created_at,updated_at)
 VALUES ('diagram',$1,'读图','{"points":[{"label":"z²","x":987654}],"texts":["准线"]}',now(),now())`, env.teacher1.ID)
	for query, want := range map[string]int{"z^2": 1, "准线": 1, "points": 0, "label": 0, "987654": 0} {
		rec := env.do(env.teacher1.Cookie, "POST", "/api/v2/search", map[string]string{"scope": "pool", "intent": "original", "q": query})
		if rec.Code != 200 || decodeJSON[pool.SearchPage](t, rec).Total != want {
			t.Fatal(query, rec.Code, rec.Body.String())
		}
	}
}

func TestOwnMistakeClassHistoryVisibility(t *testing.T) {
	env := setupPGEnv(t)
	exec := env.execSearchFixture
	teacher, student := env.teacher1, env.student
	exec(`INSERT INTO classes(id,owner_id,name,code,created_at) VALUES('c',$1,'班级','271828',now())`, teacher.ID)
	exec(`INSERT INTO memberships(id,class_id,student_id,joined_at) VALUES('member','c',$1,now())`, student.ID)
	exec(`INSERT INTO batches(id,owner_id,class_id,title,published,created_at) VALUES('b',$1,'c','测验',false,now())`, teacher.ID)
	exec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,status,created_at,updated_at)
 VALUES('s','b',$1,'学生','[]','done',now(),now())`, student.ID)
	exec(`INSERT INTO question_results(id,submission_id,order_index,question_no,verdict,score,max_score,status,updated_at)
 VALUES('r','s',0,'1','wrong',0,5,'ok',now())`)
	exec(`INSERT INTO mistakes(id,owner_id,history_result_ids,title,stem_latex,created_at,updated_at)
 VALUES('m',$1,'["r"]','错题','函数题',now(),now())`, student.ID)
	check := func(want int) {
		t.Helper()
		rec := env.do(student.Cookie, "POST", "/api/v2/search", map[string]string{"scope": "ownMistakes", "q": "函数题", "intent": "find", "classId": "c"})
		if rec.Code != 200 || decodeJSON[pool.SearchPage](t, rec).Total != want {
			t.Fatal(rec.Code, rec.Body.String())
		}
	}
	check(0)
	exec("UPDATE batches SET published=true WHERE id='b'")
	check(1)
	exec(`INSERT INTO assignments(id,owner_id,class_id,batch_id,title,created_at,updated_at)
 VALUES('exam',$1,'c','b','测试',now(),now())`, teacher.ID)
	exec(`INSERT INTO assignment_submissions(id,assignment_id,student_id,submission_id,state,submitted_at,updated_at)
 VALUES('as','exam',$1,'s','graded',now(),now())`, student.ID)
	check(0)
	exec("UPDATE assignment_submissions SET state='returned',returned_at=now() WHERE id='as'")
	check(1)
	exec(`UPDATE mistakes SET question_result_id='r',history_result_ids='[]' WHERE id='m'`)
	check(1)
	exec("UPDATE batches SET published=false WHERE id='b'")
	check(0)
}

func TestGenerationMistakesRejectExternalAndCapExpiredLeases(t *testing.T) {
	env := setupPGEnv(t)
	ctx, owner, db := context.Background(), env.teacher1, env.pg.Pool
	exec := env.execSearchFixture
	encrypted, err := env.box.Seal("fixture", "provider")
	if err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO providers(id,owner_id,name,api,base_url,model,embedding_model,encrypted_key,created_at)
 VALUES('provider',$1,'test','openai-completions','https://example.invalid','chat','encoder',$2,now())`, owner.ID, encrypted)
	exec(`UPDATE users SET prefs='{"embeddingMode":"provider","embeddingProviderId":"provider"}' WHERE id=$1`, owner.ID)
	policy, err := agent.ResolveModelPolicy(ctx, db, env.box, owner.ID)
	if err != nil || policy.External == nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO search_generations(id,owner_id,corpus,space) VALUES('g',$1,'mistakes',$2)`, owner.ID, policy.Space)
	exec(`INSERT INTO search_route_bindings(owner_id,corpus,building_generation_id) VALUES($1,'mistakes','g')`, owner.ID)
	exec(`INSERT INTO mistakes(id,owner_id,title,stem_latex,created_at,updated_at) VALUES('m',$1,'错题','函数题',now(),now())`, owner.ID)
	worker := extract.IndexVectorsWorker{Pool: db, Box: env.box}
	if found, err := worker.IndexGeneration(ctx, "", "", ""); err != nil || !found {
		t.Fatal(found, err)
	}
	var failed bool
	if err := db.QueryRow(ctx, `SELECT state='failed' AND next_retry IS NULL AND error_code=$1 FROM search_generation_entries WHERE generation_id='g'`, agent.ErrEmbeddingConfig.Error()).Scan(&failed); err != nil || !failed {
		t.Fatal(failed, err)
	}
	exec("UPDATE search_generation_entries SET state='running',attempts=6,next_retry=now() WHERE generation_id='g'")
	if found, err := worker.IndexGeneration(ctx, "", "", ""); err != nil || found {
		t.Fatal(found, err)
	}
	rec := env.do(env.admin.Cookie, "POST", generationPath, map[string]string{"action": "reconcile", "ownerId": owner.ID, "corpus": "mistakes", "generationId": "g"})
	if rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
	if found, err := worker.IndexGeneration(ctx, "", "", ""); err != nil || !found {
		t.Fatal(found, err)
	}
}
