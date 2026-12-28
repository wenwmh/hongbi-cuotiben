package pool_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

const generationPath = "/api/admin/search-index/generations"

func TestUnifiedStableLegacyPagination(t *testing.T) {
	env := setupPGEnv(t)
	ctx, db, owner := context.Background(), env.pg.Pool, env.teacher1
	_, err := db.Exec(ctx, `INSERT INTO questions(id,owner_id,stem_latex,created_at,updated_at)
 SELECT 'page-'||n,$1,'二次函数 x²',now(),now() FROM generate_series(1,107) n`, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(ctx, `INSERT INTO questions(id,owner_id,pool_status,stem_latex,normalized_text,created_at,updated_at)
 VALUES('draft',$1,'incomplete','二次函数','二次函数',now(),now())`, owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for i := 1; i <= 107; i++ {
		ids = append(ids, fmt.Sprintf("page-%d", i))
	}
	slices.Sort(ids)
	paper, _ := seedPaperWithSlots(t, db, owner.ID, "甲", "done", ids)
	seedPaperWithSlots(t, db, owner.ID, "乙", "done", ids[:1])
	// Activate without embeddings for incomplete rows, which are outside this corpus.
	cmd := map[string]string{"ownerId": owner.ID, "action": "build", "corpus": "questions"}
	gen := decodeJSON[[]pool.GenerationCoverage](t, env.do(env.admin.Cookie, "POST", generationPath, cmd))[0]
	worker := extract.IndexVectorsWorker{Pool: db, Box: env.box}
	for range ids {
		if found, err := worker.IndexGeneration(ctx, "", "", ""); err != nil || !found {
			t.Fatalf("index: %v %v", found, err)
		}
	}
	cmd["action"], cmd["generationId"] = "activate", gen.ID
	if rec := env.do(env.admin.Cookie, "POST", generationPath, cmd); rec.Code != 200 {
		t.Fatal(rec.Body.String())
	}
	for _, offset := range []int{0, 50, 100, 125} {
		want := ids[min(offset, len(ids)):min(offset+50, len(ids))]
		rec := env.do(owner.Cookie, "POST", "/api/search", map[string]any{"target": "paper_questions", "mode": "keyword", "q": "二次函数", "offset": offset, "limit": 50, "paperId": paper})
		if rec.Code != 200 {
			t.Fatal(rec.Body.String())
		}
		papers := decodeJSON[struct {
			Items []pool.PaperQuestionView
			Total int
		}](t, rec)
		if len(papers.Items) != len(want) || papers.Total != len(ids) {
			t.Fatalf("papers offset %d: %d/%d", offset, len(papers.Items), papers.Total)
		}
		for i, hit := range papers.Items {
			if *hit.QuestionID != want[i] || len(hit.Occurrences) != 1 || hit.PaperID != paper {
				t.Fatalf("paper page %d: %+v", offset, hit)
			}
		}
		rec = env.do(owner.Cookie, "GET", fmt.Sprintf("/api/questions?structured=1&poolStatus=all&q=二次函数&limit=50&offset=%d", offset), nil)
		if rec.Code != 200 {
			t.Fatal(rec.Body.String())
		}
		bank := decodeJSON[pool.ListPoolQuestionsResponse](t, rec)
		if bank.Total != 108 || len(bank.Items) != min(50, max(0, 108-offset)) {
			t.Fatalf("bank offset %d: %d/%d", offset, len(bank.Items), bank.Total)
		}
		for i, hit := range bank.Items {
			if offset+i == 107 && hit.ID == "draft" {
				continue
			}
			if i >= len(want) || hit.ID != want[i] || hit.MatchMeta == nil {
				t.Fatalf("pool page %d: %+v", offset, hit)
			}
		}
		rec = env.do(owner.Cookie, "POST", "/api/v2/search", map[string]any{"scope": "occurrences", "intent": "original", "q": "x^2", "offset": offset, "limit": 50})
		if rec.Code != 200 {
			t.Fatal(rec.Body.String())
		}
		page := decodeJSON[pool.SearchPage](t, rec)
		if page.Total != len(ids) || page.HasMore != (offset+50 < len(ids)) || len(page.Items) != len(want) {
			t.Fatalf("v2 offset %d: %d/%d", offset, len(page.Items), page.Total)
		}
		for i, hit := range page.Items {
			if hit.ID != want[i] || len(hit.Evidence) == 0 || (offset+i == 0 && len(hit.Occurrences) != 2) {
				t.Fatalf("v2 page %d: %+v", offset, hit)
			}
		}
	}
}

func TestUnifiedModelChangeAndConcurrentEdit(t *testing.T) {
	t.Setenv("LOCAL_EMBED_MODEL", "encoder-1")
	const space = "fastembed:v3:encoder-1"
	entered, release := make(chan struct{}), make(chan struct{})
	var first sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		first.Do(func() {
			close(entered)
			select {
			case <-release:
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
			}
		})
		_ = json.NewEncoder(w).Encode(map[string]any{"kind": "semantic", "engine": space, "dimensions": 1536, "embedding": agent.LocalTextEmbedding1536("函数")})
	}))
	defer server.Close()
	py, err := pytools.NewClient(pytools.Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	env := setupPGEnv(t, envOpts{pyTools: py})
	ctx, db, owner := context.Background(), env.pg.Pool, env.teacher1
	worker := extract.IndexVectorsWorker{Pool: db, Box: env.box, PyTools: py}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO questions(id,owner_id,stem_latex,created_at,updated_at) VALUES('q',$1,'函数原题',now(),now())`, owner.ID)
	change := func(action, profile, id string, status int) []pool.GenerationCoverage {
		t.Helper()
		body := map[string]string{"ownerId": owner.ID, "corpus": "questions", "action": action, "profile": profile, "generationId": id}
		rec := env.do(env.admin.Cookie, "POST", generationPath, body)
		if rec.Code != status {
			t.Fatalf("%s: %d %s", action, rec.Code, rec.Body.String())
		}
		if status != 200 {
			return nil
		}
		return decodeJSON[[]pool.GenerationCoverage](t, rec)
	}
	drain := func() {
		t.Helper()
		for range 5 {
			found, err := worker.IndexGeneration(ctx, "", "", "")
			if err != nil {
				t.Fatal(err)
			}
			if !found {
				return
			}
		}
		t.Fatal("unexpected pending work")
	}
	search := func(channel string) {
		t.Helper()
		rec := env.do(owner.Cookie, "POST", "/api/v2/search", map[string]string{"scope": "pool", "intent": "find", "q": "函数"})
		page := decodeJSON[pool.SearchPage](t, rec)
		if len(page.Items) != 1 || page.Degraded != (channel == "") {
			t.Fatal(rec.Body.String())
		}
		for _, name := range []string{"vector", "hash"} {
			if slices.Contains(page.Items[0].Channels, name) != (name == channel) {
				t.Fatal(rec.Body.String())
			}
		}
	}
	exec(`INSERT INTO providers(id,owner_id,name,api,base_url,model,embedding_model,encrypted_key,created_at)
 VALUES('broken',$1,'test','openai-completions','https://example.invalid','chat','encoder','invalid',now())`, owner.ID)
	const broken = `UPDATE users SET prefs='{"embeddingMode":"provider","embeddingProviderId":"broken"}' WHERE id=$1`
	exec(broken, owner.ID)
	exec("UPDATE users SET disabled=true WHERE id=$1", owner.ID)
	change("build", "hash", "", 409)
	exec(`UPDATE users SET disabled=false,prefs='{"embeddingMode":"off"}' WHERE id=$1`, owner.ID)
	change("build", "hash", "", 409)
	exec(broken, owner.ID)
	change("build", "configured", "", 409)
	active := change("build", "hash", "", 200)[0]
	drain()
	change("activate", "", active.ID, 200)
	search("hash")
	exec(`UPDATE users SET prefs='{"embeddingMode":"local"}' WHERE id=$1`, owner.ID)
	building := change("build", "configured", "", 200)[1]
	if building.Space != space || active.Space != agent.LocalEmbeddingSpace {
		t.Fatal(active, building)
	}
	done := make(chan error, 1)
	go func() {
		_, err := worker.IndexGeneration(ctx, "", "", "")
		done <- err
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not start")
	}
	exec("UPDATE questions SET stem_latex='函数修订' WHERE id='q'")
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var stale int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM search_generation_embeddings WHERE generation_id=$1", building.ID).Scan(&stale); err != nil || stale != 0 {
		t.Fatalf("stale commit: %d %v", stale, err)
	}
	change("activate", "", building.ID, 409)
	drain()
	search("hash")
	t.Setenv("LOCAL_EMBED_MODEL", "encoder-2")
	change("activate", "", building.ID, 409)
	search("hash")
	t.Setenv("LOCAL_EMBED_MODEL", "encoder-1")
	change("activate", "", building.ID, 200)
	search("vector")
	t.Setenv("LOCAL_EMBED_MODEL", "encoder-2")
	search("")
	exec(broken, owner.ID)
	change("rollback", "", active.ID, 200)
	search("hash")
}

func TestUnifiedActivationWaitsForSourceTransaction(t *testing.T) {
	env := setupPGEnv(t)
	ctx, db, owner := context.Background(), env.pg.Pool, env.teacher1
	cmd := map[string]string{"action": "build", "ownerId": owner.ID, "corpus": "questions"}
	build := env.do(env.admin.Cookie, "POST", generationPath, cmd)
	g := decodeJSON[[]pool.GenerationCoverage](t, build)[0]
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `INSERT INTO questions(id,owner_id,stem_latex,created_at,updated_at) VALUES('late',$1,'异步写入',now(),now())`, owner.ID); err != nil {
		t.Fatal(err)
	}
	cmd["action"], cmd["generationId"] = "activate", g.ID
	done := make(chan int, 1)
	go func() { done <- env.do(env.admin.Cookie, "POST", generationPath, cmd).Code }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		var waiting bool
		err = db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database()))`).Scan(&waiting)
		if err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("activation failed to wait for uncommitted source")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if code := <-done; code != 409 {
		t.Fatalf("published with missing document: %d", code)
	}
}
