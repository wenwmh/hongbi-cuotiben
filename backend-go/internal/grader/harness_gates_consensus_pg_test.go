package grader_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// @regression HB-REG-P0-HARNESS-20261231
func TestNormalizeQuestionNoAndSafetyGates(t *testing.T) {
	// 1. Circled sub-question numbers unify across all forms ("1(2)①" == "1(2)(1)" == "1（2）（①）").
	wantNorm := "1(2)(1)"
	for _, raw := range []string{"1(2)①", "1(2)(1)", "1（2）①", "1（2）（①）", " 1 (2) ① "} {
		if got := grader.NormalizeQuestionNo(raw); got != wantNorm {
			t.Fatalf("NormalizeQuestionNo(%q) = %q, want %q", raw, got, wantNorm)
		}
	}

	// 2. Placeholder question_no hard block ("未识别题号" -> review / nil / needs_review).
	sc0 := 0.0
	placeholderChecked := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo:         "未识别题号",
		Page:               1,
		Verdict:            "wrong",
		Score:              &sc0,
		MaxScore:           0,
		Status:             "ok",
		StudentAnswerLatex: "3+5=8",
		Comment:            "原题被裁切，缺少题干，无法确定正误",
	}, nil)
	if placeholderChecked.Status != "needs_review" || placeholderChecked.Verdict != "review" || placeholderChecked.Score != nil {
		t.Fatalf("placeholder question_no must be blocked from auto-scoring: %+v", placeholderChecked)
	}

	// 3. Clause-scoped negation filter: "无涂改，无遗漏，未扣分，无需复核" stays status="ok",
	//    while affirmative "无法确定最终答案正误，请教师结合原卷复核" escalates to needs_review.
	sc5 := 5.0
	benignChecked := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo:         "2",
		Page:               1,
		Verdict:            "correct",
		Score:              &sc5,
		MaxScore:           5,
		Status:             "ok",
		StudentAnswerLatex: "70°",
		Comment:            "推导完整，字迹清晰，无涂改，无遗漏，未扣分，无需复核。",
	}, &grader.StandardItem{No: "2", Kind: "fill", MaxScore: 5, AnswerLatex: "70^{\\circ}"})
	if benignChecked.Status != "ok" {
		t.Fatalf("negated benign phrases must not trigger false-positive needs_review: %+v", benignChecked)
	}

	contradictory := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo:         "3",
		Page:               1,
		Verdict:            "wrong",
		Score:              &sc0,
		MaxScore:           0,
		Status:             "ok",
		StudentAnswerLatex: "x=4",
		Comment:            "图像顶部被截断缺少题干，无法确定答案正误，请教师结合原卷复核。",
	}, nil)
	if contradictory.Status != "needs_review" || contradictory.Verdict != "review" || contradictory.Score != nil {
		t.Fatalf("self-contradictory missing-stem comment must force review/nil: %+v", contradictory)
	}

	// 4. Atomic single-blank fill cannot receive arbitrary partial credit (2/5 -> review/nil).
	sc2 := 2.0
	atomicFill := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo:         "1",
		Page:               1,
		Verdict:            "partial",
		Score:              &sc2,
		MaxScore:           5,
		Status:             "ok",
		StudentAnswerLatex: "2",
		Comment:            "答案接近给部分分",
	}, &grader.StandardItem{No: "1", Kind: "fill", MaxScore: 5, StemLatex: "满足条件的结论有____个", AnswerLatex: "3"})
	if atomicFill.Status != "needs_review" || atomicFill.Verdict != "review" || atomicFill.Score != nil {
		t.Fatalf("atomic single-blank fill must reject partial credit: %+v", atomicFill)
	}

	// 5. Geometry symbol mismatch on "correct" (Liu Weixi: CF/DG vs k) forces needs_review.
	liuChecked := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo:         "1(2)②",
		Page:               1,
		Verdict:            "correct",
		Score:              &sc0,
		MaxScore:           0,
		Status:             "ok",
		StudentAnswerLatex: "\\frac{CF}{DG}",
		Comment:            "推导正确",
	}, &grader.StandardItem{No: "1(2)②", Kind: "written", MaxScore: 0, StemLatex: "求 \\frac{CE}{DG} 的值（用含 k 的式子表示）", AnswerLatex: "k"})
	if liuChecked.Status != "needs_review" || liuChecked.HardGateReason == "" {
		t.Fatalf("CF/DG vs k must force hard needs_review: %+v", liuChecked)
	}

	// 6. Verified conclusion penalized + hallucinated anti-standard claim (Chen Yanxin: CE/DG=k vs std k).
	chenChecked := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo:         "1(2)②",
		Page:               1,
		Verdict:            "partial",
		Score:              &sc0,
		MaxScore:           0,
		Status:             "ok",
		StudentAnswerLatex: "\\frac{CE}{DG}=k",
		Comment:            "学生由对称性得 CE=ED 缺乏依据，标准答案应为 \\sqrt{1-k^2}，故判半对。",
	}, &grader.StandardItem{
		No: "1(2)②", Kind: "written", MaxScore: 0,
		StemLatex: "求 \\frac{CE}{DG} 的值", AnswerLatex: "k", AnswerSource: "ai_generated",
	})
	if chenChecked.Status != "needs_review" || chenChecked.HardGateReason == "" {
		t.Fatalf("penalized answer matching standard conclusion must force needs_review: %+v", chenChecked)
	}
	if strings.Contains(chenChecked.Comment, "标准答案应为") || strings.Contains(chenChecked.Comment, "sqrt{1-k^2}") {
		t.Fatalf("hallucinated anti-standard claim must be stripped from comment: %q", chenChecked.Comment)
	}
}

