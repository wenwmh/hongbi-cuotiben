package pool_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

func TestVariantOfIDSelfReferentialDeleteZeroDeadlock(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	// Run multiple rounds of direct & detachUnused deletes where parent ID > child ID lexicographically
	// while concurrent transactions lock {child, parent} in COLLATE "C" ASC order (the exact AB-BA hazard).
	for round := 0; round < 6; round++ {
		parentID := fmt.Sprintf("q_z_parent_%d_%s", round, shortID())
		childID := fmt.Sprintf("q_a_child_%d_%s", round, shortID())
		for _, spec := range []struct {
			id       string
			parentOf *string
			stem     string
		}{
			{parentID, nil, fmt.Sprintf("母题 %d：$x+%d=0$", round, round)},
			{childID, &parentID, fmt.Sprintf("子变式 %d：$2x+%d=0$", round, round)},
		} {
			_, err := env.pg.Pool.Exec(ctx,
				`INSERT INTO questions (
				   id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
				   variant_of_id, normalized_text, created_at, updated_at
				 ) VALUES ($1, $2, 'verified', '数学', 'written', 5, $3, $4, $3, $5, $5)`,
				spec.id, env.teacher1.ID, spec.stem, spec.parentOf, now,
			)
			if err != nil {
				t.Fatalf("seed question %s: %v", spec.id, err)
			}
		}

		detach := round%2 == 1
		delURL := "/api/questions/" + parentID
		if detach {
			seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, fmt.Sprintf("变式联删卷_%d", round), "done", []string{parentID})
			delURL += "?detachUnused=true"
		}

		var wg sync.WaitGroup
		var delCode int
		var lockerErr error
		start := make(chan struct{})

		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			rec := env.do(env.teacher1.Cookie, http.MethodDelete, delURL, nil)
			delCode = rec.Code
		}()
		go func() {
			defer wg.Done()
			<-start
			tx, err := env.pg.Pool.Begin(ctx)
			if err != nil {
				lockerErr = err
				return
			}
			defer func() { _ = tx.Rollback(ctx) }()
			// Acquire locks in canonical COLLATE "C" order: childID < parentID.
			rows, err := tx.Query(ctx,
				`SELECT id FROM questions WHERE id = ANY($1::text[]) ORDER BY id COLLATE "C" ASC FOR UPDATE`,
				[]string{childID, parentID},
			)
			if err != nil {
				lockerErr = err
				return
			}
			for rows.Next() {
			}
			rows.Close()
			time.Sleep(15 * time.Millisecond)
			lockerErr = tx.Commit(ctx)
		}()

		close(start)
		wg.Wait()

		if lockerErr != nil {
			t.Fatalf("round %d concurrent COLLATE C locker failed (deadlock?): %v", round, lockerErr)
		}
		if delCode != http.StatusNoContent {
			t.Fatalf("round %d delete parent returned %d (want 204)", round, delCode)
		}
		var childParent *string
		if err := env.pg.Pool.QueryRow(ctx, `SELECT variant_of_id FROM questions WHERE id = $1`, childID).Scan(&childParent); err != nil {
			t.Fatalf("round %d query child: %v", round, err)
		}
		if childParent != nil {
			t.Fatalf("round %d expected child variant_of_id=NULL after parent delete, got %q", round, *childParent)
		}
	}
}

