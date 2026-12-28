package grader_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pgvector/pgvector-go"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

func TestPGTeacherM3ARoutes(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	teacherID, teacherTok := seedUserAndSession(t, env, "teacher_r1", "teacher")
	pid := seedProvider(t, env, teacherID, false, "gpt-helper")
	seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid, "helperProviderId": pid, "embeddingMode": "local"})

	now := time.Now().UTC().Truncate(time.Millisecond)
	clsID, batchID, subID, qrID, paperID, pqID, mistakeID :=
		uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("seed exec failed: %v\nsql: %s", err, sql)
		}
	}
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'初三2班','100002',$3)`, clsID, teacherID, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,'二次函数专题','math','[]'::jsonb,'[]'::jsonb,1,'done',$3,$3)`, paperID, teacherID, now)
	localVec := agent.LocalTextEmbedding1536("二次函数 抛物线 顶点坐标")
	pv := pgvector.NewVector(localVec)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, normalized_text, embedding, embedding_space, created_at, updated_at)
		VALUES ($1,$2,'verified','math','written',10,'求二次函数 $y=x^2-2x+3$ 的顶点坐标','(1,2)','配方法','二次函数 抛物线 顶点坐标',$3,$4,$5,$5)`,
		pqID, teacherID, &pv, agent.LocalEmbeddingSpace, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$1,$3,0,'1',10,$4,$4)`,
		pqID, paperID, teacherID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, provider_id, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'二次函数测验',$3,$4,$5,'','[]'::jsonb,'',$6)`, batchID, teacherID, clsID, paperID, pid, now)
	mustExec(`INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, total_score, max_score, created_at, updated_at)
		VALUES ($1,$2,'王小明','[]'::jsonb,1,'done',4,10,$3,$3)`, subID, batchID, now)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, error_tag, updated_at)
		VALUES ($1,$2,$3,0,'1',1,'[1]'::jsonb,'partial',4,10,'ok','(1,3)','配方符号错了','calculation',$4)`, qrID, subID, pqID, now)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, title, stem_latex, student_wrong_latex, analysis_latex, normalized_text, embedding, embedding_space, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'二次函数顶点','求二次函数 $y=x^2-2x+3$ 的顶点坐标','(1,3)','配方法 $y=(x-1)^2+2$','二次函数 抛物线 顶点坐标',$5,$6,$7,$7)`,
		mistakeID, teacherID, qrID, pqID, &pv, agent.LocalEmbeddingSpace, now)

	// Configurable mock AI ask function
	var modeMu sync.Mutex
	hintBlockCh := make(chan struct{})
	hintStartedCh := make(chan struct{}, 4)
	hintMode := "normal"

	askStub := func(callCtx context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		meta := agent.AIMeta{Model: "gpt-helper", CallID: uuid.NewString(), InputTokens: 20, OutputTokens: 15, CostUsd: 0.001}
		if req.OnMeta != nil {
			req.OnMeta(meta)
		}
		sp := req.SystemPrompt
		switch {
		case strings.Contains(sp, "页序识别助手"):
			raw := map[string]any{
				"pages": []map[string]any{
					{"index": 0, "suggestedOrder": 2, "pageLabel": "第2页", "questionRange": "9-16", "rotationDeg": 0, "confidence": 0.95, "reason": "页脚显示第2页"},
					{"index": 1, "suggestedOrder": 1, "pageLabel": "第1页", "questionRange": "1-8", "rotationDeg": 90, "confidence": 0.98, "reason": "卷头在第1页"},
				},
				"note": "已按卷头重排",
			}
			v, err := req.Validate(raw)
			return &agent.RunResult{Data: v, Meta: meta}, err
		case strings.Contains(sp, "中学数学教研员"):
			raw := map[string]any{
				"overview": "整体掌握良好，配方法需加强。",
				"weakQuestions": []map[string]any{
					{"questionNo": "1", "errorRate": 0.6, "issue": "符号出错", "advice": "强化配方步骤"},
				},
				"attentionStudents": []map[string]any{{"label": "王小明", "reason": "计算粗心"}},
				"teachingAdvice":    []string{"复习配方法"},
			}
			v, err := req.Validate(raw)
			return &agent.RunResult{Data: v, Meta: meta}, err
		case sp == "rerank mistakes":
			select {
			case <-callCtx.Done():
				return nil, callCtx.Err()
			case <-time.After(550 * time.Millisecond):
			}
			return &agent.RunResult{Data: map[string]any{"ids": []string{mistakeID}}, Meta: meta}, nil
		case strings.Contains(sp, "拍照搜题助手"):
			raw := map[string]any{"queryText": "二次函数 抛物线 顶点坐标", "summary": "二次函数顶点求解"}
			v, err := req.Validate(raw)
			return &agent.RunResult{Data: v, Meta: meta}, err
		case strings.Contains(sp, "订正作答"):
			raw := map[string]any{"verdict": "correct", "summary": "配方与顶点坐标完全正确", "missingPoints": []string{}, "suggestMastered": true}
			v, err := req.Validate(raw)
			return &agent.RunResult{Data: v, Meta: meta}, err
		case strings.Contains(sp, "防泄题互动辅导"):
			modeMu.Lock()
			m := hintMode
			modeMu.Unlock()
			switch m {
			case "block":
				hintStartedCh <- struct{}{}
				select {
				case <-hintBlockCh:
				case <-callCtx.Done():
					return nil, callCtx.Err()
				}
			case "timeout":
				return nil, context.DeadlineExceeded
			case "bad_output":
				return &agent.RunResult{Data: map[string]any{"hint": "   ", "stepStatus": "invalid"}, Meta: meta}, nil
			}
			raw := map[string]any{"hint": "先尝试把 $x^2-2x$ 配方成完全平方式。", "stepStatus": "guidance", "nextPrompt": "写出配方后的形式"}
			v, err := req.Validate(raw)
			return &agent.RunResult{Data: v, Meta: meta}, err
		case strings.Contains(sp, "变式练习"):
			raw := map[string]any{"stemLatex": "求 $y=x^2-4x+5$ 的顶点", "answerLatex": "$(2,1)$", "analysisLatex": "$y=(x-2)^2+1$"}
			v, err := req.Validate(raw)
			return &agent.RunResult{Data: v, Meta: meta}, err
		}
		return &agent.RunResult{Data: map[string]any{}, Meta: meta}, nil
	}

	srv := newTestHTTPServer(t, env, askStub)
	h := srv.Handler()
	imgB64 := makeTinyJPEGBase64(t)

	// Route #1: POST /api/tools/sort-pages
	rec := doAuthedJSON(t, h, "POST", "/api/tools/sort-pages", teacherTok, map[string]any{
		"pages": []map[string]any{
			{"index": 0, "name": "a.jpg", "mime": "image/jpeg", "data": imgB64},
			{"index": 1, "name": "b.jpg", "mime": "image/jpeg", "data": imgB64},
		},
	})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"order":[1,0]`) {
		t.Fatalf("sort-pages = %d %s", rec.Code, rec.Body.String())
	}

	// Route #2: POST /api/batches/:id/summary
	rec = doAuthedJSON(t, h, "POST", "/api/batches/"+batchID+"/summary", teacherTok, map[string]any{})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "配方法") {
		t.Fatalf("batch summary = %d %s", rec.Code, rec.Body.String())
	}

	// Route #3: POST /api/mistakes/search (keyword, hybrid, rerank)
	for _, mode := range []string{"keyword", "hybrid", "rerank"} {
		rec = doAuthedJSON(t, h, "POST", "/api/mistakes/search", teacherTok, map[string]any{
			"q": "二次函数 顶点", "mode": mode, "classId": clsID, "limit": 10,
		})
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), mistakeID) || !strings.Contains(rec.Body.String(), `"matchMeta"`) {
			t.Fatalf("mistakes/search (%s) = %d %s", mode, rec.Code, rec.Body.String())
		}
	}

	// Two eligible candidates force the real rerank path (singletons skip it).
	mustExec(`INSERT INTO mistakes(id,owner_id,title,stem_latex,normalized_text,embedding,embedding_space,created_at,updated_at)
		VALUES($1,$2,'二次函数','二次函数顶点','二次函数顶点',$3,$4,$5,$5)`, uuid.NewString(), teacherID, &pv, agent.LocalEmbeddingSpace, now)
	rec = doAuthedJSON(t, h, "POST", "/api/mistakes/search", teacherTok, map[string]any{"q": "二次函数", "mode": "rerank"})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "ai_rerank") {
		t.Fatalf("slow mistake rerank: %d %s", rec.Code, rec.Body.String())
	}

	// Route #4: POST /api/mistakes/search-by-image
	rec = doAuthedJSON(t, h, "POST", "/api/mistakes/search-by-image", teacherTok, map[string]any{
		"imageData": imgB64, "imageMime": "image/jpeg", "classId": clsID, "limit": 10,
	})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), mistakeID) || !strings.Contains(rec.Body.String(), `"image"`) {
		t.Fatalf("mistakes/search-by-image = %d %s", rec.Code, rec.Body.String())
	}

	// Route #5 must return the original even with no vectors and stale normalized text.
	for _, mode := range []string{"off", "local"} {
		seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid, "helperProviderId": pid, "embeddingMode": mode})
		rec = doAuthedJSON(t, h, "POST", "/api/mistakes/"+mistakeID+"/index", teacherTok, nil)
		var result struct{ Candidates []struct{ ID string } }
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &result) != nil || len(result.Candidates) != 1 || result.Candidates[0].ID != pqID {
			t.Fatalf("mistakes/:id/index (%s) = %d %s", mode, rec.Code, rec.Body.String())
		}
	}

	// Route #6: POST /api/mistakes/:id/corrections/check
	rec = doAuthedJSON(t, h, "POST", "/api/mistakes/"+mistakeID+"/corrections/check", teacherTok, map[string]any{
		"answer": "$y=(x-1)^2+2$，顶点为 $(1,2)$",
	})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"suggestMastered":true`) {
		t.Fatalf("mistakes/:id/corrections/check = %d %s", rec.Code, rec.Body.String())
	}

	// Route #7: POST /api/mistakes/:id/hint (normal + concurrent 429 + 504 + 499 + 502)
	rec = doAuthedJSON(t, h, "POST", "/api/mistakes/"+mistakeID+"/hint", teacherTok, map[string]any{"level": 1})
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"stepStatus":"guidance"`) {
		t.Fatalf("mistakes/:id/hint = %d %s", rec.Code, rec.Body.String())
	}

	// Concurrent hint -> 429 lock
	modeMu.Lock()
	hintMode = "block"
	modeMu.Unlock()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = doAuthedJSON(t, h, "POST", "/api/mistakes/"+mistakeID+"/hint", teacherTok, map[string]any{"level": 1})
	}()
	<-hintStartedCh
	rec429 := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mistakeID+"/hint", teacherTok, map[string]any{"level": 2})
	close(hintBlockCh)
	wg.Wait()
	if rec429.Code != 429 {
		t.Fatalf("concurrent hint expected 429, got %d %s", rec429.Code, rec429.Body.String())
	}

	// Timeout -> 504
	modeMu.Lock()
	hintMode = "timeout"
	modeMu.Unlock()
	rec504 := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mistakeID+"/hint", teacherTok, map[string]any{"level": 1})
	if rec504.Code != 504 {
		t.Fatalf("timeout hint expected 504, got %d %s", rec504.Code, rec504.Body.String())
	}

	// Client cancel -> 499
	modeMu.Lock()
	hintMode = "block"
	hintBlockCh = make(chan struct{})
	modeMu.Unlock()
	cancelCtx, cancelReq := context.WithCancel(context.Background())
	req499 := httptest.NewRequest("POST", "/api/mistakes/"+mistakeID+"/hint", strings.NewReader(`{"level":1}`)).WithContext(cancelCtx)
	req499.Header.Set("Origin", "http://127.0.0.1:18083")
	req499.Header.Set("Content-Type", "application/json")
	req499.AddCookie(&http.Cookie{Name: "hongbi_session", Value: teacherTok})
	rec499 := httptest.NewRecorder()
	go func() {
		<-hintStartedCh
		cancelReq()
	}()
	h.ServeHTTP(rec499, req499)
	if rec499.Code != 499 {
		t.Fatalf("client-cancel hint expected 499, got %d %s", rec499.Code, rec499.Body.String())
	}

	// Bad output -> 502
	modeMu.Lock()
	hintMode = "bad_output"
	modeMu.Unlock()
	rec502 := doAuthedJSON(t, h, "POST", "/api/mistakes/"+mistakeID+"/hint", teacherTok, map[string]any{"level": 1})
	if rec502.Code != 502 {
		t.Fatalf("bad-output hint expected 502, got %d %s", rec502.Code, rec502.Body.String())
	}

	// Route #8: POST /api/mistakes/:id/similar
	rec = doAuthedJSON(t, h, "POST", "/api/mistakes/"+mistakeID+"/similar", teacherTok, nil)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `(2,1)`) {
		t.Fatalf("mistakes/:id/similar = %d %s", rec.Code, rec.Body.String())
	}
	var simRaw []byte
	_ = env.pool.QueryRow(ctx, `SELECT similar_items FROM mistakes WHERE id=$1`, mistakeID).Scan(&simRaw)
	if !strings.Contains(string(simRaw), `(2,1)`) {
		t.Fatalf("similar_items not persisted: %s", string(simRaw))
	}
}
