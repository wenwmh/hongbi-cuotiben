package grader_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/queue"
)

// @regression HB-REG-P0-HARNESS-20261231
func TestNormalizeQuestionNoAndSafetyGates(t *testing.T) {
	// 1. Circled sub-question numbers, case-folding, and delimiter safety unify across all forms.
	wantNorm := "1(2)(1)"
	for _, raw := range []string{"1(2)①", "1(2)(1)", "1（2）①", "1（2）（①）", " 1 (2) ① ", "第1(2)①题."} {
		if got := grader.NormalizeQuestionNo(raw); got != wantNorm {
			t.Fatalf("NormalizeQuestionNo(%q) = %q, want %q", raw, got, wantNorm)
		}
	}
	if grader.NormalizeQuestionNo("1A") != grader.NormalizeQuestionNo("1a") {
		t.Fatalf("expected 1A == 1a, got %q vs %q", grader.NormalizeQuestionNo("1A"), grader.NormalizeQuestionNo("1a"))
	}
	if grader.NormalizeQuestionNo("1、2") == grader.NormalizeQuestionNo("12") {
		t.Fatalf("1、2 must not collide with 12: %q", grader.NormalizeQuestionNo("1、2"))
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

	// 3. Clause-scoped negation filter vs affirmative uncertainty comment.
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

	// 4. Single-choice rejects partial credit, while formatted multi-choice ("A,C", "$AC$") allows partial credit!
	sc2 := 2.0
	singleChoice := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo: "4", Page: 1, Verdict: "partial", Score: &sc2, MaxScore: 4, Status: "ok", StudentAnswerLatex: "B",
	}, &grader.StandardItem{No: "4", Kind: "choice", MaxScore: 4, AnswerLatex: "$B$"})
	if singleChoice.Status != "needs_review" || singleChoice.Score != nil {
		t.Fatalf("single-choice $B$ must reject partial credit: %+v", singleChoice)
	}
	for _, multiAns := range []string{"A,C", "A、B", "$AC$", "\\text{AB}"} {
		multiChoice := grader.CheckStandard(grader.GradedQuestion{
			QuestionNo: "5", Page: 1, Verdict: "partial", Score: &sc2, MaxScore: 4, Status: "ok", StudentAnswerLatex: "A",
		}, &grader.StandardItem{No: "5", Kind: "choice", MaxScore: 4, AnswerLatex: multiAns})
		if multiChoice.Status != "ok" || multiChoice.Score == nil || *multiChoice.Score != 2 {
			t.Fatalf("multi-choice %q must preserve partial credit, got %+v", multiAns, multiChoice)
		}
	}
	sc4 := 4.0
	for _, tc := range []struct {
		stuOpt string
		stdAns string
	}{
		{"AC", "A,C"},
		{"A、B", "B, A"},
		{"C, B, A", "$A, B, C$"},
		{"BD", "\\text{B、D}"},
	} {
		normOpt := tc.stuOpt
		fullMulti := grader.EnforceSafetyGates(grader.GradedQuestion{
			QuestionNo: "5", Page: 1, Verdict: "correct", Score: &sc4, MaxScore: 4, Status: "ok",
			StudentAnswerLatex: tc.stuOpt, SelectedOption: &normOpt,
		}, &grader.StandardItem{No: "5", Kind: "choice", MaxScore: 4, AnswerLatex: tc.stdAns})
		if fullMulti.Status != "ok" || fullMulti.Score == nil || *fullMulti.Score != 4 {
			t.Fatalf("0422-P0-4: full-score multi-choice (%q vs %q) falsely blocked: %+v", tc.stuOpt, tc.stdAns, fullMulti)
		}
	}

	// 5. Multi-root equations (including A \pm B & (A \pm B)/C), signed fractions, & inequalities (P0-3 & 0422-P0-4).
	if !grader.CanonValueEqual("x = 1 \\pm \\sqrt{2}", "x_1 = 1 + \\sqrt{2}, x_2 = 1 - \\sqrt{2}") {
		t.Fatal("0422-P0-4: x = 1 \\pm \\sqrt{2} must equal x_1 = 1+\\sqrt{2}, x_2 = 1-\\sqrt{2}")
	}
	if !grader.CanonValueEqual("x = \\frac{-1 \\pm \\sqrt{5}}{2}", "x_1 = \\frac{-1+\\sqrt{5}}{2} \\text{ 或 } x_2 = \\frac{-1-\\sqrt{5}}{2}") {
		t.Fatal("0422-P0-4: quadratic formula fraction \\frac{-1 \\pm \\sqrt{5}}{2} must expand to two roots")
	}
	singleRootOnPM := grader.EnforceSafetyGates(grader.GradedQuestion{
		QuestionNo: "5b", Page: 1, Verdict: "correct", Score: &sc5, MaxScore: 5, Status: "ok",
		StudentAnswerLatex: "x = 1 + \\sqrt{2}",
	}, &grader.StandardItem{No: "5b", Kind: "written", MaxScore: 5, AnswerLatex: "x = 1 \\pm \\sqrt{2}"})
	if singleRootOnPM.Status != "needs_review" {
		t.Fatalf("0422-P0-4: missing root on x = 1 \\pm \\sqrt{2} must be intercepted on Verdict=correct: %+v", singleRootOnPM)
	}
	if !grader.CanonValueEqual("\\frac{-3}{2}", "-\\frac{3}{2}") || !grader.CanonValueEqual("\\frac{-3}{2}", "-1.5") {
		t.Fatal("0422-P0-4: signed numerator fraction \\frac{-3}{2} must equal -\\frac{3}{2} and -1.5")
	}
	if grader.CanonValueEqual("x = -3", "x = 2 \\text{ 或 } x = -3") {
		t.Fatal("incomplete single root x=-3 must NEVER equal two-root x=2 或 x=-3")
	}
	if !grader.CanonValueEqual("x_1 = -3, x_2 = 2", "x = 2 \\text{ 或 } x = -3") {
		t.Fatal("indexed roots x_1=-3, x_2=2 must equal x=2 或 x=-3")
	}
	if !grader.CanonValueEqual("x = \\pm 2", "x_1 = 2 \\quad x_2 = -2") {
		t.Fatal("x=\\pm 2 must equal x_1=2, x_2=-2")
	}
	if grader.CanonValueEqual("x = -3", "x \\ge -3") || grader.CanonConsensusKey("x >= -3") == "-3" {
		t.Fatal("inequality x >= -3 must NEVER collapse to x = -3")
	}
	if !grader.CanonValueEqual("\\frac{CE}{DG} = \\frac{CD}{AD} = \\frac{CD}{DP} = k", "k") {
		t.Fatal("genuine chained equality must extract final simplified value k")
	}
	// Missing-root partial verdict comment must NOT be rewritten as "最终结论与参考答案一致".
	missRootChecked := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo: "6", Page: 1, Verdict: "partial", Score: &sc2, MaxScore: 5, Status: "ok",
		StudentAnswerLatex: "x = -3",
		Comment:            "漏掉正根 x=2，正确答案应为 x=2 或 x=-3，扣 3 分。",
	}, &grader.StandardItem{No: "6", Kind: "written", MaxScore: 5, AnswerLatex: "x = 2 \\text{ 或 } x = -3"})
	if !strings.Contains(missRootChecked.Comment, "正确答案应为 x=2 或 x=-3") {
		t.Fatalf("legitimate missing-root deduction comment was wrongly overwritten: %q", missRootChecked.Comment)
	}

	// 6. Geometry symbol mismatch on "correct" & verified conclusion penalized (Liu Weixi & Chen Yanxin).
	liuChecked := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo: "1(2)②", Page: 1, Verdict: "correct", Score: &sc0, MaxScore: 0, Status: "ok",
		StudentAnswerLatex: "\\frac{CF}{DG}", Comment: "推导正确",
	}, &grader.StandardItem{No: "1(2)②", Kind: "written", MaxScore: 0, StemLatex: "求 \\frac{CE}{DG} 的值（用含 k 的式子表示）", AnswerLatex: "k"})
	if liuChecked.Status != "needs_review" || liuChecked.HardGateReason == "" {
		t.Fatalf("CF/DG vs k must force hard needs_review: %+v", liuChecked)
	}

	chenChecked := grader.CheckStandard(grader.GradedQuestion{
		QuestionNo: "1(2)②", Page: 1, Verdict: "partial", Score: &sc0, MaxScore: 0, Status: "ok",
		StudentAnswerLatex: "\\frac{CE}{DG}=k",
		Comment:            "学生由对称性得 CE=ED 缺乏依据，标准答案应为 \\sqrt{1-k^2}，故判半对。",
	}, &grader.StandardItem{
		No: "1(2)②", Kind: "written", MaxScore: 0,
		StemLatex: "求 \\frac{CE}{DG} 的值", AnswerLatex: "k", AnswerSource: "ai_generated",
	})
	if chenChecked.Status != "needs_review" || chenChecked.HardGateReason == "" || strings.Contains(chenChecked.Comment, "sqrt{1-k^2}") {
		t.Fatalf("penalized answer matching standard conclusion must force needs_review and scrub anti-std claim: %+v", chenChecked)
	}
}

