package pool_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

func TestIndexHealthRetryPermissionsAndCAS(t *testing.T) {
	opts := netguard.Options{AllowLoopbackForTest: true}
	env := setupPGEnv(t, envOpts{netOpts: opts})
	ctx := context.Background()
	db := env.pg.Pool
	owner := env.teacher1
	var status, calls atomic.Int32
	status.Store(429)
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch code := status.Load(); code {
		case -1:
			var request struct{ Input string }
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				t.Error(err)
				return
			}
			stem, _, _ := strings.Cut(request.Input, " ")
			switch stem {
			case "永久失败":
				http.Error(w, "invalid", http.StatusUnauthorized)
				return
			case "临时失败":
				http.Error(w, "busy", http.StatusTooManyRequests)
				return
			}
		case 429, 401:
			http.Error(w, "sensitive upstream detail", int(code))
			return
		case 0:
			entered <- struct{}{}
			select {
			case <-release:
			case <-time.After(4 * time.Second):
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"model": "encoder", "data": []map[string]any{{"embedding": agent.LocalTextEmbedding1536("几何")}}})
	}))
	defer server.Close()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	sealed, err := env.box.Seal("fixture-key", "provider")
	if err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO providers(id,owner_id,name,api,base_url,model,embedding_model,encrypted_key,created_at)
 VALUES('provider',$1,'test','openai-completions',$2,'chat','encoder',$3,now())`, owner.ID, server.URL, sealed)
	exec(`UPDATE users SET prefs='{"embeddingMode":"auto","embeddingProviderId":"provider"}' WHERE id=$1`, owner.ID)
	question := createSimplePoolQ(t, env, owner.Cookie, "几何直角三角形")
	other := createSimplePoolQ(t, env, env.teacher2.Cookie, "几何直角三角形")
	worker := extract.IndexVectorsWorker{Pool: db, Box: env.box, Gateway: agent.NewModelGateway(opts)}
	args := queue.IndexVectorsArgs{OwnerID: owner.ID, QuestionIDs: []string{question.ID, question.ID, other.ID}}
	var permanent *river.JobCancelError
	if err := worker.RunArgs(ctx, args); err == nil || errors.As(err, &permanent) || !strings.Contains(err.Error(), "429") || calls.Load() != 1 {
		t.Fatalf("expected one retryable failure: %v calls=%d", err, calls.Load())
	}
	const path = "/api/admin/search-index"
	for _, user := range []testUser{owner, env.teacher2, env.student} {
		for _, op := range [][2]string{{"GET", path}, {"POST", path + "/retry"}} {
			rec := env.do(user.Cookie, op[0], op[1], nil)
			if rec.Code != 403 || strings.Contains(rec.Body.String(), "429") {
				t.Fatalf("access leaked: %d %s", rec.Code, rec.Body.String())
			}
		}
	}
	health := func(ready, failed int) {
		t.Helper()
		rec := env.do(env.admin.Cookie, "GET", path, nil)
		var report struct {
			SemanticReady, SemanticTotal, Failed int
			BasicAvailable                       bool
		}
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &report) != nil || !report.BasicAvailable || report.SemanticTotal != 1 || report.SemanticReady != ready || report.Failed != failed || strings.Contains(rec.Body.String(), question.ID) || strings.Contains(rec.Body.String(), "sensitive") {
			t.Fatalf("health: %d %s", rec.Code, rec.Body.String())
		}
	}
	health(0, 1)
	status.Store(401)
	if err := worker.RunArgs(ctx, args); !errors.As(err, &permanent) {
		t.Fatalf("expected permanent authorization failure: %v", err)
	}
	for _, want := range []string{`"queued":1`, `"queued":0`} {
		rec := env.do(env.admin.Cookie, "POST", path+"/retry", nil)
		if rec.Code != 202 || !strings.Contains(rec.Body.String(), want) {
			t.Fatalf("retry: %d %s", rec.Code, rec.Body.String())
		}
	}
	var raw []byte
	if err := db.QueryRow(ctx, `SELECT args FROM river_job WHERE kind='index_vectors' AND args->>'force'='true'`).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var retry queue.IndexVectorsArgs
	if err := json.Unmarshal(raw, &retry); err != nil {
		t.Fatal(err)
	}
	status.Store(200)
	if err := worker.RunArgs(ctx, retry); err != nil {
		t.Fatal(err)
	}
	health(1, 0)
	// Concurrent options-only update, deliberately keeping stem and updated_at.
	retry.BackfillSpace = nil // Explicitly force a new indexing command for the CAS race.
	status.Store(0)
	done := make(chan error, 1)
	go func() { done <- worker.RunArgs(ctx, retry) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("inference did not start")
	}
	exec(`UPDATE questions SET options_json='["新选项"]',normalized_text='新选项',embedding=NULL,embedding_space='' WHERE id=$1`, question.ID)
	close(release)
	if err := <-done; err == nil || !strings.Contains(err.Error(), "superseded") {
		t.Fatalf("stale write: %v", err)
	}
	var unchanged bool
	if err := db.QueryRow(ctx, `SELECT embedding IS NULL AND normalized_text='新选项' AND updated_at=created_at FROM questions WHERE id=$1`, question.ID).Scan(&unchanged); err != nil || !unchanged {
		t.Fatalf("old snapshot overwrote edit: %v", err)
	}
	status.Store(200)
	if err := worker.RunArgs(ctx, args); err != nil {
		t.Fatal(err)
	}
	search := func() {
		t.Helper()
		rec := env.do(owner.Cookie, "GET", "/api/questions?q=几何直角三角形&mode=hybrid", nil)
		resp := decodeJSON[pool.ListPoolQuestionsResponse](t, rec)
		if rec.Code != 200 || len(resp.Items) != 1 || resp.Items[0].ID != question.ID || !resp.Degraded {
			t.Fatalf("fallback: %d %s", rec.Code, rec.Body.String())
		}
	}
	status.Store(429)
	search()
	// Force redelivery must retry only transient failures in a mixed batch.
	denied := createSimplePoolQ(t, env, owner.Cookie, "永久失败")
	busy := createSimplePoolQ(t, env, owner.Cookie, "临时失败")
	mixed := &river.Job[queue.IndexVectorsArgs]{
		JobRow: &rivertype.JobRow{Attempt: 1},
		Args:   queue.IndexVectorsArgs{OwnerID: owner.ID, Force: true, QuestionIDs: []string{question.ID, denied.ID, busy.ID}},
	}
	status.Store(-1)
	if err := worker.Work(ctx, mixed); err == nil || errors.As(err, &permanent) || !strings.Contains(err.Error(), "429") {
		t.Fatalf("mixed batch must retry: %v", err)
	}
	before := calls.Load()
	mixed.Attempt++
	status.Store(200)
	if err := worker.Work(ctx, mixed); !errors.As(err, &permanent) || calls.Load() != before+1 {
		t.Fatalf("redelivery: err=%v calls=%d", err, calls.Load()-before)
	}
	exec("DELETE FROM questions WHERE id IN ($1,$2)", denied.ID, busy.ID)
	health(1, 0)
	server.Close()
	search()
	exec("DELETE FROM questions WHERE id=$1", question.ID)
	if err := worker.RunArgs(ctx, args); err != nil {
		t.Fatal(err)
	}
}
