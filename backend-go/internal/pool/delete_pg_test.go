package pool_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

func createSimplePoolQ(t *testing.T, env *testEnv, cookie, stem string) pool.PoolQuestionView {
	t.Helper()
	rec := env.do(cookie, http.MethodPost, "/api/questions", map[string]any{
		"poolStatus":      "verified",
		"subject":         "数学",
		"kind":            "choice",
		"defaultMaxScore": 3,
		"stemLatex":       stem,
		"optionsJson":     []string{"A. 1", "B. 2", "C. 3", "D. 4"},
		"answerLatex":     "C",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("createSimplePoolQ failed: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Question pool.PoolQuestionView `json:"question"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	return resp.Question
}

func TestDeletePreviewThreeBucketsAndCrossTenantGuards(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	qDirect := createSimplePoolQ(t, env, env.teacher1.Cookie, `直删题：计算 $\frac32 + 1$`)
	qIdle := createSimplePoolQ(t, env, env.teacher1.Cookie, `闲置卷题：如图 $\odot O$ 半径为 3`)
	qGraded := createSimplePoolQ(t, env, env.teacher1.Cookie, `历史批改题：解方程 $x^2=9$`)
	qOpen := createSimplePoolQ(t, env, env.teacher1.Cookie, `开放作业题：计算 $2x=8$`)
	qCross := createSimplePoolQ(t, env, env.teacher1.Cookie, `跨师试卷题：$1+1=2$`)

	seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "闲置练习卷", "done", []string{qIdle.ID})
	gradedPaperID, gradedSlots := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "已批期中卷", "done", []string{qGraded.ID})
	openPaperID, _ := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "开放作业卷", "done", []string{qOpen.ID})

	// Seed graded submission + result on gradedPaper.
	gradedBatchID := uuid.NewString()
	subID := uuid.NewString()
	_, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, paper_id, title, created_at) VALUES ($1, $2, $3, '期中批次', $4)`,
		gradedBatchID, env.teacher1.ID, gradedPaperID, now,
	)
	if err != nil {
		t.Fatalf("insert batch: %v", err)
	}
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at)
		 VALUES ($1, $2, $3, '张三', '[]'::jsonb, 'done', $4, $4)`,
		subID, gradedBatchID, env.student.ID, now,
	)
	if err != nil {
		t.Fatalf("insert sub: %v", err)
	}
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at)
		 VALUES ($1, $2, $3, $3, $4, 0, '1', 'correct', 3, 3, 'ok', $5)`,
		uuid.NewString(), subID, gradedSlots[0], qGraded.ID, now,
	)
	if err != nil {
		t.Fatalf("insert result: %v", err)
	}

	// Seed class + open assignment on openPaper.
	classID := uuid.NewString()
	openBatchID := uuid.NewString()
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, $2, '测试班', '654321', $3)`,
		classID, env.teacher1.ID, now,
	)
	if err != nil {
		t.Fatalf("insert class: %v", err)
	}
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO batches (id, owner_id, class_id, paper_id, title, created_at) VALUES ($1, $2, $3, $4, '作业批次', $5)`,
		openBatchID, env.teacher1.ID, classID, openPaperID, now,
	)
	if err != nil {
		t.Fatalf("insert open batch: %v", err)
	}
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, '期中作业', 'open', $5, $5)`,
		uuid.NewString(), env.teacher1.ID, classID, openBatchID, now,
	)
	if err != nil {
		t.Fatalf("insert assignment: %v", err)
	}

	// Cross-teacher paper referencing teacher1's qCross.
	otherPaperID := uuid.NewString()
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_kind, status, source_files, answer_files, created_at, updated_at)
		 VALUES ($1, $2, '机密教研卷', '数学', 'library', 'done', '[]'::jsonb, '[]'::jsonb, $3, $3)`,
		otherPaperID, env.teacher2.ID, now,
	)
	if err != nil {
		t.Fatalf("insert other paper: %v", err)
	}
	_, err = env.pg.Pool.Exec(ctx,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, 0, '1', 3, $5, $5)`,
		uuid.NewString(), otherPaperID, qCross.ID, env.teacher2.ID, now,
	)
	if err != nil {
		t.Fatalf("insert cross item: %v", err)
	}

	// Role & validation boundaries: student 403, cross-teacher 403, empty / 201 -> 400.
	if rec := env.do(env.student.Cookie, http.MethodPost, "/api/questions/delete-preview", map[string]any{"questionIds": []string{qDirect.ID}}); rec.Code != http.StatusForbidden {
		t.Fatalf("student must get 403, got %d", rec.Code)
	}
	if rec := env.do(env.teacher2.Cookie, http.MethodPost, "/api/questions/delete-preview", map[string]any{"questionIds": []string{qDirect.ID}}); rec.Code != http.StatusForbidden {
		t.Fatalf("other teacher must get 403, got %d", rec.Code)
	}
	if rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/delete-preview", map[string]any{"questionIds": []string{}}); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty questionIds must get 400, got %d", rec.Code)
	}
	tooMany := make([]string, 201)
	for i := range tooMany {
		tooMany[i] = uuid.NewString()
	}
	if rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/delete-preview", map[string]any{"questionIds": tooMany}); rec.Code != http.StatusBadRequest {
		t.Fatalf("201 questionIds must get 400, got %d", rec.Code)
	}

	// Verify exact 3-bucket classification, LaTeX-cleaned stemPreview, and cross-teacher title masking.
	rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/delete-preview", map[string]any{
		"questionIds": []string{qDirect.ID, qIdle.ID, qGraded.ID, qOpen.ID, qCross.ID},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("delete-preview failed: %d %s", rec.Code, rec.Body.String())
	}
	prev := decodeJSON[pool.DeletePreviewResponse](t, rec)
	if prev.Summary != (pool.DeletePreviewSummary{Total: 5, Direct: 1, Detachable: 1, Blocked: 3}) {
		t.Fatalf("unexpected summary: %+v", prev.Summary)
	}
	byID := make(map[string]pool.DeletePreviewItem, len(prev.Items))
	for _, it := range prev.Items {
		byID[it.ID] = it
	}
	if byID[qDirect.ID].Category != "direct" || strings.Contains(byID[qDirect.ID].StemPreview, `\frac`) {
		t.Fatalf("unexpected direct item: %+v", byID[qDirect.ID])
	}
	if byID[qIdle.ID].Category != "detachable" || !strings.Contains(byID[qIdle.ID].StemPreview, "⊙O") {
		t.Fatalf("unexpected detachable item: %+v", byID[qIdle.ID])
	}
	if byID[qCross.ID].Category != "blocked" || len(byID[qCross.ID].Papers) != 1 || byID[qCross.ID].Papers[0].Title != "其他教师的试卷" {
		t.Fatalf("expected masked cross-teacher title, got %+v", byID[qCross.ID])
	}

	// Admin sees real title & detachable category on qCross.
	recAdm := env.do(env.admin.Cookie, http.MethodPost, "/api/questions/delete-preview", map[string]any{
		"questionIds": []string{qCross.ID},
	})
	admPrev := decodeJSON[pool.DeletePreviewResponse](t, recAdm)
	if admPrev.Items[0].Category != "detachable" || admPrev.Items[0].Papers[0].Title != "机密教研卷" {
		t.Fatalf("expected admin to see real title and detachable: %+v", admPrev.Items[0])
	}
}