// @regression HB-REG-CARBON-AUDIT-20270101
func TestBatchConsensusRecallAndMistakeQuarantinePG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, _ := seedUserAndSession(t, env, "t_e2e_quarantine", "teacher")
	pid := seedProvider(t, env, teacherID, false, "gpt-test-quarantine")
	seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid, "embeddingMode": "local"})

	batchID := uuid.NewString()
	// Seed ready AI DraftStandard with unverified AI analysisLatex.
	draftJSON := `{"status":"ready","updatedAt":"2026-12-31T00:00:00.000Z","questions":[` +
		`{"no":"1","kind":"written","maxScore":10,"stemLatex":"解方程 2x=6","answerLatex":"x=3","analysisLatex":"UNVERIFIED_AI_DRAFT_ANALYSIS_SECRET","rubric":[]},` +
		`{"no":"2","kind":"written","maxScore":10,"stemLatex":"求函数最值","answerLatex":"5","analysisLatex":"UNVERIFIED_AI_DRAFT_ANALYSIS_Q2","rubric":[]}` +
		`]}`
	_, err := env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, high_res, solve_before_grade, recheck_mode, draft_standard, created_at)
		VALUES ($1, $2, '错题隔离与共识撤回真链路测试', $3, '', '[]'::jsonb, '', false, false, 'off', $4::jsonb, $5)`,
		batchID, teacherID, pid, draftJSON, now)
	if err != nil {
		t.Fatal(err)
	}

	srcKey := "uploads/e2e-sub.jpg"
	_ = env.store.Put(ctx, srcKey, makeTinyJPEG(t, 200, 200))
	srcFiles := `[{"key":"` + srcKey + `","name":"p1.jpg","mime":"image/jpeg","size":512}]`

	seedQueuedSub := func(label, runID string) string {
		subID := uuid.NewString()
		_, err := env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, grading_run_id, created_at, updated_at)
			VALUES ($1, $2, $3, $4::jsonb, 0, 'queued', $5, $6, $6)`,
			subID, batchID, label, srcFiles, runID, now)
		if err != nil {
			t.Fatal(err)
		}
		return subID
	}

	// Sub1: Q1 is wrong+needs_review (must NOT enter mistakes!), Q2 is partial+ok with answer "4" (enters mistakes, but analysis_latex MUST be "" not AI draft analysis!).
	// Sub2 & Sub3: Q2 has identical answer "4" graded correct+ok -> triggers ReconcileBatchConsensus Rule C1 -> recalls Sub1 Q2 to needs_review AND withdraws Sub1 Q2's mistake row!
	var callIdx atomic.Int32
	askStub := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		n := callIdx.Add(1)
		var results []map[string]any
		if n == 1 {
			results = []map[string]any{
				{
					"question_no": "1", "page": 1, "pages": []int{1},
					"verdict": "wrong", "score": 0.0, "max_score": 10.0,
					"needs_review": true, "student_answer_latex": "x=2",
					"comment": "字迹模糊待核对", "question_to_teacher": "请确认学生写的是 2 还是 3",
					"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{100, 100, 500, 250}}},
				},
				{
					"question_no": "2", "page": 1, "pages": []int{1},
					"verdict": "partial", "score": 6.0, "max_score": 10.0,
					"needs_review": false, "student_answer_latex": "4",
					"comment":        "AI批改评语严禁混入解析",
					"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{100, 300, 500, 450}}},
				},
			}
		} else {
			results = []map[string]any{
				{
					"question_no": "1", "page": 1, "pages": []int{1},
					"verdict": "correct", "score": 10.0, "max_score": 10.0,
					"needs_review": false, "student_answer_latex": "x=3", "comment": "正确",
					"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{100, 100, 500, 250}}},
				},
				{
					"question_no": "2", "page": 1, "pages": []int{1},
					"verdict": "correct", "score": 10.0, "max_score": 10.0,
					"needs_review": false, "student_answer_latex": "4", "comment": "正确",
					"answer_regions": []map[string]any{{"page": 1, "bbox": []float64{100, 300, 500, 450}}},
				},
			}
		}
		raw := map[string]any{"results": results}
		v, err := req.Validate(raw)
		if err != nil {
			return nil, err
		}
		return &agent.RunResult{Data: v, Meta: agent.AIMeta{Model: "gpt-test-quarantine", CallID: uuid.NewString(), InputTokens: 40, OutputTokens: 20}}, nil
	}

	deps := &grader.WorkerDeps{
		Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir, AskOverride: askStub,
	}
	worker := &grader.GradeSubmissionWorker{Deps: deps}

	sub1 := seedQueuedSub("陈同学", "run-s1")
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: sub1, BatchID: batchID, RunID: "run-s1"}); err != nil {
		t.Fatalf("RunSubmission sub1: %v", err)
	}

	// Verify after Sub1: ONLY Q2 (status='ok', verdict='partial') created a mistake row; Q1 (status='needs_review') created 0 mistake rows;
	// AND Q2's mistake row has analysis_latex == "" (unverified candidate AI draft analysis was NOT copied!).
	var mistakeCnt int
	var mQNo, mAnalysis string
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1`, teacherID).Scan(&mistakeCnt)
	if mistakeCnt != 1 {
		t.Fatalf("expected exactly 1 confirmed mistake after sub1 (needs_review Q1 must be quarantined), got %d", mistakeCnt)
	}
	err = env.pool.QueryRow(ctx, `
		SELECT qr.question_no, m.analysis_latex
		FROM mistakes m JOIN question_results qr ON qr.id = m.question_result_id
		WHERE m.owner_id = $1`, teacherID).Scan(&mQNo, &mAnalysis)
	if err != nil || mQNo != "2" {
		t.Fatalf("expected mistake for Q2 only, got qNo=%q err=%v", mQNo, err)
	}
	if mAnalysis != "" {
		t.Fatalf("unverified AI draft analysis leaked into mistakes.analysis_latex: %q", mAnalysis)
	}

	// Now run Sub2 & Sub3 (peers answering "4" on Q2 and graded correct) -> triggers ReconcileBatchConsensus -> recalls Sub1 Q2 AND withdraws its mistake row!
	sub2 := seedQueuedSub("张同学", "run-s2")
	sub3 := seedQueuedSub("李同学", "run-s3")
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: sub2, BatchID: batchID, RunID: "run-s2"}); err != nil {
		t.Fatalf("RunSubmission sub2: %v", err)
	}
	if err := worker.RunSubmission(ctx, queue.GradeSubmissionArgs{SubmissionID: sub3, BatchID: batchID, RunID: "run-s3"}); err != nil {
		t.Fatalf("RunSubmission sub3: %v", err)
	}

	var q2Status string
	var sub1RevCnt int32
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE submission_id = $1 AND question_no = '2'`, sub1).Scan(&q2Status)
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count FROM submissions WHERE id = $1`, sub1).Scan(&sub1RevCnt)
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id = $1`, teacherID).Scan(&mistakeCnt)
	if q2Status != "needs_review" || sub1RevCnt != 2 {
		t.Fatalf("expected sub1 Q2 recalled to needs_review (needs_review_count=2), got status=%q cnt=%d", q2Status, sub1RevCnt)
	}
	if mistakeCnt != 0 {
		t.Fatalf("expected recalled result's premature mistake row withdrawn (count=0), got %d", mistakeCnt)
	}
}

