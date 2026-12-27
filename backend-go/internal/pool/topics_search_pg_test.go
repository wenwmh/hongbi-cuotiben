package pool_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func TestTopicsCRUDAndMistakeTopicIDsCleanup(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	// Student rejected with 403.
	if rec := env.do(env.student.Cookie, http.MethodGet, "/api/topics", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("student must get 403 on /api/topics, got %d", rec.Code)
	}

	// Create two topics for teacher1.
	rec1 := env.do(env.teacher1.Cookie, http.MethodPost, "/api/topics", map[string]string{"title": "勾股定理"})
	if rec1.Code != http.StatusCreated {
		t.Fatalf("create topic 1 failed: %d %s", rec1.Code, rec1.Body.String())
	}
	t1 := decodeJSON[pool.TopicView](t, rec1)

	rec2 := env.do(env.teacher1.Cookie, http.MethodPost, "/api/topics", map[string]string{"title": "二次函数"})
	if rec2.Code != http.StatusCreated {
		t.Fatalf("create topic 2 failed: %d %s", rec2.Code, rec2.Body.String())
	}
	t2 := decodeJSON[pool.TopicView](t, rec2)

	// Cross-teacher cannot patch or delete teacher1's topic.
	if rec := env.do(env.teacher2.Cookie, http.MethodPatch, "/api/topics/"+t1.ID, map[string]string{"title": "篡改"}); rec.Code != http.StatusForbidden {
		t.Fatalf("cross-teacher patch must 403, got %d", rec.Code)
	}
	if rec := env.do(env.teacher2.Cookie, http.MethodDelete, "/api/topics/"+t1.ID, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("cross-teacher delete must 403, got %d", rec.Code)
	}

	// Rename t1.
	recPatch := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/topics/"+t1.ID, map[string]string{"title": "勾股定理与逆定理"})
	if recPatch.Code != http.StatusOK {
		t.Fatalf("patch topic failed: %d %s", recPatch.Code, recPatch.Body.String())
	}
	if updated := decodeJSON[pool.TopicView](t, recPatch); updated.Title != "勾股定理与逆定理" {
		t.Fatalf("expected renamed title, got %s", updated.Title)
	}

	// Seed class owned by teacher1 so admin can list via ?classId=.
	classID := uuid.NewString()
	_, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, $2, '九年级一班', '112233', $3)`,
		classID, env.teacher1.ID, now,
	)
	if err != nil {
		t.Fatalf("insert class: %v", err)
	}
	recListAdm := env.do(env.admin.Cookie, http.MethodGet, "/api/topics?classId="+classID, nil)
	if recListAdm.Code != http.StatusOK {
		t.Fatalf("admin list topics by classId failed: %d", recListAdm.Code)
	}
	if list := decodeJSON[[]pool.TopicView](t, recListAdm); len(list) != 2 {
		t.Fatalf("expected 2 topics for teacher1 via classId, got %d", len(list))
	}

	// Seed 2 mistakes referencing [t1.ID, t2.ID] and a pool question linked to one mistake (for GET /questions?topicId=).
	qLinked := createSimplePoolQ(t, env, env.teacher1.Cookie, "勾股定理应用题")
	m1ID := uuid.NewString()
	m2ID := uuid.NewString()
	topicArr, _ := json.Marshal([]string{t1.ID, t2.ID})
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, topic_ids, created_at, updated_at)
		 VALUES ($1, $2, $3, '错题1', 'stem1', $4::jsonb, $5, $5),
		        ($6, $2, NULL, '错题2', 'stem2', $4::jsonb, $5, $5)`,
		m1ID, env.teacher1.ID, qLinked.ID, string(topicArr), now, m2ID,
	)
	if err != nil {
		t.Fatalf("seed mistakes with topic_ids: %v", err)
	}

	// Filter GET /api/questions?topicId=t1.ID hits qLinked!
	recByTopic := env.do(env.teacher1.Cookie, http.MethodGet, "/api/questions?topicId="+t1.ID, nil)
	byTopic := decodeJSON[pool.ListPoolQuestionsResponse](t, recByTopic)
	if byTopic.Total != 1 || len(byTopic.Items) != 1 || byTopic.Items[0].ID != qLinked.ID {
		t.Fatalf("GET /api/questions?topicId failed: %+v", byTopic)
	}

	// Delete t1 -> cleans t1.ID from both mistakes' topic_ids JSONB while keeping t2.ID!
	recDel := env.do(env.teacher1.Cookie, http.MethodDelete, "/api/topics/"+t1.ID, nil)
	if recDel.Code != http.StatusNoContent {
		t.Fatalf("delete topic failed: %d %s", recDel.Code, recDel.Body.String())
	}
	for _, mid := range []string{m1ID, m2ID} {
		var raw []byte
		if err := env.pg.Pool.QueryRow(ctx, `SELECT topic_ids FROM mistakes WHERE id = $1`, mid).Scan(&raw); err != nil {
			t.Fatalf("read mistake %s: %v", mid, err)
		}
		var ids []string
		_ = json.Unmarshal(raw, &ids)
		if len(ids) != 1 || ids[0] != t2.ID {
			t.Fatalf("expected mistake %s topic_ids=[%s], got %v", mid, t2.ID, ids)
		}
	}
}