func TestDeleteDetachUnusedConcurrencyEmbeddingPreservationAndFigureRefCount(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	// 1. Idle paper with 2 questions: detach q1 must preserve q2 embedding, compact order_index, refresh full_latex.
	q1 := createSimplePoolQ(t, env, env.teacher1.Cookie, "可移出母题：$2x=8$")
	q2 := createSimplePoolQ(t, env, env.teacher1.Cookie, "保留兄弟题：$3x=12$")
	paperID, slotIDs := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "闲置联删卷", "done", []string{q1.ID, q2.ID})

	// Default DELETE without detachUnused -> 409.
	if rec := env.do(env.teacher1.Cookie, http.MethodDelete, "/api/questions/"+q1.ID, nil); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 without detachUnused, got %d", rec.Code)
	}
	// Stale expectedUpdatedAt -> 412.
	if rec := env.do(env.teacher1.Cookie, http.MethodDelete,
		"/api/questions/"+q1.ID+"?detachUnused=true&expectedUpdatedAt="+url.QueryEscape("2020-01-01T00:00:00.000Z"), nil); rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 on stale expectedUpdatedAt, got %d", rec.Code)
	}

	recDel := env.do(env.teacher1.Cookie, http.MethodDelete,
		"/api/questions/"+q1.ID+"?detachUnused=true&expectedUpdatedAt="+url.QueryEscape(q1.UpdatedAt), nil)
	if recDel.Code != http.StatusNoContent {
		t.Fatalf("detachUnused delete failed: %d %s", recDel.Code, recDel.Body.String())
	}

	var sibOrder int
	var sibHasEmb bool
	var paperLatex string
	if err := env.pg.Pool.QueryRow(ctx, `SELECT order_index, (embedding IS NOT NULL) FROM paper_questions WHERE id = $1`, slotIDs[1]).
		Scan(&sibOrder, &sibHasEmb); err != nil {
		t.Fatalf("read sibling pq: %v", err)
	}
	if sibOrder != 0 || !sibHasEmb {
		t.Fatalf("expected sibling orderIndex=0 and embedding preserved, got order=%d hasEmb=%v", sibOrder, sibHasEmb)
	}
	_ = env.pg.Pool.QueryRow(ctx, `SELECT full_latex FROM papers WHERE id = $1`, paperID).Scan(&paperLatex)
	if strings.Contains(paperLatex, "可移出母题") || !strings.Contains(paperLatex, "保留兄弟题") {
		t.Fatalf("paper full_latex not refreshed cleanly: %s", paperLatex)
	}

	// 2. Concurrent multi-goroutine DELETE ?detachUnused=true on the same paper -> zero deadlock / zero 500!
	const nConc = 6
	concQs := make([]pool.PoolQuestionView, nConc)
	concIDs := make([]string, nConc)
	for i := 0; i < nConc; i++ {
		concQs[i] = createSimplePoolQ(t, env, env.teacher1.Cookie, fmt.Sprintf("并发联删题 %d：$x+%d=0$", i, i))
		concIDs[i] = concQs[i].ID
	}
	concPaperID, _ := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "并发联删卷", "done", concIDs)

	var wg sync.WaitGroup
	codes := make([]int, nConc)
	for i := 0; i < nConc; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			r := env.do(env.teacher1.Cookie, http.MethodDelete, "/api/questions/"+concQs[idx].ID+"?detachUnused=true", nil)
			codes[idx] = r.Code
		}(i)
	}
	wg.Wait()
	for i, c := range codes {
		if c != http.StatusNoContent {
			t.Fatalf("concurrent detach delete %d returned %d (want 204)", i, c)
		}
	}
	var remSlots int
	_ = env.pg.Pool.QueryRow(ctx, `SELECT count(*)::int FROM paper_items WHERE paper_id = $1`, concPaperID).Scan(&remSlots)
	if remSlots != 0 {
		t.Fatalf("expected 0 remaining paper_items after concurrent detach, got %d", remSlots)
	}

	// 3. Shared vs exclusive figure cleanup protection (including JSONB structured_options).
	sharedKey := "questions/shared/fig-shared.png"
	exclKey := "questions/excl/fig-excl.png"
	exclOptKey := "questions/excl/opt-a.png"
	_ = env.store.Put(ctx, sharedKey, []byte("shared-bytes"))
	_ = env.store.Put(ctx, exclKey, []byte("excl-bytes"))
	_ = env.store.Put(ctx, exclOptKey, []byte("excl-opt-bytes"))

	qShared1 := createSimplePoolQ(t, env, env.teacher1.Cookie, "共享配图题1")
	qShared2 := createSimplePoolQ(t, env, env.teacher1.Cookie, "共享配图题2")
	_, _ = env.pg.Pool.Exec(ctx, `UPDATE questions SET figure_image_key = $1 WHERE id IN ($2, $3)`, sharedKey, qShared1.ID, qShared2.ID)
	if rec := env.do(env.teacher1.Cookie, http.MethodDelete, "/api/questions/"+qShared1.ID+"?detachUnused=true", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("delete shared1 failed: %d", rec.Code)
	}
	if _, err := env.store.Get(ctx, sharedKey, 1024); err != nil {
		t.Fatalf("shared figure must NOT be deleted while qShared2 still references it: %v", err)
	}

	qExcl := createSimplePoolQ(t, env, env.teacher1.Cookie, "独享配图题")
	_, _ = env.pg.Pool.Exec(ctx,
		`UPDATE questions SET figure_image_key = $1, structured_options = $2::jsonb WHERE id = $3`,
		exclKey, fmt.Sprintf(`[{"key":"A","contentLatex":"图A","figureSvg":null,"figureImageKey":%q}]`, exclOptKey), qExcl.ID,
	)
	if rec := env.do(env.teacher1.Cookie, http.MethodDelete, "/api/questions/"+qExcl.ID+"?detachUnused=true", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("delete excl failed: %d", rec.Code)
	}
	if _, err := env.store.Get(ctx, exclKey, 1024); err == nil {
		t.Fatal("exclusive main figure should be deleted after commit")
	}
	if _, err := env.store.Get(ctx, exclOptKey, 1024); err == nil {
		t.Fatal("exclusive option figure should be deleted after commit")
	}
}