func TestPostNormalizationZodInvariantsAndLegacyPartsKind(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	// 1. Whitespace-only stemLatex rejected with 400.
	if rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"kind": "written", "stemLatex": "   \t\n ",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("whitespace stemLatex must 400, got %d %s", rec.Code, rec.Body.String())
	}

	// 2. 21 optionsJson expanding >20 structuredOptions rejected with 400.
	opts21 := make([]string, 21)
	for i := range opts21 {
		opts21[i] = fmt.Sprintf("选项 %d", i+1)
	}
	if rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"kind": "choice", "stemLatex": "超长选项测试", "optionsJson": opts21,
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("21 choice options expanding >20 structuredOptions must 400, got %d %s", rec.Code, rec.Body.String())
	}

	// 3. Part with whitespace-only stemLatex rejected with 400.
	if rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"kind": "written", "stemLatex": "复合题干",
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "maxScore": 5, "stemLatex": "  \n "},
		},
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("part whitespace stemLatex must 400, got %d %s", rec.Code, rec.Body.String())
	}

	// 4. Legacy row missing parts[].kind gets backfilled to "written" on PATCH instead of "".
	q := createSimplePoolQ(t, env, env.teacher1.Cookie, "遗留小问兼容测试")
	_, err := env.pg.Pool.Exec(ctx,
		`UPDATE questions SET kind = 'written', default_max_score = 5,
		        parts = '[{"id":"leg-1","partNo":"(1)","maxScore":5,"stemLatex":"求面积","answerLatex":"1"}]'::jsonb
		 WHERE id = $1`,
		q.ID,
	)
	if err != nil {
		t.Fatalf("seed legacy parts: %v", err)
	}
	// PATCH whitespace-only stemLatex rejected with 400.
	if rec := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+q.ID, map[string]any{
		"stemLatex": "   ",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("patch whitespace stemLatex must 400, got %d", rec.Code)
	}
	// PATCH analysisLatex preserves parts and backfills missing kind to "written".
	recPatch := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+q.ID, map[string]any{
		"analysisLatex": "更新解析",
	})
	if recPatch.Code != http.StatusOK {
		t.Fatalf("patch legacy parts row failed: %d %s", recPatch.Code, recPatch.Body.String())
	}
	var resp struct {
		Question pool.PoolQuestionView `json:"question"`
	}
	_ = json.Unmarshal(recPatch.Body.Bytes(), &resp)
	if len(resp.Question.Parts) != 1 || resp.Question.Parts[0].Kind != "written" {
		t.Fatalf("expected legacy part kind backfilled to written, got %+v", resp.Question.Parts)
	}
}

func TestSpatialRegionsCropKeyProtectedFromFigureCleanup(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	cropKey := "questions/spatial/protected-crop.png"
	_ = env.store.Put(ctx, cropKey, []byte("crop-bytes"))

	q1 := createSimplePoolQ(t, env, env.teacher1.Cookie, "带空间裁切溯源的母题")
	qOther := createSimplePoolQ(t, env, env.teacher1.Cookie, "保留溯源的目标题")
	_, _ = env.pg.Pool.Exec(ctx, `UPDATE questions SET figure_image_key = $1 WHERE id = $2`, cropKey, q1.ID)

	pageID := uuid.NewString()
	_, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key, created_at)
		 VALUES ($1, 'paper', $2, 'set-1', 1, 1000, 1400, 'pages/p1.png', 'pages/p1_prev.png', $3)`,
		pageID, uuid.NewString(), now,
	)
	if err != nil {
		t.Fatalf("insert document_page: %v", err)
	}
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, bbox_norm, crop_image_key, created_at, updated_at)
		 VALUES ($1, $2, 'question_stem_figure', $3, '[0,0,100,100]'::jsonb, $4, $5, $5)`,
		uuid.NewString(), pageID, qOther.ID, cropKey, now,
	)
	if err != nil {
		t.Fatalf("insert spatial_region: %v", err)
	}

	if rec := env.do(env.teacher1.Cookie, http.MethodDelete, "/api/questions/"+q1.ID, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("delete q1 failed: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := env.store.Get(ctx, cropKey, 1024); err != nil {
		t.Fatalf("crop_image_key referenced by spatial_regions must NOT be deleted: %v", err)
	}
}

func TestLockFreeOwnershipPreCheckTopicsAndVerify(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	q := createSimplePoolQ(t, env, env.teacher1.Cookie, "锁前归属校验测试题")
	recT := env.do(env.teacher1.Cookie, http.MethodPost, "/api/topics", map[string]string{"title": "锁前校验知识点"})
	topic := decodeJSON[pool.TopicView](t, recT)

	// Hold FOR UPDATE locks on both rows in a separate transaction.
	lockTx, err := env.pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin lockTx: %v", err)
	}
	defer func() { _ = lockTx.Rollback(ctx) }()
	if _, err := lockTx.Exec(ctx, `SELECT id FROM topics WHERE id = $1 FOR UPDATE`, topic.ID); err != nil {
		t.Fatalf("lock topic: %v", err)
	}
	if _, err := lockTx.Exec(ctx, `SELECT id FROM questions WHERE id = $1 FOR UPDATE`, q.ID); err != nil {
		t.Fatalf("lock question: %v", err)
	}

	// Teacher2 must get 403 immediately WITHOUT blocking on lockTx!
	done := make(chan struct{})
	go func() {
		defer close(done)
		if r := env.do(env.teacher2.Cookie, http.MethodPatch, "/api/topics/"+topic.ID, map[string]string{"title": "越权"}); r.Code != http.StatusForbidden {
			t.Errorf("cross-teacher PATCH topic want 403, got %d", r.Code)
		}
		if r := env.do(env.teacher2.Cookie, http.MethodDelete, "/api/topics/"+topic.ID, nil); r.Code != http.StatusForbidden {
			t.Errorf("cross-teacher DELETE topic want 403, got %d", r.Code)
		}
		if r := env.do(env.teacher2.Cookie, http.MethodPost, "/api/questions/"+q.ID+"/verify", nil); r.Code != http.StatusForbidden {
			t.Errorf("cross-teacher verify want 403, got %d", r.Code)
		}
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("cross-teacher 403 blocked on FOR UPDATE row lock instead of lock-free pre-check")
	}
}