// @regression HB-REG-CARBON-AUDIT-20270101
func TestRecheckOnlyGate1MultiModuleAndMathWitnessPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	teacherID, _ := seedUserAndSession(t, env, "t_gate_witness", "teacher")
	pid := seedProvider(t, env, teacherID, false, "gpt-gate-witness")
	seedUserPrefs(t, env, teacherID, map[string]any{"providerId": pid})

	// Part 1 (P0-3): RecheckOnly on a Gate-1-blocked row (CF/DG vs standard k) MUST keep status='needs_review' even when recheck agrees!
	bRecheck := uuid.NewString()
	sRecheck := uuid.NewString()
	rRecheck := uuid.NewString()
	dsJSON := `{"status":"ready","updatedAt":"2026-12-31T00:00:00.000Z","questions":[{"no":"1","kind":"written","maxScore":5,"stemLatex":"求 CE/DG（用含 k 的式子表示）","answerLatex":"k","analysisLatex":"","rubric":[]}]}`
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, provider_id, reference_text, reference_files, instructions, recheck_mode, draft_standard, created_at)
		VALUES ($1,$2,'RecheckOnly门禁测试',$3,'','[]'::jsonb,'','smart',$4::jsonb,$5)`, bRecheck, teacherID, pid, dsJSON, now)
	_ = env.store.Put(ctx, grader.SubmissionPageKey(sRecheck, 1, "preview"), makeTinyJPEG(t, 200, 200))
	_ = env.store.Put(ctx, grader.SubmissionPageKey(sRecheck, 1, "full"), makeTinyJPEG(t, 200, 200))
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, rendered_page_set_id, created_at, updated_at)
		VALUES ($1,$2,'刘同学','[]'::jsonb,1,'done',$1,$3,$3)`, sRecheck, bRecheck, now)
	reqID := "rc-only-1"
	rcOpts, _ := json.Marshal(map[string]any{"recheckOnly": true, "requestId": reqID})
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, regrade_options, updated_at)
		VALUES ($1,$2,0,'1',1,'[1]'::jsonb,'correct',5,5,'regrading','\frac{CF}{DG}','误判满分',$3,$4)`,
		rRecheck, sRecheck, rcOpts, now)

	rcStub := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		raw := map[string]any{
			"reading": "\\frac{CF}{DG}", "verdict": "correct", "score": 5.0, "max_score": 5.0,
			"step_scores": []any{}, "part_results": []any{}, "issues": []string{},
			"comment": "同意满分", "intentSummary": "CF/DG", "questionToTeacher": "",
		}
		v, err := req.Validate(raw)
		if err != nil {
			return nil, err
		}
		return &agent.RunResult{Data: v, Meta: agent.AIMeta{Model: "gpt-rc", CallID: uuid.NewString(), InputTokens: 20, OutputTokens: 10}}, nil
	}
	regradeWorker := &grader.RegradeQuestionWorker{
		Deps: &grader.WorkerDeps{Pool: env.pool, Box: env.box, Store: env.store, PyTools: env.pyClient, WorkDir: env.workDir, RecheckAskOverride: rcStub},
	}
	if err := regradeWorker.RunRegrade(ctx, queue.RegradeQuestionArgs{ResultID: rRecheck, RequestID: reqID}); err != nil {
		t.Fatalf("RunRegrade RecheckOnly: %v", err)
	}
	var afterRCStatus string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id = $1`, rRecheck).Scan(&afterRCStatus)
	if afterRCStatus != "needs_review" {
		t.Fatalf("RecheckOnly bypassed Gate-1 and flipped CF/DG vs k to %q (want needs_review)", afterRCStatus)
	}

	// Part 2 (P0-4): Multi-module duplicate question_no="1." across pi_mod1 and pi_mod2.
	paperID, qMod1, qMod2, bMod := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'多模块重号卷','数学','[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","size":10}]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`,
		paperID, teacherID, now)
	_, _ = env.pool.Exec(ctx, `INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, content_fingerprint, created_at, updated_at)
		VALUES ($1,$2,'verified','数学','choice',3,'模块一第1题','B','fp-m1',$4,$4),
		       ($3,$2,'verified','数学','choice',3,'模块二第1题','C','fp-m2',$4,$4)`,
		qMod1, teacherID, qMod2, now)
	piMod1, piMod2 := uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$3,$4,0,'1.',3,$5,$5), ($6,$2,$7,$4,1,'1.',3,$5,$5)`,
		piMod1, paperID, qMod1, teacherID, now, piMod2, qMod2)
	_, _ = env.pool.Exec(ctx, `INSERT INTO batches (id, owner_id, paper_id, title, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,$3,'多模块测试','','[]'::jsonb,'',$4)`, bMod, teacherID, paperID, now)

	subM1, subM2 := uuid.NewString(), uuid.NewString()
	_, _ = env.pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,'甲','[]'::jsonb,1,'done',$3,$3), ($4,$2,'乙','[]'::jsonb,1,'done',$3,$3)`,
		subM1, bMod, now, subM2)
	// SubM1 answers "B" on Module 1 (correct) and is MISSING Module 2!
	// SubM2 answers "B" on Module 1 (correct) and "B" on Module 2 (wrong)!
	_, _ = env.pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, selected_option, updated_at)
		VALUES ($1,$2,$3,$3,$4,0,'1.',1,'[1]'::jsonb,'correct',3,3,'ok','B','B',$9),
		       ($5,$6,$3,$3,$4,0,'1.',1,'[1]'::jsonb,'correct',3,3,'ok','B','B',$9),
		       ($7,$6,$8,$8,$10,1,'1.',1,'[1]'::jsonb,'wrong',0,3,'ok','B','B',$9)`,
		uuid.NewString(), subM1, piMod1, qMod1,
		uuid.NewString(), subM2,
		uuid.NewString(), piMod2, now, qMod2)

	// ReadReportRows MUST detect SubM1's missing Module 2 "1." slot!
	_, gate, err := grader.ReadReportRows(ctx, env.pool, bMod, teacherID)
	if err != nil {
		t.Fatalf("ReadReportRows multi-module: %v", err)
	}
	if gate.CanGenerate {
		t.Fatal("ReadReportRows swallowed missing Module 2 duplicate question_no='1.'!")
	}

	// ReconcileBatchConsensus MUST NOT mix piMod1 ("correct") with piMod2 ("wrong") despite identical question_no="1." and answer="B"!
	if err := grader.ReconcileBatchConsensus(ctx, regradeWorker.Deps, bMod); err != nil {
		t.Fatalf("ReconcileBatchConsensus multi-module: %v", err)
	}
	var modNeedsRev int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM question_results r JOIN submissions s ON s.id=r.submission_id WHERE s.batch_id=$1 AND r.status<>'ok'`, bMod).Scan(&modNeedsRev)
	if modNeedsRev != 0 {
		t.Fatalf("multi-module duplicate question_no falsely recalled %d results across distinct paper_item_ids", modNeedsRev)
	}

	// Part 3 (P1-2): MathWitnessSession + VerifyMathWitness + VerifyMathReceipt deterministic gate in SolveBeforeGrade.
	signKey := []byte("unit-test-witness-hmac-key")
	witnessSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/math/verify-witness":
			var req pytools.MathWitnessVerifyRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			allOK := len(req.Queries) > 0
			qOut := make([]pytools.MathWitnessQueryResult, len(req.Queries))
			for i, q := range req.Queries {
				if strings.TrimSpace(q.CandidateExpr) == "k" {
					qOut[i] = pytools.MathWitnessQueryResult{Name: q.Name, Verified: true, SamplesChecked: 3}
				} else {
					allOK = false
					qOut[i] = pytools.MathWitnessQueryResult{
						Name: q.Name, Verified: false, SamplesChecked: 3,
						Counterexample: map[string]any{"param": 0.25, "measured": 0.8, "candidate": 0.6},
					}
				}
			}
			var receipt string
			if allOK {
				vItems := make([]map[string]string, 0, len(req.Queries))
				for _, q := range req.Queries {
					sum := sha256.Sum256([]byte(q.CandidateExpr))
					vItems = append(vItems, map[string]string{
						"name":             q.Name,
						"candidate_sha256": hex.EncodeToString(sum[:]),
					})
				}
				body, _ := json.Marshal(map[string]any{
					"tenant_id":        strings.TrimSpace(req.TenantID),
					"job_id":           strings.TrimSpace(req.JobID),
					"policy_version":   "math-gate-v1",
					"passed":           true,
					"landlock":         "enforced_zero_fs",
					"verified_queries": vItems,
				})
				mac := hmac.New(sha256.New, signKey)
				mac.Write(body)
				sig := hex.EncodeToString(mac.Sum(nil))
				receipt = "math-v1." + base64.URLEncoding.EncodeToString(body) + "." + sig
			}
			_ = json.NewEncoder(w).Encode(pytools.MathWitnessVerifyResponse{
				OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
				AllQueriesVerified: allOK, Queries: qOut, SampleCount: 3, MathGateReceipt: receipt,
			})
		case "/v2/math/verify-receipt":
			var body struct {
				Receipt string `json:"receipt"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			parts := strings.Split(body.Receipt, ".")
			valid := false
			if len(parts) == 3 && parts[0] == "math-v1" {
				if raw, derr := base64.URLEncoding.DecodeString(parts[1]); derr == nil {
					mac := hmac.New(sha256.New, signKey)
					mac.Write(raw)
					valid = hmac.Equal([]byte(hex.EncodeToString(mac.Sum(nil))), []byte(parts[2]))
				}
			}
			_ = json.NewEncoder(w).Encode(pytools.MathReceiptVerifyResponse{OK: valid, Valid: valid})
		default:
			http.NotFound(w, r)
		}
	}))
	defer witnessSrv.Close()
	wPy, err := pytools.NewClient(pytools.Config{BaseURL: witnessSrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	defer wPy.Close()

	tools, execTool := agent.BuildPyToolsSet(agent.PyToolsBridgeConfig{PyTools: wPy})

	// 3a. Falsified candidate "sqrt(1 - k**2)" MUST be rejected by req.Validate when submitted as "\sqrt{1-k^2}",
	//     and accepted cleanly without UnverifiedGeometryAnchorTag once verified as "k" with valid receipt!
	solved, _, err := grader.SolveBeforeGrade(ctx, grader.SolveBeforeGradeInput{
		Pages:       []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Tools:       tools,
		ExecuteTool: execTool,
		Ask: func(runCtx context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			// Step 1: Model tests false formula sqrt(1 - k**2)
			_, err := req.ExecuteTool(runCtx, "verify_geometry_numeric", json.RawMessage(`{
				"construction_code":"def build(t): return {}",
				"sample_params":[0.1,0.2,0.3],
				"invariants":["True"],
				"queries":[{"name":"ratio","measured_expr":"k","candidate_expr":"sqrt(1 - k**2)"}]
			}`))
			if err != nil {
				return nil, err
			}
			// Model stubbornly tries to submit the falsified formula \sqrt{1-k^2} -> Validate MUST reject!
			badSubmit := map[string]any{
				"questions": []map[string]any{{
					"no": "1", "kind": "written", "maxScore": 5,
					"stemLatex": "如图，AB 是 \\odot O 直径，求 CE/DG", "answerLatex": "\\sqrt{1-k^2}", "analysisLatex": "臆测",
				}},
			}
			if _, verr := req.Validate(badSubmit); verr == nil {
				t.Fatal("expected Validate to reject counterexample-falsified answerLatex \\sqrt{1-k^2}!")
			}
			// Step 2: Model tests true formula "k" -> gets valid HMAC MathGateReceipt -> Validate succeeds!
			_, err = req.ExecuteTool(runCtx, "verify_geometry_numeric", json.RawMessage(`{
				"construction_code":"def build(t): return {}",
				"sample_params":[0.1,0.2,0.3],
				"invariants":["True"],
				"queries":[{"name":"ratio","measured_expr":"k","candidate_expr":"k"}]
			}`))
			if err != nil {
				return nil, err
			}
			goodSubmit := map[string]any{
				"questions": []map[string]any{{
					"no": "1", "kind": "written", "maxScore": 5,
					"stemLatex": "如图，AB 是 \\odot O 直径，求 CE/DG", "answerLatex": "k", "analysisLatex": "相似得 k",
				}},
			}
			v, verr := req.Validate(goodSubmit)
			if verr != nil {
				return nil, verr
			}
			return &agent.RunResult{Data: v}, nil
		},
	})
	if err != nil || len(solved) != 1 || solved[0].AnswerLatex != "k" || strings.Contains(solved[0].AnalysisLatex, grader.UnverifiedGeometryAnchorTag) {
		t.Fatalf("expected verified geometry anchor 'k' without unverified tag, got %+v err=%v", solved, err)
	}

	// 3b. Planar geometry question solved WITHOUT calling verify_geometry_numeric gets UnverifiedGeometryAnchorTag
	//     and holds penalized student results in needs_review!
	unverifiedSolved, _, err := grader.SolveBeforeGrade(ctx, grader.SolveBeforeGradeInput{
		Pages:       []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Tools:       tools,
		ExecuteTool: execTool,
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			v, verr := req.Validate(map[string]any{
				"questions": []map[string]any{{
					"no": "1", "kind": "written", "maxScore": 5,
					"stemLatex": "如图，在 \\triangle ABC 中，求证并求比值", "answerLatex": "2", "analysisLatex": "纯手推未验算",
				}},
			})
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil || len(unverifiedSolved) != 1 || !strings.Contains(unverifiedSolved[0].AnalysisLatex, grader.UnverifiedGeometryAnchorTag) {
		t.Fatalf("expected UnverifiedGeometryAnchorTag when witness tool skipped, got %+v err=%v", unverifiedSolved, err)
	}
	sc0 := 0.0
	heldPenalized := grader.EnforceSafetyGates(grader.GradedQuestion{
		QuestionNo: "1", Page: 1, Verdict: "wrong", Score: &sc0, MaxScore: 5, Status: "ok", StudentAnswerLatex: "3",
	}, &grader.StandardItem{
		No: "1", Kind: "written", MaxScore: 5, AnswerLatex: "2", AnswerSource: "ai_generated", UnverifiedGeometry: true,
	})
	if heldPenalized.Status != "needs_review" || heldPenalized.HardGateReason != "unverified_geometry_anchor" {
		t.Fatalf("expected penalized result on unverified geometry anchor held in needs_review, got %+v", heldPenalized)
	}
}
