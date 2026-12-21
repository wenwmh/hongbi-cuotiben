package papers_test

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func TestSplitMergeConcurrencyUsageCountAndSpatialCleanup(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_sm", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_sm", "StrongPass!1234")

	f.seedPoolQuestion("q-sm-1", "t1", "verified", "大题原始题干：已知三角形 ABC，求角 A 与面积", 12)
	f.seedPoolQuestion("q-sm-2", "t1", "verified", "已知抛物线 $y=x^2-2x+3$。\n(1) 求顶点坐标。", 4)
	f.seedPoolQuestion("q-sm-3", "t1", "verified", "已知抛物线 $y=x^2-2x+3$。\n(2) 求与 y 轴交点。", 4)
	f.seedPoolQuestion("q-sm-4", "t1", "verified", "已知抛物线 $y=x^2-2x+3$。\n(3) 求最小值。", 4)

	asmRec := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title":   "拆合题测试卷",
		"subject": "数学",
		"items": []map[string]any{
			{"questionId": "q-sm-1", "no": "19", "maxScore": 12},
			{"questionId": "q-sm-2", "no": "20(1)", "maxScore": 4},
			{"questionId": "q-sm-3", "no": "20(2)", "maxScore": 4},
			{"questionId": "q-sm-4", "no": "20(3)", "maxScore": 4},
		},
	}, cookie)
	if asmRec.Code != http.StatusCreated {
		t.Fatalf("assemble failed: %d %s", asmRec.Code, asmRec.Body.String())
	}
	asm := decodeBody[struct {
		Paper     papers.PaperView           `json:"paper"`
		Questions []papers.PaperQuestionView `json:"questions"`
	}](t, asmRec)
	pid := asm.Paper.ID
	q19, q20a, q20b, q20c := asm.Questions[0], asm.Questions[1], asm.Questions[2], asm.Questions[3]

	// Seed 0015 document_pages + spatial_regions on q20b & q20c so we verify merge cleans them up!
	now := time.Now().UTC()
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO document_pages (id, owner_type, owner_id, page_set_id, page_index, width_px, height_px, full_image_key, preview_image_key, created_at)
		 VALUES ('dp-sm-1', 'paper', $1, $1, 1, 1600, 2200, 'f.jpg', 'p.jpg', $2)`, pid, now)
	if err != nil {
		t.Fatalf("seed doc page: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO spatial_regions (id, document_page_id, target_type, target_id, sub_key, bbox_norm, crop_image_key, created_at, updated_at)
		 VALUES ('sr-q20b', 'dp-sm-1', 'question_stem_figure', $1, '', '[10,10,100,100]'::jsonb, 'old-b.jpg', $3, $3),
		        ('sr-q20c', 'dp-sm-1', 'question_stem_figure', $2, '', '[20,20,120,120]'::jsonb, 'old-c.jpg', $3, $3)`,
		q20b.ID, q20c.ID, now)
	if err != nil {
		t.Fatalf("seed spatial regions: %v", err)
	}

	// Run split on q19 AND merge on q20(1..3) CONCURRENTLY under real PG16 to verify ZERO deadlocks!
	var wg sync.WaitGroup
	var splitCode, mergeCode int
	var splitBody, mergeBody string
	wg.Add(2)
	go func() {
		defer wg.Done()
		rec := f.doJSON(http.MethodPost, "/paper-questions/"+q19.ID+"/split", map[string]any{
			"parts": []map[string]any{
				{"no": "19(1)", "maxScore": 6, "stemLatex": "求角 A"},
				{"no": "19(2)", "maxScore": 6, "stemLatex": "求三角形面积"},
			},
		}, cookie)
		splitCode, splitBody = rec.Code, rec.Body.String()
	}()
	go func() {
		defer wg.Done()
		rec := f.doJSON(http.MethodPost, "/papers/"+pid+"/questions/merge", map[string]any{
			"questionIds": []string{q20a.ID, q20b.ID, q20c.ID},
		}, cookie)
		mergeCode, mergeBody = rec.Code, rec.Body.String()
	}()
	wg.Wait()

	if splitCode != http.StatusOK {
		t.Fatalf("concurrent split failed: %d %s", splitCode, splitBody)
	}
	if mergeCode != http.StatusOK {
		t.Fatalf("concurrent merge failed: %d %s", mergeCode, mergeBody)
	}

	// Verify merged question inferred parent no "20", deduplicated shared stem, summed maxScore=12
	detailRec := f.doJSON(http.MethodGet, "/papers/"+pid, nil, cookie)
	detail := decodeBody[papers.PaperDetailView](t, detailRec)
	if len(detail.Questions) != 3 {
		t.Fatalf("expected 3 questions (19(1), 19(2), 20), got %d", len(detail.Questions))
	}
	merged20 := detail.Questions[2]
	if merged20.No != "20" || merged20.MaxScore != 12 {
		t.Fatalf("expected merged no=20 maxScore=12, got no=%s maxScore=%g", merged20.No, merged20.MaxScore)
	}
	if strings.Count(merged20.StemLatex, "已知抛物线") != 1 {
		t.Fatalf("expected deduplicated shared stem once, got: %s", merged20.StemLatex)
	}

	// Verify spatial_regions for merged-away q20b & q20c were deleted
	var srCount int
	_ = f.pg.Pool.QueryRow(context.Background(),
		`SELECT count(*) FROM spatial_regions WHERE id IN ('sr-q20b', 'sr-q20c')`,
	).Scan(&srCount)
	if srCount != 0 {
		t.Fatalf("expected merged-away spatial_regions deleted, got %d", srCount)
	}

	// Verify ZERO usage_count drift across ALL questions in the database!
	rows, err := f.pg.Pool.Query(context.Background(), `
		SELECT q.id, q.usage_count, (
			SELECT count(*)::int FROM (
				SELECT paper_id, id FROM paper_items WHERE question_id = q.id
				UNION
				SELECT paper_id, id FROM paper_questions WHERE question_id = q.id
			) pos
		) AS actual_uses
		FROM questions q WHERE q.owner_id = 't1'
	`)
	if err != nil {
		t.Fatalf("query usage_count audit: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var qid string
		var stored, actual int32
		if err := rows.Scan(&qid, &stored, &actual); err != nil {
			t.Fatalf("scan usage: %v", err)
		}
		if stored != actual {
			t.Fatalf("usage_count drift on %s: stored=%d actual=%d", qid, stored, actual)
		}
	}
}