// @regression HB-REG-P0-HARNESS-20261231
func TestBatchConsensusRecallAndMistakeQuarantinePG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID := uuid.NewString()
	batchID := uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO users (id, username, display_name, role, password_hash, prefs, created_at)
		VALUES ($1, 't_consensus', '共识测试教师', 'teacher', 'hash', '{}'::jsonb, $2)`, teacherID, now)
	if err != nil {
		t.Fatal(err)
	}
	draftJSON := `{"status":"ready","updatedAt":"2026-12-31T00:00:00.000Z","questions":[{"no":"1(2)②","kind":"written","maxScore":0,"stemLatex":"求 CE/DG","answerLatex":"k","analysisLatex":"由圆对称性及相似三角形得 k","rubric":[]}]}`
	_, err = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, high_res, solve_before_grade, recheck_mode, draft_standard, created_at)
		VALUES ($1, $2, '初三几何共识测试', '', '[]'::jsonb, '', false, true, 'smart', $3::jsonb, $4)`,
		batchID, teacherID, draftJSON, now)
	if err != nil {
		t.Fatal(err)
	}

	seedDoneSub := func(label, verdict, ans, comment string) (string, string) {
		subID := uuid.NewString()
		resID := uuid.NewString()
		_, err := env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, progress_text, total_score, max_score, needs_review_count, created_at, updated_at)
			VALUES ($1, $2, $3, '[]'::jsonb, 1, 'done', '批改完成', 0, 0, 0, $4, $4)`, subID, batchID, label, now)
		if err != nil {
			t.Fatal(err)
		}
		_, err = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
			VALUES ($1, $2, 0, '1(2)②', 1, '[1]'::jsonb, $3, 0, 0, 'ok', $4, $5, $6)`,
			resID, subID, verdict, ans, comment, now)
		if err != nil {
			t.Fatal(err)
		}
		return subID, resID
	}

	subA, resA := seedDoneSub("张同学", "correct", "\\frac{CE}{DG}=k", "推导正确")
	subB, resB := seedDoneSub("李同学", "correct", "k", "全等与相似正确")
	subChen, resChen := seedDoneSub("陈妍昕", "partial", "\\frac{CE}{DG} = k", "另解步骤跳步判半对")

	deps := &grader.WorkerDeps{Pool: env.pool, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir}
	if err := grader.ReconcileBatchConsensus(ctx, deps, batchID); err != nil {
		t.Fatalf("ReconcileBatchConsensus failed: %v", err)
	}

	var statusA, statusB, statusChen string
	var revCntChen int32
	var evRaw []byte
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id = $1`, resA).Scan(&statusA)
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id = $1`, resB).Scan(&statusB)
	_ = env.pool.QueryRow(ctx, `SELECT status, review_evidence FROM question_results WHERE id = $1`, resChen).Scan(&statusChen, &evRaw)
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count FROM submissions WHERE id = $1`, subChen).Scan(&revCntChen)
	_, _ = subA, subB

	if statusA != "ok" || statusB != "ok" {
		t.Fatalf("majority correct peers should remain ok, got A=%q B=%q", statusA, statusB)
	}
	if statusChen != "needs_review" || revCntChen != 1 {
		t.Fatalf("expected minority penalized peer Chen Yanxin recalled to needs_review (cnt=1), got status=%q cnt=%d", statusChen, revCntChen)
	}
	var ev grader.ReviewEvidence
	if err := json.Unmarshal(evRaw, &ev); err != nil || ev.DecisionSource != "cohort_consensus" || !strings.Contains(ev.QuestionToTeacher, "同班 3 人") {
		t.Fatalf("expected cohort_consensus review_evidence, got %+v (err=%v)", ev, err)
	}

	// Verify SyncMistakeTx blocks placeholder question_no AND never leaks AI grading comment into mistakes.analysis_latex!
	err = pgx.BeginFunc(ctx, env.pool, func(tx pgx.Tx) error {
		qtx := sqlcgen.New(tx)
		sc := 0.0
		// 1. Placeholder question_no -> 0 mistakes written
		outPlaceholder, sErr := grader.SyncMistakeTx(ctx, qtx, teacherID, sqlcgen.QuestionResult{
			ID: uuid.NewString(), SubmissionID: subChen, QuestionNo: "未识别题号",
			Verdict: "wrong", Score: &sc, MaxScore: 0, Status: "needs_review",
			Comment: "缺少原题无法判断", UpdatedAt: now,
		}, nil, false, nil, false)
		if sErr != nil {
			return sErr
		}
		if outPlaceholder.MistakeID != "" {
			t.Fatalf("placeholder question_no must never create a mistake row, got %s", outPlaceholder.MistakeID)
		}

		// 2. Real wrong question without standard AnalysisLatex -> mistakes.analysis_latex MUST be "" (NOT res.Comment!)
		outClean, sErr := grader.SyncMistakeTx(ctx, qtx, teacherID, sqlcgen.QuestionResult{
			ID: resChen, SubmissionID: subChen, QuestionNo: "1(2)②",
			Verdict: "partial", Score: &sc, MaxScore: 0, Status: "ok",
			StudentAnswerLatex: "k", Comment: "AI个性化批改评语严禁冒充标准解析", UpdatedAt: now,
		}, nil, false, nil, false)
		if sErr != nil {
			return sErr
		}
		var savedAnalysis string
		if qErr := tx.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id = $1`, outClean.MistakeID).Scan(&savedAnalysis); qErr != nil {
			return qErr
		}
		if savedAnalysis != "" {
			t.Fatalf("expected empty analysis_latex when no canonical analysis exists (never copy res.Comment), got %q", savedAnalysis)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("mistake quarantine check failed: %v", err)
	}
}
