package grader

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// TestPartScoresOverrideInStandardsAndReconcilePG16 verifies R1 P0-2 / R2 P0-1:
// a composite question whose default parts sum to 10 (4+6) but is mounted on a paper
// with max_score=15 and part_scores_override={"p1":5,"p2":10} MUST build ActiveStandards
// with Parts=[5,10] and grade a 5+10=15 student answer as full-credit "correct" with zero needs_review.
func TestPartScoresOverrideInStandardsAndReconcilePG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	tID := uuid.NewString()
	paperID := uuid.NewString()
	qID := uuid.NewString()
	piID := uuid.NewString()

	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, stmt)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1, 't_ovr', 'teacher', 'hash', '{}'::jsonb, $2)`, tID, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1, $2, '复合覆写卷', '数学', '[]'::jsonb, '[]'::jsonb, 1, 'done', 'library', $3, $3)`, paperID, tID, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, created_at, updated_at)
		VALUES ($1, $2, 'verified', '数学', 'written', 10, '已知函数 $f(x)$',
		  '[{"id":"p1","partNo":"(1)","maxScore":4,"stemLatex":"求定义域","answerLatex":"x>0"},{"id":"p2","partNo":"(2)","maxScore":6,"stemLatex":"求极值","answerLatex":"2"}]'::jsonb,
		  '', '', $3, $3)`, qID, tID, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, part_scores_override, created_at, updated_at)
		VALUES ($1, $2, $3, $4, 0, '18', 15, '{"p1":5,"p2":10}'::jsonb, $5, $5)`, piID, paperID, qID, tID, now)

	q := sqlcgen.New(pg.Pool)
	pqs, err := q.ListPaperQuestionsByPaperID(ctx, paperID)
	if err != nil {
		t.Fatalf("ListPaperQuestionsByPaperID: %v", err)
	}
	if len(pqs) != 1 {
		t.Fatalf("expected 1 paper question, got %d", len(pqs))
	}

	stds := buildActiveStandards(true, pqs, nil)
	if len(stds) != 1 || stds[0].MaxScore != 15 || len(stds[0].Parts) != 2 {
		t.Fatalf("unexpected standards: %+v", stds)
	}
	if stds[0].Parts[0].MaxScore != 5 || stds[0].Parts[1].MaxScore != 10 {
		t.Fatalf("expected overridden part maxScores [5, 10], got [%v, %v]", stds[0].Parts[0].MaxScore, stds[0].Parts[1].MaxScore)
	}

	// Simulate AI grading output awarding full overridden marks (5 + 10 = 15) and verify ReconcileGrades accepts it cleanly.
	sc15, sc5, sc10 := 15.0, 5.0, 10.0
	grade := GradedQuestion{
		QuestionNo: "18",
		Page:       1,
		Verdict:    "correct",
		Score:      &sc15,
		MaxScore:   15,
		Status:     "ok",
		PartResults: []GradedPartResult{
			{PartID: "p1", PartNo: "(1)", Verdict: "correct", Score: &sc5, MaxScore: 5},
			{PartID: "p2", PartNo: "(2)", Verdict: "correct", Score: &sc10, MaxScore: 10},
		},
	}
	reconciled := ReconcileGrades(map[string]GradedQuestion{NormalizeQuestionNo("18"): grade}, stds)
	if len(reconciled) != 1 {
		t.Fatalf("expected 1 reconciled result, got %d", len(reconciled))
	}
	got := reconciled[0]
	if got.Verdict != "correct" || got.Status != "ok" || got.Score == nil || *got.Score != 15 || got.MaxScore != 15 {
		t.Fatalf("overridden composite grade should be full-credit ok/correct (15/15), got status=%q verdict=%q score=%v max=%v comment=%q",
			got.Status, got.Verdict, got.Score, got.MaxScore, got.Comment)
	}

	// Persistence must enforce part scoring even when optional recheck is off.
	mustExec(`INSERT INTO batches (id,owner_id,title,paper_id,recheck_mode,created_at)
 VALUES ('batch',$1,'复合题',$2,'off',$3)`, tID, paperID, now)
	mustExec(`INSERT INTO submissions (id,batch_id,label,source_files,page_count,status,processing_token,created_at,updated_at)
 VALUES ('sub','batch','答卷','[]',1,'grading','run',$1,$1)`, now)
	grade.PartResults[0].StepScores = []StepScoreItem{
		{StepID: "s1", Step: "A", Score: 6, MaxScore: 2},
		{StepID: "s2", Step: "B", Score: -1, MaxScore: 3},
	}
	worker := GradeSubmissionWorker{Deps: &WorkerDeps{Pool: pg.Pool}}
	saved, err := worker.persistGradedSubmissionTx(ctx, persistGradeInput{
		batchID: "batch", subID: "sub", procToken: "run", startedWithFormal: true, initPaperID: &paperID,
		initStandards: stds, merged: map[string]GradedQuestion{"18": grade},
	})
	if err != nil || saved == nil || saved.Submission.NeedsReviewCount != 1 {
		t.Fatalf("persist invalid steps: %+v, %v", saved, err)
	}
	var pending bool
	err = pg.Pool.QueryRow(ctx, `SELECT status='needs_review' AND score IS NULL FROM question_results WHERE submission_id='sub'`).Scan(&pending)
	if err != nil || !pending {
		t.Fatalf("invalid steps counted: pending=%v, err=%v", pending, err)
	}
}
