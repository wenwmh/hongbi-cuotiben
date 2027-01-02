package pool_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestPoolShiftLeftWave2ReadinessVectorReviewAndSettledStatsPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	const svgRaw = `<svg viewBox="0 0 100 100"><polygon points="10,90 50,10 90,90"/></svg>`

	// 1. Seed AI-redrawn candidate question with unreviewed SVG (reviewed_svg_hash IS NULL)
	//    and confirm answer_source='teacher': must NOT skip vector review into verified.
	qVecID := uuid.NewString()
	if _, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO questions (
			id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			answer_latex, analysis_latex, answer_source, figure_kind, figure_svg,
			usage_count, normalized_text, created_at, updated_at
		) VALUES (
			$1, $2, 'candidate', '数学', 'written', 6, '如图，求等腰三角形面积',
			'12', '教师审定解析', 'teacher', 'geometry', $3,
			1, '如图 求等腰三角形面积 数学', $4, $4
		)`,
		qVecID, env.teacher1.ID, svgRaw, now,
	); err != nil {
		t.Fatal(err)
	}

	// Attach to a paper with source_page=4 to verify PaperQuestionView projects poolStatus, sourcePage, readiness.
	paperID, slotID := uuid.NewString(), uuid.NewString()
	if _, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		 VALUES ($1, $2, '向量审校卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'library', $3, $3)`,
		paperID, env.teacher1.ID, now,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, source_page, created_at, updated_at)
		 VALUES ($1, $2, $3, $4, 0, '8', 6, 4, $5, $5)`,
		slotID, paperID, qVecID, env.teacher1.ID, now,
	); err != nil {
		t.Fatal(err)
	}

	// GET /api/questions/{id} must project Readiness blocking CanVerify & CanAssemble due to pending vector review.
	detRec := env.do(env.teacher1.Cookie, http.MethodGet, "/api/questions/"+qVecID, nil)
	if detRec.Code != http.StatusOK {
		t.Fatalf("GET detail failed: %d %s", detRec.Code, detRec.Body.String())
	}
	det := decodeJSON[pool.PoolQuestionDetailView](t, detRec)
	if det.Readiness == nil || det.Readiness.CanVerify || det.Readiness.CanAssemble {
		t.Fatalf("expected unreviewed SVG readiness to block verify/assemble, got %+v", det.Readiness)
	}

	// POST /api/questions/search (PaperQuestionView) must project poolStatus, sourcePage, and readiness!
	searchRec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/search", map[string]any{
		"q":       "等腰三角形面积",
		"paperId": paperID,
		"mode":    "keyword",
	})
	if searchRec.Code != http.StatusOK {
		t.Fatalf("POST /api/questions/search failed: %d %s", searchRec.Code, searchRec.Body.String())
	}
	hits := decodeJSON[[]pool.PaperQuestionView](t, searchRec)
	if len(hits) != 1 {
		t.Fatalf("expected 1 paper question hit, got %d", len(hits))
	}
	if hits[0].PoolStatus != "candidate" || hits[0].SourcePage == nil || *hits[0].SourcePage != 4 {
		t.Fatalf("PaperQuestionView missing poolStatus/sourcePage: status=%q sourcePage=%v", hits[0].PoolStatus, hits[0].SourcePage)
	}
	if hits[0].Readiness == nil || hits[0].Readiness.CanVerify || hits[0].Readiness.CanAssemble {
		t.Fatalf("PaperQuestionView readiness must reflect pending vector review, got %+v", hits[0].Readiness)
	}

	// POST /api/questions/{id}/verify MUST reject unreviewed SVG with 409!
	if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+qVecID+"/verify", nil); r.Code != http.StatusConflict {
		t.Fatalf("POST /verify with unreviewed SVG must return 409, got %d %s", r.Code, r.Body.String())
	}
	// PATCH poolStatus=verified without vectorReviewed MUST return 409!
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qVecID, map[string]any{
		"poolStatus": "verified",
	}); r.Code != http.StatusConflict {
		t.Fatalf("PATCH poolStatus=verified without vectorReviewed must return 409, got %d %s", r.Code, r.Body.String())
	}

	// Seed student mistake under show_answers=false batch to verify mistakesync guard on vectorReviewed promotion!
	clsID, batchID, subID, resID, sMisID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, $2, '一班', '620002', $3)`, []any{clsID, env.teacher1.ID, now}},
		{`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1, $2, $3, $4)`, []any{uuid.NewString(), clsID, env.student.ID, now}},
		{`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '保密测验', $3, $4, true, false, $5)`, []any{batchID, env.teacher1.ID, clsID, paperID, now}},
		{`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, $3, '张三', '[]'::jsonb, 'done', $4, $4)`, []any{subID, batchID, env.student.ID, now}},
		{`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '8', 'wrong', 0, 6, 'ok', $5)`, []any{resID, subID, slotID, qVecID, now}},
		{`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, question_result_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, '生错题', 'old', '', $6, $6)`, []any{sMisID, env.student.ID, slotID, qVecID, resID, now}},
	} {
		if _, err := env.pg.Pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}

	// PATCH vectorReviewed=true promotes candidate -> verified, sets reviewed_svg_hash, and respects show_answers=false!
	revRec := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qVecID, map[string]any{
		"vectorReviewed": true,
	})
	if revRec.Code != http.StatusOK {
		t.Fatalf("PATCH vectorReviewed=true failed: %d %s", revRec.Code, revRec.Body.String())
	}
	revOut := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
	}](t, revRec)
	if revOut.Question.PoolStatus != "verified" || revOut.Question.PendingVector {
		t.Fatalf("expected verified & PendingVector=false, got status=%q pending=%v", revOut.Question.PoolStatus, revOut.Question.PendingVector)
	}
	if revOut.Question.Readiness == nil || !revOut.Question.Readiness.CanAssemble {
		t.Fatalf("expected readiness.CanAssemble=true after vectorReviewed=true, got %+v", revOut.Question.Readiness)
	}
	var stuAna string
	_ = env.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, sMisID).Scan(&stuAna)
	if stuAna != "" {
		t.Fatalf("mistakesync show_answers=false guard violated: leaked %q", stuAna)
	}

	// 2. completedAssessments MUST exclude review_hold IS NOT NULL and placeholder question_no!
	qStatsID := uuid.NewString()
	if _, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO questions (
			id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
			answer_latex, analysis_latex, answer_source, figure_kind, usage_count, normalized_text, created_at, updated_at
		) VALUES (
			$1, $2, 'verified', '数学', 'written', 5, '统计过滤验证题',
			'5', '解析', 'teacher', 'none', 0, '统计过滤验证题', $3, $3
		)`,
		qStatsID, env.teacher1.ID, now,
	); err != nil {
		t.Fatal(err)
	}
	for _, badRes := range []struct {
		qno  string
		hold *string
	}{
		{"1", strPtrForTest(`{"reason":"score_mismatch"}`)},
		{"未识别", nil},
		{"unknown", nil},
	} {
		if _, err := env.pg.Pool.Exec(ctx,
			`INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, verdict, score, max_score, status, review_hold, updated_at)
			 VALUES ($1, $2, $3, 1, $4, 'wrong', 0, 5, 'ok', $5::jsonb, $6)`,
			uuid.NewString(), subID, qStatsID, badRes.qno, badRes.hold, now,
		); err != nil {
			t.Fatal(err)
		}
	}
	statDet := decodeJSON[pool.PoolQuestionDetailView](t, env.do(env.teacher1.Cookie, http.MethodGet, "/api/questions/"+qStatsID+"?classId="+clsID, nil))
	if statDet.ClassApplicableCount != 0 {
		t.Fatalf("review_hold and placeholder question_no must not count in ClassApplicableCount, got %d", statDet.ClassApplicableCount)
	}
}

func strPtrForTest(s string) *string { return &s }