func TestDeletePaper15SQLGuardAndIndependentPoolAssetProtection(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_del", "teacher", "StrongPass!1234")
	f.seedUser("s1", "student_del", "student", "StrongPass!1234")
	cookie := f.login("teacher_del", "StrongPass!1234")

	f.seedPoolQuestion("q-indep-1", "t1", "verified", "独立题库母题：解方程 $3x=9$", 5)
	asmRec := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title":   "删卷防呆测试卷",
		"subject": "数学",
		"items":   []map[string]any{{"questionId": "q-indep-1", "no": "1", "maxScore": 5}},
	}, cookie)
	asm := decodeBody[struct {
		Paper     papers.PaperView           `json:"paper"`
		Questions []papers.PaperQuestionView `json:"questions"`
	}](t, asmRec)
	pid := asm.Paper.ID
	now := time.Now().UTC()

	// Seed class + batch + open assignment -> DELETE must return 409!
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('cls-del', 't1', '初三一班', '123456', $1)`, now)
	if err != nil {
		t.Fatalf("seed class: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO batches (id, owner_id, title, class_id, paper_id, created_at) VALUES ('bat-del', 't1', '批次1', 'cls-del', $1, $2)`, pid, now)
	if err != nil {
		t.Fatalf("seed batch: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at)
		 VALUES ('asgn-del', 't1', 'cls-del', 'bat-del', '作业1', 'open', $1, $1)`, now)
	if err != nil {
		t.Fatalf("seed assignment: %v", err)
	}
	recOpen := f.doJSON(http.MethodDelete, "/papers/"+pid+"?expectedUpdatedAt="+url.QueryEscape(asm.Paper.UpdatedAt), nil, cookie)
	if recOpen.Code != http.StatusConflict {
		t.Fatalf("expected 409 for open assignment, got %d %s", recOpen.Code, recOpen.Body.String())
	}

	// Close assignment, add a queued submission -> DELETE must STILL return 409!
	_, _ = f.pg.Pool.Exec(context.Background(), `UPDATE assignments SET status='closed' WHERE id='asgn-del'`)
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at)
		 VALUES ('sub-del-1', 'bat-del', 's1', '张三', '[]'::jsonb, 'queued', $1, $1)`, now)
	if err != nil {
		t.Fatalf("seed submission: %v", err)
	}
	recQueued := f.doJSON(http.MethodDelete, "/papers/"+pid, nil, cookie)
	if recQueued.Code != http.StatusConflict {
		t.Fatalf("expected 409 for queued submission, got %d %s", recQueued.Code, recQueued.Body.String())
	}

	// Mark submission done -> DELETE must STILL return 409!
	_, _ = f.pg.Pool.Exec(context.Background(), `UPDATE submissions SET status='done' WHERE id='sub-del-1'`)
	recDone := f.doJSON(http.MethodDelete, "/papers/"+pid, nil, cookie)
	if recDone.Code != http.StatusConflict {
		t.Fatalf("expected 409 for done submission, got %d %s", recDone.Code, recDone.Body.String())
	}

	// Remove batch references so paper is clean -> DELETE returns 204 AND preserves independent pool question with usage_count=0!
	_, _ = f.pg.Pool.Exec(context.Background(), `DELETE FROM batches WHERE id='bat-del'`)
	recOK := f.doJSON(http.MethodDelete, "/papers/"+pid+"?expectedUpdatedAt="+url.QueryEscape(asm.Paper.UpdatedAt), nil, cookie)
	if recOK.Code != http.StatusNoContent {
		t.Fatalf("expected 204 deleting clean paper, got %d %s", recOK.Code, recOK.Body.String())
	}

	var qExists bool
	var qUsage int32
	err = f.pg.Pool.QueryRow(context.Background(), `SELECT true, usage_count FROM questions WHERE id='q-indep-1'`).Scan(&qExists, &qUsage)
	if err != nil || !qExists || qUsage != 0 {
		t.Fatalf("expected independent pool question intact with usage_count=0, got exists=%v usage=%d err=%v", qExists, qUsage, err)
	}
	// Verify paper_items and paper_questions were cleaned up
	var piCnt int
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT count(*) FROM paper_items WHERE paper_id=$1`, pid).Scan(&piCnt)
	if piCnt != 0 {
		t.Fatalf("expected 0 paper_items after paper delete, got %d", piCnt)
	}
	_ = fmt.Sprintf("verified %s", pid)
}