func TestHybridSearchExternalOpenAIGeminiPyToolsFallbackAndTenantIsolation(t *testing.T) {
	// 1. Mock upstream serving: OpenAI /v1/embeddings (400 on dimensions, 200 without), Gemini :embedContent, and py-tools /embed/local.
	var openaiDimRejected atomic.Int32
	var openaiCalls, geminiCalls, pyCalls atomic.Int32
	var failUpstream atomic.Bool

	vecMath := pool.LocalTextEmbedding1536("勾股定理直角三角形斜边计算")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failUpstream.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"upstream down"}`))
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/embeddings"):
			openaiCalls.Add(1)
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if _, hasDim := body["dimensions"]; hasDim {
				openaiDimRejected.Add(1)
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"dimensions unsupported"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model": "text-embedding-3-small", "data": []map[string]any{{"embedding": vecMath}},
			})
		case strings.Contains(r.URL.Path, ":embedContent"):
			geminiCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"embedding": map[string]any{"values": vecMath},
			})
		case r.URL.Path == "/embed/local":
			pyCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"embedding": vecMath,
				"engine":    pool.LocalEmbeddingSpace, "kind": "lexical_hash", "dimensions": 1536,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: upstream.URL})
	if err != nil {
		t.Fatalf("new pytools client: %v", err)
	}
	var rerankCalls atomic.Int32
	env := setupPGEnv(t, envOpts{
		pyTools: pyClient,
		netOpts: netguard.Options{AllowLoopbackForTest: true},
		rerank: func(call context.Context, _, _ string, cands []pool.RerankCandidate, limit int) ([]string, error) {
			rerankCalls.Add(1)
			select {
			case <-call.Done():
				t.Errorf("rerank expired on vector budget: %v", call.Err())
				return nil, call.Err()
			case <-time.After(550 * time.Millisecond):
			}
			out := make([]string, 0, min(limit, len(cands)))
			for i := len(cands) - 1; i >= 0 && len(out) < limit; i-- {
				out = append(out, cands[i].ID)
			}
			return out, nil
		},
	})
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	// Seed teacher1 & teacher2 questions + papers for tenant isolation verification.
	qT1 := createSimplePoolQ(t, env, env.teacher1.Cookie, "已知直角三角形两直角边分别为 3 和 4，用勾股定理求斜边")
	qT2 := createSimplePoolQ(t, env, env.teacher2.Cookie, "教师二的勾股定理斜边私有题")
	pT1, _ := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "几何测试卷", "done", []string{qT1.ID})
	pT2, _ := seedPaperWithSlots(t, env.pg.Pool, env.teacher2.ID, "他师测试卷", "done", []string{qT2.ID})

	// 2. Test pytools /embed/local path + POST /api/questions/search + tenant isolation.
	recPQ := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/search", map[string]any{
		"q": "勾股定理斜边", "mode": "hybrid", "paperId": pT1, "limit": 10,
	})
	if recPQ.Code != http.StatusOK {
		t.Fatalf("POST /api/questions/search failed: %d %s", recPQ.Code, recPQ.Body.String())
	}
	pqHits := decodeJSON[[]pool.PaperQuestionView](t, recPQ)
	if len(pqHits) != 1 || pqHits[0].QuestionID == nil || *pqHits[0].QuestionID != qT1.ID || pqHits[0].MatchMeta == nil {
		t.Fatalf("unexpected paper question search hits: %+v", pqHits)
	}
	if pyCalls.Load() == 0 {
		t.Fatal("expected pytools /embed/local to be invoked")
	}
	// Cross-teacher paperId must return 403!
	if recCross := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/search", map[string]any{
		"q": "勾股定理", "mode": "hybrid", "paperId": pT2,
	}); recCross.Code != http.StatusForbidden {
		t.Fatalf("cross-teacher paper search must 403, got %d", recCross.Code)
	}

	// 3. Configure external OpenAI embedding provider for teacher1 (verify dimensions 400 fallback + SecretBox + netguard).
	provID := uuid.NewString()
	sealedKey, _ := env.box.Seal("sk-test-embed-key", provID)
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, embedding_model, encrypted_key, shared, created_at)
		 VALUES ($1, $2, 'mock-openai', 'openai-completions', $3, 'gpt-4o-mini', 'off', 'text-embedding-3-small', $4, false, $5)`,
		provID, env.teacher1.ID, upstream.URL+"/v1", sealedKey, now,
	)
	if err != nil {
		t.Fatalf("insert openai provider: %v", err)
	}
	_, _ = env.pg.Pool.Exec(ctx,
		`UPDATE users SET prefs = jsonb_build_object('embeddingMode','auto','embeddingProviderId',$1::text) WHERE id = $2`,
		provID, env.teacher1.ID,
	)

	_, _ = env.pg.Pool.Exec(ctx,
		`UPDATE questions SET embedding = $1::vector, embedding_space = $2 WHERE id = $3`,
		pool.FormatVectorLiteral(vecMath), agent.ExternalSpace(agent.ModelConfig{ProviderID: provID, API: "openai-completions", BaseURL: upstream.URL + "/v1", EmbeddingModel: "text-embedding-3-small"}), qT1.ID,
	)

	recExt := env.do(env.teacher1.Cookie, http.MethodPost, "/api/search", map[string]any{
		"q": "勾股定理斜边", "mode": "hybrid", "target": "questions", "limit": 10,
	})
	if recExt.Code != http.StatusOK {
		t.Fatalf("POST /api/search with OpenAI provider failed: %d %s", recExt.Code, recExt.Body.String())
	}
	extResp := decodeJSON[pool.ListPoolQuestionsResponse](t, recExt)
	if len(extResp.Items) != 1 || extResp.Items[0].ID != qT1.ID {
		t.Fatalf("expected teacher1's qT1 only (no teacher2 leak), got %+v", extResp.Items)
	}
	hasSemChannel := false
	if extResp.Items[0].MatchMeta != nil {
		for _, ch := range extResp.Items[0].MatchMeta.Channels {
			if ch == "semantic" {
				hasSemChannel = true
			}
		}
	}
	if !hasSemChannel {
		t.Fatalf("expected external vector space ext:<providerId>:<model> to match semantic channel, got %+v", extResp.Items[0].MatchMeta)
	}
	if openaiDimRejected.Load() == 0 || openaiCalls.Load() < 2 {
		t.Fatalf("expected OpenAI dimensions fallback retry: dimRejected=%d calls=%d", openaiDimRejected.Load(), openaiCalls.Load())
	}

	// 4. Switch provider to Gemini (:embedContent) and verify remote call works.
	_, _ = env.pg.Pool.Exec(ctx,
		`UPDATE providers SET api = 'google-generative-ai', base_url = $1, embedding_model = 'text-embedding-004' WHERE id = $2`,
		upstream.URL+"/v1beta", provID,
	)
	recGem := env.do(env.teacher1.Cookie, http.MethodPost, "/api/search", map[string]any{
		"q": "勾股定理", "mode": "hybrid",
	})
	if recGem.Code != http.StatusOK || geminiCalls.Load() != 0 {
		t.Fatalf("empty Gemini space must fall back to keyword: code=%d calls=%d", recGem.Code, geminiCalls.Load())
	}

	geminiSpace := agent.ExternalSpace(agent.ModelConfig{ProviderID: provID, API: "google-generative-ai", BaseURL: upstream.URL + "/v1beta", EmbeddingModel: "text-embedding-004"})
	if _, err := env.pg.Pool.Exec(ctx, "UPDATE questions SET embedding_space=$1 WHERE id=$2", geminiSpace, qT1.ID); err != nil {
		t.Fatal(err)
	}
	recGem = env.do(env.teacher1.Cookie, http.MethodPost, "/api/search", map[string]any{"q": "勾股定理", "mode": "hybrid"})
	if recGem.Code != 200 || geminiCalls.Load() == 0 {
		t.Fatalf("populated Gemini: %d calls=%d", recGem.Code, geminiCalls.Load())
	}

	// 5. Upstream failure (HTTP 500 on both external & pytools) gracefully degrades to pure pg_trgm (never 500!).
	failUpstream.Store(true)
	recDeg := env.do(env.teacher1.Cookie, http.MethodPost, "/api/search", map[string]any{
		"q": "勾股定理", "mode": "hybrid",
	})
	if recDeg.Code != http.StatusOK {
		t.Fatalf("expected graceful degradation to 200 on upstream 500, got %d %s", recDeg.Code, recDeg.Body.String())
	}
	degResp := decodeJSON[pool.ListPoolQuestionsResponse](t, recDeg)
	if len(degResp.Items) != 1 || degResp.Items[0].ID != qT1.ID {
		t.Fatalf("degraded pg_trgm search missed hit: %+v", degResp.Items)
	}

	// 6. Rerank mode invokes rerank hook and returns SearchWindowMeta.
	_ = createSimplePoolQ(t, env, env.teacher1.Cookie, "勾股定理变式练习题")
	recRerank := env.do(env.teacher1.Cookie, http.MethodGet, "/api/questions?q=勾股定理&mode=rerank&limit=5", nil)
	if recRerank.Code != http.StatusOK {
		t.Fatalf("rerank failed: %d %s", recRerank.Code, recRerank.Body.String())
	}
	rr := decodeJSON[pool.ListPoolQuestionsResponse](t, recRerank)
	if rerankCalls.Load() == 0 || !rr.Degraded || rr.SearchWindow == nil || rr.SearchWindow.Mode != "rerank" || !strings.Contains(recRerank.Body.String(), "ai_rerank") {
		t.Fatalf("expected rerank invoked with window metadata: calls=%d window=%+v", rerankCalls.Load(), rr.SearchWindow)
	}
}
