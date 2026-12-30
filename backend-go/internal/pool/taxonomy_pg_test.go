package pool_test

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

// @regression HB-REG-REAL-E2E-20261229
func TestTaxonomyLifecycle(t *testing.T) {
	e := setupPGEnv(t)
	call := func(method, path string, body any, status int) *httptest.ResponseRecorder {
		t.Helper()
		rec := e.do(e.teacher1.Cookie, method, "/api/"+path, body)
		if rec.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Body.String())
		}
		return rec
	}
	type node struct {
		ID            string
		QuestionCount int
	}
	root := decodeJSON[node](t, call("POST", "taxonomy", map[string]string{"name": "几何"}, 201))
	leaf := decodeJSON[node](t, call("POST", "taxonomy", map[string]string{"name": "圆", "parentId": root.ID}, 201))
	call("POST", "taxonomy", map[string]string{"name": "圆"}, 409)
	call("POST", "taxonomy", map[string]string{"name": "面积", "subject": "数学", "parentId": root.ID}, 400)
	call("POST", "taxonomy", map[string]string{"name": "面积", "subject": "数学\n"}, 400)
	for _, field := range []string{"subject", "name", "sortOrder"} {
		call("PATCH", "taxonomy/"+leaf.ID, map[string]any{field: nil, "parentId": nil}, 400)
	}
	call("PATCH", "taxonomy/"+root.ID, map[string]string{"parentId": leaf.ID}, 409)
	call("DELETE", "taxonomy/"+root.ID, nil, 409)
	if rec := e.do(e.teacher2.Cookie, "DELETE", "/api/taxonomy/"+leaf.ID, nil); rec.Code != 404 {
		t.Fatal(rec.Code)
	}
	_, err := e.pg.Pool.Exec(t.Context(), `INSERT INTO questions(id,owner_id,stem_latex,created_at,updated_at)
  VALUES ('qa',$1,'求面积',now(),now()),('qb',$1,'求周长',now(),now())`, e.teacher1.ID)
	if err != nil {
		t.Fatal(err)
	}
	batch := map[string]any{"questionIds": []string{"qa", "qb"}, "mode": "replace", "topicIds": []string{leaf.ID}}
	call("POST", "questions/batch-taxonomy", batch, 200)
	page := decodeJSON[pool.ListPoolQuestionsResponse](t, call("GET", "questions?poolStatus=all&topicId="+root.ID, nil, 200))
	if page.Total != 2 {
		t.Fatalf("subtree count: %d", page.Total)
	}
	body := extract.ResolveExtractPromptBody(t.Context(), e.pg.Pool, e.teacher1.ID, "", nil)
	other := extract.ResolveExtractPromptBody(t.Context(), e.pg.Pool, e.teacher2.ID, "", nil)
	if !strings.Contains(body, `["","几何","圆"]`) || strings.Contains(other, "【已有考点词表】") {
		t.Fatal("wrong teacher vocabulary or missing path")
	}
	batch["mode"] = "append"
	batch["topicIds"] = []string{root.ID}
	call("POST", "questions/batch-taxonomy", batch, 200)
	call("PATCH", "taxonomy/"+leaf.ID, map[string]string{"name": "圆的性质"}, 200)
	check := func(name string) {
		t.Helper()
		var count int
		err := e.pg.Pool.QueryRow(t.Context(), `SELECT count(*) FROM questions q
   JOIN question_taxonomy_links l ON l.question_id=q.id AND l.is_primary
   JOIN taxonomy_nodes n ON n.id=l.node_id WHERE q.owner_id=$1 AND n.name=$2
   AND q.knowledge_points->>0=$2 AND q.topic_ids->>0=n.id`, e.teacher1.ID, name).Scan(&count)
		if err != nil || count != 2 {
			t.Fatalf("primary %s: %d %v", name, count, err)
		}
	}
	check("圆的性质")
	if _, err := e.pg.Pool.Exec(t.Context(), "INSERT INTO taxonomy_nodes(owner_id,name) VALUES ($1,'   ')", e.teacher1.ID); err != nil {
		t.Fatal(err)
	}
	nodes := decodeJSON[[]node](t, call("GET", "taxonomy?subject=", nil, 200))
	if len(nodes) != 2 || nodes[0].QuestionCount != 2 || nodes[1].QuestionCount != 2 {
		t.Fatal(nodes)
	}
	call("DELETE", "taxonomy/"+leaf.ID, nil, 204)
	check("几何")
	batch["questionIds"] = []string{"qa", "missing"}
	call("POST", "questions/batch-taxonomy", batch, 404)
	check("几何")
	if _, err := e.pg.Pool.Exec(t.Context(), "UPDATE questions SET subject='物理' WHERE id='qb'"); err != nil {
		t.Fatal(err)
	}
	batch["questionIds"] = []string{"qa", "qb"}
	batch["topicIds"] = []string{"missing"}
	mixed := call("POST", "questions/batch-taxonomy", batch, 400)
	if !strings.Contains(mixed.Body.String(), "请按学科分别设置考点") {
		t.Fatal(mixed.Body.String())
	}
}
