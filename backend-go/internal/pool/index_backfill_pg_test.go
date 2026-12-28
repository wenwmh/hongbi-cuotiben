package pool_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func TestIndexBackfillCoverageAndModelSwitch(t *testing.T) {
	opts := netguard.Options{AllowLoopbackForTest: true}
	env := setupPGEnv(t, envOpts{netOpts: opts})
	db, owner, ctx := env.pg.Pool, env.teacher1, context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	var calls atomic.Int32
	vec := pool.LocalTextEmbedding1536("原题")
	lit := pool.FormatVectorLiteral(vec)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"model": " models/encoder-2026-01-01 ", "data": []map[string]any{{"embedding": vec}},
		})
	}))
	defer upstream.Close()
	key, err := env.box.Seal("test", "backfill")
	if err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO providers(id,owner_id,name,api,base_url,model,embedding_model,encrypted_key,created_at)
	VALUES('backfill',$1,'test','openai-completions',$2,'chat','encoder',$3,now())`, owner.ID, upstream.URL, key)
	exec(`UPDATE users SET prefs='{"embeddingMode":"provider","embeddingProviderId":"backfill"}' WHERE id=$1`, owner.ID)
	policy, err := agent.ResolveModelPolicy(ctx, db, env.box, owner.ID)
	if err != nil || policy.External == nil {
		t.Fatalf("resolve target: %v", err)
	}
	read := func(corpus, space string, degraded bool) {
		t.Helper()
		got, err := agent.ReadPolicy(ctx, db, env.box, owner.ID, corpus)
		if err != nil || got.Space != space || got.Degraded != degraded {
			t.Fatalf("%s: space=%q degraded=%v err=%v", corpus, got.Space, got.Degraded, err)
		}
	}
	read("questions", "", true)
	exec(`INSERT INTO questions(id,owner_id,pool_status,subject,kind,default_max_score,stem_latex,normalized_text,embedding,embedding_space,created_at,updated_at)
	SELECT 'q-'||n,$1,'verified','数学','written',5,'原题 x² '||n,'原题 x2 '||n,
	CASE WHEN n>1 THEN $2::vector END, 'legacy',now(),now() FROM generate_series(1,317) n`, owner.ID, lit)
	exec(`INSERT INTO questions(id,owner_id,pool_status,subject,kind,default_max_score,stem_latex,normalized_text,embedding,embedding_space,created_at,updated_at)
	VALUES('new',$1,'verified','数学','written',5,'新题','新题',$2::vector,$3,now(),now()),
	('draft',$1,'incomplete','数学','written',5,'草稿','草稿',NULL,'',now(),now())`, owner.ID, lit, policy.Space)
	exec(`UPDATE users SET prefs='{"embeddingMode":"off"}' WHERE id=$1`, env.teacher2.ID)
	exec(`INSERT INTO mistakes(id,owner_id,title,stem_latex,normalized_text,embedding,embedding_space,created_at,updated_at)
	VALUES('old',$1,'旧题','x²','x2',NULL,'',now(),now()),
	('ready',$1,'新题','x₂','x_{2}',$2::vector,$3,now(),now()),
	('off',$4,'停用','x²','x2',NULL,'',now(),now())`, owner.ID, lit, policy.Space, env.teacher2.ID)
	seedPaperWithSlots(t, db, owner.ID, "测试卷", "done", []string{"new", "q-1"})
	corpora := []string{"questions", "paper_questions", "mistakes"}
	for _, corpus := range corpora {
		read(corpus, "", true)
	}
	search := func() {
		t.Helper()
		rec := env.do(owner.Cookie, "GET", "/api/questions?q=原题&mode=hybrid&limit=5", nil)
		page := decodeJSON[pool.ListPoolQuestionsResponse](t, rec)
		if rec.Code != 200 || !page.Degraded || page.Total != 317 || calls.Load() != 0 {
			t.Fatalf("partial switch: status=%d degraded=%v hits=%d calls=%d", rec.Code, page.Degraded, page.Total, calls.Load())
		}
	}
	search()
	exec("UPDATE questions SET embedding_space=$1 WHERE id='q-2'", agent.LocalEmbeddingSpace)
	read("questions", agent.LocalEmbeddingSpace, true)
	search()

	const path = "/api/admin/search-index"
	health := func(ready, pending int) {
		t.Helper()
		rec := env.do(env.admin.Cookie, "GET", path, nil)
		var report struct{ SemanticTotal, SemanticReady, Pending, Failed int }
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &report) != nil || report.SemanticTotal != 320 ||
			report.SemanticReady != ready || report.Pending != pending || report.Failed != 0 || strings.Contains(rec.Body.String(), "obsolete") {
			t.Fatalf("health: %d %s", rec.Code, rec.Body.String())
		}
	}
	health(2, 318)
	// Two concurrent admins must claim each source once across the page boundary.
	results := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { results <- env.do(env.admin.Cookie, "POST", path+"/retry", nil) }()
	}
	total := 0
	for range 2 {
		rec := <-results
		if rec.Code != 202 {
			t.Fatalf("backfill: %d %s", rec.Code, rec.Body.String())
		}
		total += decodeJSON[struct{ Queued int }](t, rec).Queued
	}
	if total != 318 {
		t.Fatalf("queued %d, want 318", total)
	}
	rows, err := db.Query(ctx, `SELECT args FROM river_job WHERE kind='index_vectors' ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	if err != nil || len(jobs) != 10 {
		t.Fatalf("jobs=%d err=%v", len(jobs), err)
	}
	worker := extract.IndexVectorsWorker{Pool: db, Box: env.box, Gateway: agent.NewModelGateway(opts)}
	for _, raw := range jobs {
		var args queue.IndexVectorsArgs
		if err := json.Unmarshal(raw, &args); err != nil {
			t.Fatal(err)
		}
		if args.OwnerID != owner.ID || args.BackfillSpace == nil || *args.BackfillSpace != policy.Space || !args.Force || len(args.QuestionIDs)+len(args.MistakeIDs) > 32 {
			t.Fatalf("unexpected batch %s", raw)
		}
		if err := worker.RunArgs(ctx, args); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 318 {
		t.Fatalf("unexpected inference count %d", calls.Load())
	}
	health(320, 0)
	for _, corpus := range corpora {
		read(corpus, policy.Space, false)
	}
	var normalized int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM questions WHERE id LIKE 'q-%' AND normalized_text ILIKE $1 AND updated_at=created_at`,
		"%"+agent.NormalizeLatexForSearch("x^2", nil)+"%").Scan(&normalized); err != nil || normalized != 317 {
		t.Fatalf("canonical questions=%d err=%v", normalized, err)
	}
	var fresh bool
	if err := db.QueryRow(ctx, `SELECT normalized_text='x^{2}' AND updated_at=created_at FROM mistakes WHERE id='old'`).Scan(&fresh); err != nil || !fresh {
		t.Fatalf("stale mistake text: %v", err)
	}

	// Switch away and back. Ignore obsolete diagnostics immediately, then
	// discard them on the already-ready worker path without another inference.
	exec("UPDATE providers SET embedding_model='obsolete' WHERE id='backfill'")
	other, err := agent.ResolveModelPolicy(ctx, db, env.box, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO search_index_failures(owner_id,corpus,source_id,target_space,reason,retryable)
	VALUES($1,'questions','new',$2,'obsolete',false),($1,'mistakes','old',$2,'obsolete',true)`, owner.ID, other.Space)
	var delayed queue.IndexVectorsArgs
	if err := json.Unmarshal(jobs[0], &delayed); err != nil {
		t.Fatal(err)
	}
	if err := worker.RunArgs(ctx, delayed); err != nil || calls.Load() != 318 {
		t.Fatalf("delayed backfill crossed spaces: %v, calls=%d", err, calls.Load())
	}
	exec("UPDATE providers SET embedding_model='encoder' WHERE id='backfill'")
	health(320, 0)
	rec := env.do(env.admin.Cookie, "POST", path+"/retry", nil)
	if rec.Code != 202 || !strings.Contains(rec.Body.String(), `"queued":0`) {
		t.Fatal(rec.Body.String())
	}
	if err := worker.RunArgs(ctx, queue.IndexVectorsArgs{OwnerID: owner.ID, QuestionIDs: []string{"new"}, MistakeIDs: []string{"old"}}); err != nil {
		t.Fatal(err)
	}
	var failures int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM search_index_failures").Scan(&failures); err != nil || failures != 0 || calls.Load() != 318 {
		t.Fatalf("stale failures=%d calls=%d err=%v", failures, calls.Load(), err)
	}
}