func TestSharedProviderOrderingProviderModeFallbackRerankPaperQuestionsAndForkInheritEmbed(t *testing.T) {
	vecMath := pool.LocalTextEmbedding1536("三角函数正弦余弦公式")
	var extCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		extCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"model": "text-embedding-3-small", "data": []map[string]any{{"embedding": vecMath}},
		})
	}))
	defer upstream.Close()

	var pqRerankCalls atomic.Int32
	env := setupPGEnv(t, envOpts{
		netOpts: netguard.Options{AllowLoopbackForTest: true},
		rerank: func(call context.Context, _, _ string, cands []pool.RerankCandidate, limit int) ([]string, error) {
			pqRerankCalls.Add(1)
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

	// 1. embeddingMode="provider" with NO external provider -> POST /api/questions does not write local embedding, search still returns lexical results.
	_, _ = env.pg.Pool.Exec(ctx, `UPDATE users SET prefs = '{"embeddingMode":"provider"}'::jsonb WHERE id = $1`, env.teacher1.ID)
	qProv := createSimplePoolQ(t, env, env.teacher1.Cookie, "仅外部向量模式测试题：三角函数")
	if qProv.HasEmbedding {
		t.Fatalf("embeddingMode=provider with no external provider must NOT write local embedding: %+v", qProv)
	}
	if literal := env.do(env.teacher1.Cookie, http.MethodPost, "/api/search", map[string]any{
		"q": "三角函数", "mode": "hybrid", "target": "questions",
	}); literal.Code != http.StatusOK || !strings.Contains(literal.Body.String(), qProv.ID) {
		t.Fatalf("embeddingMode=provider without provider must find by text, got %d %s", literal.Code, literal.Body.String())
	}

	// 2. Shared providers: older chat-only admin provider (no embedding_model) + newer admin provider WITH broken key + valid admin provider WITH embedding_model.
	chatOnlyID := uuid.NewString()
	brokenID := uuid.NewString()
	validID := uuid.NewString()
	sealedChat, _ := env.box.Seal("sk-chat", chatOnlyID)
	sealedValid, _ := env.box.Seal("sk-valid-embed", validID)
	_, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, embedding_model, encrypted_key, shared, created_at)
		 VALUES ($1, $2, 'chat-only', 'openai-completions', $3, 'gpt-4o', 'off', NULL, $4, true, $5),
		        ($6, $2, 'broken-emb', 'openai-completions', $3, 'gpt-4o', 'off', 'text-embedding-3-small', 'corrupted-ciphertext', true, $7),
		        ($8, $2, 'good-emb', 'openai-completions', $3, 'gpt-4o', 'off', 'text-embedding-3-small', $9, true, $10)`,
		chatOnlyID, env.admin.ID, upstream.URL+"/v1", sealedChat, now.Add(-2*time.Hour),
		brokenID, now,
		validID, sealedValid, now.Add(-1*time.Hour),
	)
	if err != nil {
		t.Fatalf("seed shared providers: %v", err)
	}

	extSpace := agent.ExternalSpace(agent.ModelConfig{ProviderID: validID, API: "openai-completions", BaseURL: upstream.URL + "/v1", EmbeddingModel: "text-embedding-3-small"})
	_, _ = env.pg.Pool.Exec(ctx,
		`UPDATE questions SET embedding = $1::vector, embedding_space = $2 WHERE id = $3`,
		pool.FormatVectorLiteral(vecMath), extSpace, qProv.ID,
	)

	recShared := env.do(env.teacher1.Cookie, http.MethodPost, "/api/search", map[string]any{
		"q": "三角函数", "mode": "hybrid", "target": "questions",
	})
	if recShared.Code != http.StatusOK || extCalls.Load() == 0 {
		t.Fatalf("shared valid embedding provider should succeed: code=%d calls=%d body=%s", recShared.Code, extCalls.Load(), recShared.Body.String())
	}

	// 3. fork_variant with !textChanged synchronously inherits live.embedding and live.embedding_space!
	recFork := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qProv.ID, map[string]any{
		"editMode":      "fork_variant",
		"analysisLatex": "仅改解析，不改题干",
	})
	if recFork.Code != http.StatusOK {
		t.Fatalf("fork_variant failed: %d %s", recFork.Code, recFork.Body.String())
	}
	var forkResp struct {
		Question pool.PoolQuestionView `json:"question"`
		Forked   bool                  `json:"forked"`
	}
	_ = json.Unmarshal(recFork.Body.Bytes(), &forkResp)
	if !forkResp.Forked || !forkResp.Question.HasEmbedding || forkResp.Question.EmbeddingSpace != extSpace {
		t.Fatalf("expected forked variant to inherit external embedding: hasEmb=%v space=%q want=%q",
			forkResp.Question.HasEmbedding, forkResp.Question.EmbeddingSpace, extSpace)
	}

	// 4. POST /api/questions/search rerank + POST /api/search paper_questions offset + empty paperId 400!
	_, _ = env.pg.Pool.Exec(ctx, `UPDATE users SET prefs = '{"embeddingMode":"local"}'::jsonb WHERE id = $1`, env.teacher1.ID)
	q1 := createSimplePoolQ(t, env, env.teacher1.Cookie, "立体几何体积计算题一")
	q2 := createSimplePoolQ(t, env, env.teacher1.Cookie, "立体几何体积计算题二")
	paperID, _ := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "立体几何卷", "done", []string{q1.ID, q2.ID})

	// Empty paperId must return 400!
	if rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/search", map[string]any{
		"q": "立体几何", "mode": "hybrid", "paperId": "",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty paperId on /api/questions/search must 400, got %d", rec.Code)
	}
	if rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/search", map[string]any{
		"q": "立体几何", "mode": "hybrid", "target": "paper_questions", "paperId": "",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty paperId on /api/search must 400, got %d", rec.Code)
	}

	// Rerank on POST /api/questions/search invokes rerank hook and returns ai_rerank channel!
	recRR := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/search", map[string]any{
		"q": "立体几何", "mode": "rerank", "paperId": paperID, "limit": 10,
	})
	if recRR.Code != http.StatusOK {
		t.Fatalf("paper_questions rerank failed: %d %s", recRR.Code, recRR.Body.String())
	}
	rrItems := decodeJSON[[]pool.PaperQuestionView](t, recRR)
	if pqRerankCalls.Load() == 0 || len(rrItems) != 2 || rrItems[0].MatchMeta == nil || !strings.Contains(rrItems[0].MatchMeta.Reason, "AI 语义精排") {
		t.Fatalf("expected paper_questions rerank invoked with ai_rerank metadata: calls=%d items=%+v", pqRerankCalls.Load(), rrItems)
	}

	// Offset pagination on POST /api/search target=paper_questions!
	recOff := env.do(env.teacher1.Cookie, http.MethodPost, "/api/search", map[string]any{
		"q": "立体几何", "mode": "keyword", "target": "paper_questions", "paperId": paperID, "limit": 1, "offset": 1,
	})
	if recOff.Code != http.StatusOK {
		t.Fatalf("paper_questions offset search failed: %d %s", recOff.Code, recOff.Body.String())
	}
	var offResp struct {
		Items []pool.PaperQuestionView `json:"items"`
		Total int                      `json:"total"`
	}
	_ = json.Unmarshal(recOff.Body.Bytes(), &offResp)
	if offResp.Total != 2 || len(offResp.Items) != 1 {
		t.Fatalf("expected total=2 len=1 with offset=1, got total=%d len=%d", offResp.Total, len(offResp.Items))
	}
}
