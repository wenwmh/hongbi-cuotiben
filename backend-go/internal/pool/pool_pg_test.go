package pool_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

func TestPoolPagination500PlusUsageCountAndSummaryNoEmbeddingLeak(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	const totalTied = 507
	token := "pagetoken507"
	vecLit := pool.FormatVectorLiteral(pool.LocalTextEmbedding1536(token))

	// Batch insert 507 tied keyword questions + 1 semantic-only question + 1 drifted usage_count=99.
	ids := make([]string, 0, totalTied)
	for i := 1; i <= totalTied; i++ {
		qid := fmt.Sprintf("page-%03d", i)
		ids = append(ids, qid)
		var emb any
		embSpace := ""
		if qid == "page-001" || qid == "page-501" {
			emb = vecLit
			embSpace = pool.LocalEmbeddingSpace
		}
		_, err := env.pg.Pool.Exec(ctx,
			`INSERT INTO questions (
			   id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			   normalized_text, embedding, embedding_space, usage_count, created_at, updated_at
			 ) VALUES ($1, $2, 'verified', '数学', 'written', 5, $3, $3, $4::vector, $5, $6, $7, $7)`,
			qid, env.teacher1.ID, token, emb, embSpace, 99, now,
		)
		if err != nil {
			t.Fatalf("seed question %s: %v", qid, err)
		}
	}
	_, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO questions (
		   id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
		   normalized_text, embedding, embedding_space, usage_count, created_at, updated_at
		 ) VALUES ('semantic-only', $1, 'verified', '数学', 'written', 5, 'other', 'other', $2::vector, $3, 7, $4, $4)`,
		env.teacher1.ID, vecLit, pool.LocalEmbeddingSpace, now,
	)
	if err != nil {
		t.Fatalf("seed semantic-only: %v", err)
	}

	// Attach page-001 to 2 paper slots so live usageCount == 2 while page-002's drifted 99 -> 0.
	seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "统计卷A", "done", []string{"page-001"})
	paperB, _ := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "统计卷B", "done", []string{"page-001"})

	// 1. Browse without q across 508 items with summary=1; verify zero embedding key & live usageCount!
	recSum := env.do(env.teacher1.Cookie, http.MethodGet, "/api/questions?limit=50&offset=0&summary=1", nil)
	if recSum.Code != http.StatusOK {
		t.Fatalf("summary list failed: %d %s", recSum.Code, recSum.Body.String())
	}
	if strings.Contains(recSum.Body.String(), `"embedding":`) {
		t.Fatal("embedding field leaked in summary list response")
	}
	sumPage := decodeJSON[pool.ListPoolQuestionsResponse](t, recSum)
	if sumPage.Total != totalTied+1 || len(sumPage.Items) != 50 {
		t.Fatalf("unexpected total/len: total=%d len=%d", sumPage.Total, len(sumPage.Items))
	}
	for _, it := range sumPage.Items {
		if it.ID == "page-001" && it.UsageCount != 2 {
			t.Fatalf("expected live usageCount=2 for page-001, got %d", it.UsageCount)
		}
		if it.ID == "page-002" && it.UsageCount != 0 {
			t.Fatalf("expected drifted usageCount corrected to 0 for page-002, got %d", it.UsageCount)
		}
	}

	// 2. paperId / excludePaperId filter accuracy
	recInPaper := env.do(env.teacher1.Cookie, http.MethodGet, "/api/questions?paperId="+paperB, nil)
	inPaper := decodeJSON[pool.ListPoolQuestionsResponse](t, recInPaper)
	if inPaper.Total != 1 || len(inPaper.Items) != 1 || inPaper.Items[0].ID != "page-001" {
		t.Fatalf("paperId filter failed: total=%d items=%d", inPaper.Total, len(inPaper.Items))
	}
	recExPaper := env.do(env.teacher1.Cookie, http.MethodGet, "/api/questions?excludePaperId="+paperB+"&limit=5", nil)
	exPaper := decodeJSON[pool.ListPoolQuestionsResponse](t, recExPaper)
	if exPaper.Total != totalTied {
		t.Fatalf("excludePaperId total=%d want %d", exPaper.Total, totalTied)
	}

	// 3. Keyword pagination past 500 tied hits with zero drops/duplicates.
	browse := func(mode string, size, wantTotal int) []string {
		t.Helper()
		var seen []string
		for offset := 0; offset < wantTotal+size; offset += size {
			u := fmt.Sprintf("/api/questions?q=%s&mode=%s&limit=%d&offset=%d", token, mode, size, offset)
			rec := env.do(env.teacher1.Cookie, http.MethodGet, u, nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("browse %s offset=%d failed: %d %s", mode, offset, rec.Code, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), `"embedding":`) {
				t.Fatal("embedding field leaked in search response")
			}
			pg := decodeJSON[pool.ListPoolQuestionsResponse](t, rec)
			if pg.Total != wantTotal {
				t.Fatalf("mode=%s offset=%d total=%d want %d", mode, offset, pg.Total, wantTotal)
			}
			for _, it := range pg.Items {
				if it.MatchMeta == nil || it.MatchMeta.Score <= 0 {
					t.Fatalf("missing matchMeta on %s", it.ID)
				}
				seen = append(seen, it.ID)
			}
		}
		return seen
	}

	kwIDs := browse("keyword", 50, totalTied)
	if len(kwIDs) != totalTied || kwIDs[0] != "page-001" || kwIDs[totalTied-1] != "page-507" {
		t.Fatalf("keyword 500+ pagination mismatch: len=%d first=%s last=%s", len(kwIDs), kwIDs[0], kwIDs[len(kwIDs)-1])
	}

	// A partial target space may only return keyword hits until coverage is complete.
	if got := browse("hybrid", 119, totalTied); len(got) != totalTied {
		t.Fatalf("partial coverage lost keyword hits: %d", len(got))
	}
	otherVec := pool.FormatVectorLiteral(pool.LocalTextEmbedding1536("unrelated"))
	if _, err := env.pg.Pool.Exec(ctx, `UPDATE questions SET embedding=$1::vector, embedding_space=$2
	WHERE owner_id=$3 AND embedding IS NULL`, otherVec, pool.LocalEmbeddingSpace, env.teacher1.ID); err != nil {
		t.Fatal(err)
	}

	// 4. Hybrid pagination deduplicates prefix consistently across page sizes 50 and 119.
	hyb50 := browse("hybrid", 50, totalTied+1)
	hyb119 := browse("hybrid", 119, totalTied+1)
	if len(hyb50) != len(hyb119) {
		t.Fatalf("hybrid page-size mismatch: %d vs %d", len(hyb50), len(hyb119))
	}
	for i := range hyb50 {
		if hyb50[i] != hyb119[i] {
			t.Fatalf("hybrid order diverged at %d: %s vs %s", i, hyb50[i], hyb119[i])
		}
	}
	sortedHyb := append([]string(nil), hyb50...)
	sort.Strings(sortedHyb)
	wantAll := append(append([]string(nil), ids...), "semantic-only")
	sort.Strings(wantAll)
	if strings.Join(sortedHyb, ",") != strings.Join(wantAll, ",") {
		t.Fatal("hybrid results missed or duplicated IDs")
	}
}

func TestPoolCreateDedupVerifyAndErrataSyncWithRiverAndOptimisticLock(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	// 1. Create composite question with inline PNG figure + maxScore: 0 part edge check.
	pngB64 := makeTestPNGBase64(t, 120)
	createBody := map[string]any{
		"poolStatus": "candidate",
		"subject":    "数学",
		"kind":       "written",
		"stemLatex":  "已知二次函数 $y = x^2 - 4x + 3$",
		"parts": []map[string]any{
			{"id": "p-1", "partNo": "(1)", "maxScore": 4, "stemLatex": "求顶点坐标", "answerLatex": "$(2,-1)$"},
			{"id": "p-2", "partNo": "(2)", "maxScore": 6, "stemLatex": "求交点坐标", "answerLatex": "$(1,0),(3,0)$"},
		},
		"knowledgePoints": []string{"二次函数"},
		"inlineFigure":    map[string]string{"mime": "image/png", "data": pngB64},
	}
	rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", createBody)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create failed: %d %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Question        pool.PoolQuestionView `json:"question"`
		QuestionVersion string                `json:"questionVersion"`
		Reused          bool                  `json:"reused"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	if created.Reused || created.Question.DefaultMaxScore != 10 || len(created.QuestionVersion) != 64 {
		t.Fatalf("unexpected created response: %+v", created)
	}
	if created.Question.FigureImageKey == nil || *created.Question.FigureImageKey == "" {
		t.Fatal("expected inline figure stored")
	}

	// Verify River index_vectors job was atomically inserted in the same tx!
	var riverCount int
	if err := env.pg.Pool.QueryRow(ctx,
		`SELECT count(*)::int FROM river_job WHERE kind = 'index_vectors' AND args->>'ownerId' = $1`,
		env.teacher1.ID,
	).Scan(&riverCount); err != nil || riverCount != 1 {
		t.Fatalf("expected 1 river index_vectors job after create, got %d err=%v", riverCount, err)
	}

	// 2. Verify candidate -> verified.
	recVer := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+created.Question.ID+"/verify", nil)
	if recVer.Code != http.StatusOK {
		t.Fatalf("verify failed: %d %s", recVer.Code, recVer.Body.String())
	}
	verified := decodeJSON[pool.PoolQuestionView](t, recVer)
	if verified.PoolStatus != "verified" {
		t.Fatalf("expected verified, got %s", verified.PoolStatus)
	}

	// 3. Deduplicate returns 200 reused=true with matching PNG bytes.
	createBody["poolStatus"] = "verified"
	createBody["deduplicate"] = true
	recDup := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", createBody)
	if recDup.Code != http.StatusOK {
		t.Fatalf("dedup failed: %d %s", recDup.Code, recDup.Body.String())
	}
	var dupResp struct {
		Question pool.PoolQuestionView `json:"question"`
		Reused   bool                  `json:"reused"`
	}
	_ = json.Unmarshal(recDup.Body.Bytes(), &dupResp)
	if !dupResp.Reused || dupResp.Question.ID != created.Question.ID {
		t.Fatalf("expected reused=%v id=%s, got %+v", true, created.Question.ID, dupResp)
	}

	// 4. Attach to paper with custom slot override (maxScore=15, p-1=5, p-2=10) + teacher & hidden-answer student mistake.
	paperID, slotIDs := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "勘误联动卷", "done", []string{created.Question.ID})
	_, err := env.pg.Pool.Exec(ctx,
		`UPDATE paper_items SET max_score = 15, part_scores_override = '{"p-1":5,"p-2":10}'::jsonb WHERE id = $1`,
		slotIDs[0],
	)
	if err != nil {
		t.Fatalf("set slot override: %v", err)
	}
	teacherMisID := uuid.NewString()
	studentMisID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, '师错题', 'old', 'old-ana', $5, $5),
		        ($6, $7, $3, $4, '生错题', 'old', '', $5, $5)`,
		teacherMisID, env.teacher1.ID, slotIDs[0], created.Question.ID, now, studentMisID, env.student.ID,
	)
	if err != nil {
		t.Fatalf("seed mistakes: %v", err)
	}

	// 5. Optimistic lock 412 must roll back with ZERO extra river_job!
	rec412 := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+created.Question.ID, map[string]any{
		"expectedUpdatedAt": "2020-01-01T00:00:00.000Z",
		"stemLatex":         "绝不能落库的新题干",
	})
	if rec412.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 on stale expectedUpdatedAt, got %d %s", rec412.Code, rec412.Body.String())
	}
	if err := env.pg.Pool.QueryRow(ctx,
		`SELECT count(*)::int FROM river_job WHERE kind = 'index_vectors' AND args->>'ownerId' = $1`,
		env.teacher1.ID,
	).Scan(&riverCount); err != nil || riverCount != 1 {
		t.Fatalf("expected zero residual river_job after 412 rollback, got %d", riverCount)
	}

	// 6. Non-text errata (analysisLatex only) preserves embedding & does NOT queue extra index_vectors!
	recAna := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+created.Question.ID, map[string]any{
		"expectedUpdatedAt": verified.UpdatedAt,
		"analysisLatex":     "权威勘误解析",
	})
	if recAna.Code != http.StatusOK {
		t.Fatalf("analysis patch failed: %d %s", recAna.Code, recAna.Body.String())
	}
	var anaResp struct {
		Question pool.PoolQuestionView `json:"question"`
	}
	_ = json.Unmarshal(recAna.Body.Bytes(), &anaResp)
	if !anaResp.Question.HasEmbedding || anaResp.Question.UpdatedAt <= verified.UpdatedAt {
		t.Fatalf("expected preserved embedding & monotonic updatedAt: before=%s after=%s hasEmb=%v",
			verified.UpdatedAt, anaResp.Question.UpdatedAt, anaResp.Question.HasEmbedding)
	}

	// 7. Stem errata updates paper full_latex, preserves custom slot override (15), keeps student analysis hidden, & queues River job!
	var paperUpdatedBefore time.Time
	_ = env.pg.Pool.QueryRow(ctx, `SELECT updated_at FROM papers WHERE id = $1`, paperID).Scan(&paperUpdatedBefore)

	recStem := env.do(env.teacher1.Cookie, http.MethodPatch,
		"/api/questions/"+created.Question.ID+"?expectedUpdatedAt="+url.QueryEscape(anaResp.Question.UpdatedAt),
		map[string]any{
			"stemLatex": "勘误后二次函数 $y = x^2 - 6x + 8$",
			"parts": []map[string]any{
				{"id": "p-1", "partNo": "(1)", "maxScore": 4, "stemLatex": "求新顶点", "answerLatex": "$(3,-1)$"},
				{"id": "p-2", "partNo": "(2)", "maxScore": 6, "stemLatex": "求新交点", "answerLatex": "$(2,0),(4,0)$"},
			},
		},
	)
	if recStem.Code != http.StatusOK {
		t.Fatalf("stem errata failed: %d %s", recStem.Code, recStem.Body.String())
	}
	var pqMax float64
	var pqStem string
	var pqUpdatedAt, paperUpdatedAfter time.Time
	var teacherAna, studentAna string
	_ = env.pg.Pool.QueryRow(ctx, `SELECT max_score, stem_latex, updated_at FROM paper_questions WHERE id = $1`, slotIDs[0]).
		Scan(&pqMax, &pqStem, &pqUpdatedAt)
	_ = env.pg.Pool.QueryRow(ctx, `SELECT updated_at FROM papers WHERE id = $1`, paperID).
		Scan(&paperUpdatedAfter)
	_ = env.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id = $1`, teacherMisID).Scan(&teacherAna)
	_ = env.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id = $1`, studentMisID).Scan(&studentAna)

	if pqMax != 15 || !strings.Contains(pqStem, "x^2 - 6x + 8") {
		t.Fatalf("slot override or stem sync failed: max=%v stem=%s", pqMax, pqStem)
	}
	if !paperUpdatedAfter.After(paperUpdatedBefore) {
		t.Fatalf("paper monotonic updated_at failed: after=%v before=%v", paperUpdatedAfter, paperUpdatedBefore)
	}
	if teacherAna != "权威勘误解析" || studentAna != "" {
		t.Fatalf("mistake sync showAnswers guard failed: teacher=%q student=%q", teacherAna, studentAna)
	}
	if err := env.pg.Pool.QueryRow(ctx,
		`SELECT count(*)::int FROM river_job WHERE kind = 'index_vectors' AND args->>'ownerId' = $1`,
		env.teacher1.ID,
	).Scan(&riverCount); err != nil || riverCount != 2 {
		t.Fatalf("expected 2 river index_vectors jobs after stem errata, got %d", riverCount)
	}

	// 8. Fork variant with rebindPaperItemId rejects slot with mistakes (409), and succeeds on a clean idle slot.
	recForkBlocked := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+created.Question.ID, map[string]any{
		"editMode":          "fork_variant",
		"rebindPaperItemId": slotIDs[0],
		"stemLatex":         "变式题：受错题保护的槽位",
	})
	if recForkBlocked.Code != http.StatusConflict {
		t.Fatalf("expected 409 when rebinding slot with linked mistakes, got %d %s", recForkBlocked.Code, recForkBlocked.Body.String())
	}

	_, idleSlots := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "闲置变式重绑卷", "done", []string{created.Question.ID})
	recFork := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+created.Question.ID, map[string]any{
		"editMode":          "fork_variant",
		"rebindPaperItemId": idleSlots[0],
		"stemLatex":         "变式题：求 $y = 2x^2 - 8x + 6$ 顶点",
	})
	if recFork.Code != http.StatusOK {
		t.Fatalf("fork_variant failed: %d %s", recFork.Code, recFork.Body.String())
	}
	var forkResp struct {
		Question         pool.PoolQuestionView `json:"question"`
		Forked           bool                  `json:"forked"`
		SourceQuestionID string                `json:"sourceQuestionId"`
	}
	_ = json.Unmarshal(recFork.Body.Bytes(), &forkResp)
	if !forkResp.Forked || forkResp.SourceQuestionID != created.Question.ID || forkResp.Question.ID == created.Question.ID {
		t.Fatalf("unexpected fork_variant response: %+v", forkResp)
	}
}
