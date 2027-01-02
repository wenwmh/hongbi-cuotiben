package grader

import (
	"context"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

// @regression HB-REG-REAL-E2E-20261229
func TestBlindRecheckProjection(t *testing.T) {
	primary := RecheckPrimarySummary{Verdict: "partial", Score: floatPtr(2), MaxScore: 5, Status: "needs_review",
		StudentAnswerLatex: "x=-37", Comment: "only-primary-comment", StudentSteps: []string{"only-primary-step"}}
	input := RecheckQuestionInput{QuestionNo: "8", ExpectedMaxScore: 5, Primary: primary,
		Ask: func(ctx context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			for _, secret := range []string{"primaryGrade", "x=-37", "only-primary", "agreed"} {
				if strings.Contains(req.SystemPrompt, secret) {
					t.Fatalf("primary leaked %q", secret)
				}
			}
			return masteryResponse(map[string]any{"reading": "x = -37", "verdict": "partial", "score": 2, "max_score": 5,
				"intentSummary": "代入求解", "issues": []string{}, "comment": "仅列式正确"})(ctx, req)
		}}
	rc, err := RecheckSingleQuestion(t.Context(), input)
	if err != nil || !rc.Agreed || rc.Evidence.IntentSummary != "代入求解" {
		t.Fatalf("blind result %+v %v", rc, err)
	}
	row := GradedQuestion{Pages: []int{1}, Status: "needs_review", PrimaryStatus: "ok", Verdict: "partial", Score: primary.Score, MaxScore: 5, StudentAnswerLatex: primary.StudentAnswerLatex}
	audit := RecheckAuditRecord{Status: RecheckAuditAgreed}
	applyRecheck(&row, rc, &audit, nil)
	if row.Status != "ok" {
		t.Fatal("confirmed retry of primary-ok row blocked")
	}
	explicitReview := GradedQuestion{
		Pages: []int{1}, Status: "needs_review", PrimaryStatus: "needs_review",
		Verdict: "partial", Score: primary.Score, MaxScore: 5, StudentAnswerLatex: primary.StudentAnswerLatex,
		QuestionToTeacher: "几何沙箱检出反例，需结合步骤确认",
		Alternatives: []ReadingOption{
			{Label: "判错", Reading: "x=-37", Outcome: "wrong", EarnedScore: floatPtr(0), Rationale: "沙箱反例不成立"},
		},
	}
	explicitAudit := RecheckAuditRecord{Status: RecheckAuditAgreed}
	applyRecheck(&explicitReview, rc, &explicitAudit, nil)
	if explicitReview.Status != "needs_review" {
		t.Fatal("explicit primary needs_review must NOT be washed to ok by blind agreement")
	}
	if explicitAudit.Evidence == nil || !strings.Contains(explicitAudit.Evidence.QuestionToTeacher, "几何沙箱检出反例") || len(explicitAudit.Evidence.Alternatives) != 1 {
		t.Fatalf("primary questionToTeacher / alternatives lost on blind agreement: %+v", explicitAudit.Evidence)
	}
	row.HasIncompletePages = true
	applyRecheck(&row, rc, &audit, nil)
	if row.Status != "needs_review" {
		t.Fatal("missing page auto-cleared")
	}
	for _, change := range []func(*QuestionRecheck){
		func(r *QuestionRecheck) { r.Evidence.Reading = "" },
		func(r *QuestionRecheck) { r.Evidence.Reading = "x=37" },
		func(r *QuestionRecheck) { r.Evidence.QuestionToTeacher = "是否有负号？" },
		func(r *QuestionRecheck) { r.Issues = []string{"负号不清"} },
		func(r *QuestionRecheck) { r.StepScores = []StepScoreItem{{Step: "列式", Score: 2, MaxScore: 2}} },
		func(r *QuestionRecheck) { r.Score = floatPtr(1) },
	} {
		copy := *rc
		change(&copy)
		ComparePrimaryAndBlindRecheck(primary, &copy, nil)
		if copy.Agreed || copy.Status != "pending" {
			t.Fatalf("unsafe agreement %+v", copy)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestCandidateProjectionLadder(t *testing.T) {
	first := ReadingOption{Reading: "x=1", Outcome: "wrong", EarnedScore: floatPtr(0)}
	second := ReadingOption{Reading: "x=-1", Outcome: "wrong", EarnedScore: floatPtr(0)}
	if got := BuildReviewCandidates(5, first, second, ReviewEvidence{}); len(got) != 2 || got[1].Reading != "x=-1" {
		t.Fatal(got)
	}
	if prompt := DisputeQuestion(first, second, "", ""); !strings.Contains(prompt, "x=-1") || !strings.Contains(prompt, "x=1") {
		t.Fatal(prompt)
	}
	for _, sides := range [][2]ReadingOption{{first, {}}, {{}, second}, {{}, {}}} {
		if got := BuildReviewCandidates(5, sides[0], sides[1], ReviewEvidence{}); len(got) < 2 || len(got) > 4 {
			t.Fatal(got)
		}
	}
	rubric := []RubricItem{{ID: "a", Step: "列式", Points: 2}, {ID: "b", Step: "代入", Points: 3}}
	for _, e := range []ReviewEvidence{
		{Rubric: rubric},
		{Parts: []StandardPartItem{{PartNo: "一", MaxScore: 2, Rubric: rubric[:1]}, {PartNo: "二", MaxScore: 3}}},
	} {
		options := BuildReviewCandidates(5, ReadingOption{}, ReadingOption{}, e)
		if len(options) < 2 || options[0].Outcome != "partial" || *options[0].EarnedScore != 2 {
			t.Fatalf("bad ladder %+v", options)
		}
		for _, option := range options {
			if err := option.Validate(5, e.Rubric, e.Parts); err != nil {
				t.Fatal(err)
			}
		}
		broken := options[0].ReadingOption
		broken.EarnedScore = floatPtr(1)
		if broken.Validate(5, e.Rubric, e.Parts) == nil {
			t.Fatal("non-conserving candidate")
		}
	}
	a := ReadingOption{Reading: "x=1", Outcome: "partial", EarnedScore: floatPtr(2), StepScores: []StepScoreItem{
		{StepID: "a", Step: "列式", Score: 2, MaxScore: 2}, {StepID: "b", Step: "代入", MaxScore: 3}}}
	b := a
	b.StepScores = append([]StepScoreItem(nil), a.StepScores...)
	b.StepScores[0].Score, b.StepScores[1].Score = 0, 2
	if len(BuildReviewCandidates(5, a, b, ReviewEvidence{Rubric: rubric})) != 2 || !strings.Contains(DisputeQuestion(a, b, "", ""), "列式") {
		t.Fatal("lost step difference")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestRecheckTierOnlyExactObjective(t *testing.T) {
	if MaxRecheckPerSubmission != 30 {
		t.Fatal(MaxRecheckPerSubmission)
	}
	blank := GradedQuestion{QuestionNo: "1", Status: "ok", Pages: []int{1}, Score: floatPtr(0), MaxScore: 4, Verdict: "blank"}
	if len(tierRechecks([]GradedQuestion{blank}, map[string]*StandardItem{"1": {Kind: "choice", MaxScore: 4, AnswerLatex: "A"}}, 30, map[string]RecheckAuditRecord{})) != 1 {
		t.Fatal("blank requires original image")
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestBlindRecheckBlankReadings(t *testing.T) {
	for _, tc := range []struct {
		first, second, verdict string
		agree                  bool
	}{
		{"", "", "blank", true},
		{"未作答", "", "blank", true},
		{"未答", "空白", "blank", true},
		{"未答", "x=-1", "blank", false},
		{"x=1", "", "blank", false},
		{"", "", "wrong", false},
	} {
		row := GradedQuestion{Verdict: tc.verdict, StudentAnswerLatex: tc.first, Score: floatPtr(0),
			MaxScore: 5, Pages: []int{1}, Status: "needs_review"}
		rc := &QuestionRecheck{Verdict: tc.verdict, Score: floatPtr(0), MaxScore: 5, Evidence: ReviewEvidence{Reading: tc.second}}
		ComparePrimaryAndBlindRecheck(primarySummary(row), rc, nil)
		audit := RecheckAuditRecord{Status: RecheckAuditAgreed}
		applyRecheck(&row, rc, &audit, nil)
		if rc.Agreed != tc.agree || (row.Status == "ok") != tc.agree || !tc.agree && rc.AuditReason != "reading_mismatch" {
			t.Fatalf("%+v: status=%s, rc=%+v", tc, row.Status, rc)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestBlindRecheckRetainsPositionAndWindowWarnings(t *testing.T) {
	retry, err := restorePrimary(sqlcgen.QuestionResult{QuestionNo: "1", Page: 1, Pages: []byte("[]"),
		AiMeta:  []byte(`{"callId":"old","positionWarning":"位置重叠","extraCalls":[{"callId":"previous"}]}`),
		Verdict: "review", Comment: "AI 漏判本题"})
	if err != nil || retry.AIMeta == nil || retry.AIMeta.CallID != "old" || len(retry.AIMeta.ExtraCalls) != 1 ||
		retry.PositionWarning != "位置重叠" || len(retry.Pages) != 1 || retry.Pages[0] != 1 {
		t.Fatalf("retry lost primary metadata %+v: %v", retry, err)
	}
	if len(tierRechecks([]GradedQuestion{*retry}, nil, 1, map[string]RecheckAuditRecord{})) != 1 {
		t.Fatal("retry with original metadata treated as unlocated")
	}
	for _, row := range []GradedQuestion{
		{AIMeta: retry.AIMeta}, {PositionWarning: "定位异常"},
		{AnswerRegions: []AnswerRegion{{Warning: "裁片错位"}}}, {Comment: "原卷提示：" + CrossWindowReviewNote},
	} {
		row.Pages, row.Verdict, row.Score, row.MaxScore = []int{1}, "wrong", floatPtr(0), 5
		row.Status, row.StudentAnswerLatex = "needs_review", "x=3"
		rc := &QuestionRecheck{Status: "agreed", Agreed: true, Verdict: "wrong", Score: floatPtr(0), MaxScore: 5, Evidence: ReviewEvidence{Reading: "x=3"}}
		applyRecheck(&row, rc, &RecheckAuditRecord{Status: RecheckAuditAgreed}, nil)
		if !rc.Agreed || row.Status != "needs_review" {
			t.Fatalf("location or window warning cleared: %+v", row)
		}
	}
}

// @regression HB-REG-REAL-E2E-20261229
func TestCandidateProjectionDedupAndIssues(t *testing.T) {
	a := ReadingOption{Reading: "x=1", Outcome: "partial", EarnedScore: floatPtr(2),
		StepScores: []StepScoreItem{{StepID: "a", Step: "列式", Score: 2, MaxScore: 2}, {StepID: "b", Step: "计算", MaxScore: 3}}}
	b := a
	b.Reading = ""
	b.StepScores = []StepScoreItem{a.StepScores[1], a.StepScores[0]}
	if got := BuildReviewCandidates(5, a, b, ReviewEvidence{}); len(got) != 1 || got[0].Reading != "x=1" {
		t.Fatal(got)
	}
	b.Reading = "x=-1"
	if a.SameGrade(b) {
		t.Fatal("opposite signs lost")
	}
	part := GradedPartResult{PartNo: "(1)", StudentAnswerLatex: "x=1", Verdict: "partial", Score: floatPtr(2), MaxScore: 5}
	a.PartScores = []GradedPartResult{part}
	part.StudentAnswerLatex = ""
	b.Reading, b.PartScores = "", []GradedPartResult{part}
	if !a.SameGrade(b) || !partReadingsDiffer(a.PartScores, b.PartScores) {
		t.Fatal("candidate dedup must tolerate missing part readings while blind comparison stays strict")
	}
	a.PartScores = nil
	rc := &QuestionRecheck{Verdict: a.Outcome, Score: a.EarnedScore, MaxScore: 5, StepScores: a.StepScores,
		Evidence: ReviewEvidence{Reading: a.Reading}, Issues: []string{"末行负号不确定"}}
	ComparePrimaryAndBlindRecheck(RecheckPrimarySummary{Verdict: a.Outcome, Score: a.EarnedScore,
		MaxScore: 5, StepScores: a.StepScores, StudentAnswerLatex: a.Reading}, rc, nil)
	if rc.AuditReason != "recheck_issues_flagged" || len(BuildReviewCandidates(5, a, a, rc.Evidence)) < 2 {
		t.Fatalf("issue lost alternatives: %+v", rc)
	}
}

// @invariant HB-INV-REVIEW-CANDIDATES
func TestTargetedCompositeAndProgressiveStepCandidates(t *testing.T) {
	zero := 0.0
	compositePrimary := ReadingOption{
		Reading:     "(1) 70°；(2)① 全等；(2)② k",
		Outcome:     "partial",
		EarnedScore: &zero,
		PartScores: []GradedPartResult{
			{PartNo: "(1)", Verdict: "correct", Score: &zero, MaxScore: 0, StudentAnswerLatex: "70^\\circ"},
			{PartNo: "(2)①", Verdict: "correct", Score: &zero, MaxScore: 0, StudentAnswerLatex: "\\triangle GAC\\cong\\triangle GDP"},
			{PartNo: "(2)②", Verdict: "partial", Score: &zero, MaxScore: 0, StudentAnswerLatex: "k"},
		},
	}
	cands := BuildReviewCandidates(0, compositePrimary, ReadingOption{}, ReviewEvidence{})
	if len(cands) != 3 {
		t.Fatalf("expected exactly 3 targeted composite candidates without settled-part wipeout, got %d: %+v", len(cands), cands)
	}
	var sawPartWrongKeepSettled, sawPartCorrect bool
	for _, c := range cands {
		if len(c.PartScores) != 3 || c.PartScores[0].Verdict != "correct" || c.PartScores[1].Verdict != "correct" {
			t.Fatalf("candidate overwrote settled subquestions: %+v", c)
		}
		if c.Key != "primary" {
			if c.PartScores[2].Verdict == "wrong" {
				sawPartWrongKeepSettled = true
			}
			if c.PartScores[2].Verdict == "correct" && c.Outcome == "correct" {
				sawPartCorrect = true
			}
		}
	}
	if !sawPartWrongKeepSettled || !sawPartCorrect {
		t.Fatalf("settled parts were not preserved while varying uncertain part: %+v", cands)
	}
	prompt := DisputeQuestion(compositePrimary, ReadingOption{}, "", "各小问分别应得多少分？")
	if !strings.Contains(prompt, "(2)②") || strings.Contains(prompt, "学生最终保留的作答是") {
		t.Fatalf("unexpected composite dispute prompt: %q", prompt)
	}

	rubric3 := []RubricItem{
		{ID: "s1", Step: "建系设点", Points: 2},
		{ID: "s2", Step: "列相似比", Points: 2},
		{ID: "s3", Step: "化简求值", Points: 2},
	}
	stepPrimary := ReadingOption{
		Reading:     "DF=13",
		Outcome:     "partial",
		EarnedScore: floatPtr(4),
		StepScores: []StepScoreItem{
			{StepID: "s1", Step: "建系设点", Score: 2, MaxScore: 2},
			{StepID: "s2", Step: "列相似比", Score: 2, MaxScore: 2},
			{StepID: "s3", Step: "化简求值", Score: 0, MaxScore: 2, Note: "算式笔误"},
		},
	}
	stepCands := BuildReviewCandidates(6, stepPrimary, ReadingOption{}, ReviewEvidence{Rubric: rubric3})
	if len(stepCands) != 4 {
		t.Fatalf("expected 4 progressive rubric candidates (4, 2, 6, 0), got %d: %+v", len(stepCands), stepCands)
	}
	stepPrompt := DisputeQuestion(stepPrimary, ReadingOption{}, "", "")
	if !strings.Contains(stepPrompt, "化简求值") || strings.Contains(stepPrompt, "学生最终保留的作答是") {
		t.Fatalf("unexpected step dispute prompt: %q", stepPrompt)
	}

	// Real production case: conclusion matches reference answer (m=1, n=0), provisional 2/2,
	// but earlier closed-interval derivation step is questionable.
	dingPrimary := ReadingOption{
		Reading:     "m=1,\\quad n=0",
		Outcome:     "correct",
		EarnedScore: floatPtr(2),
		Rationale:   "结论m=1、n=0与参考答案一致，但手写推导把值域端点直接与区间端点对应，闭区间包含关系的处理请教师复核。",
		StepScores: []StepScoreItem{
			{StepID: "r-1", Step: "利用 $x\\in[n,m]$ 时一次函数的端点值及值域包含关系建立条件", Score: 1, MaxScore: 1, Note: "列出端点条件"},
			{StepID: "r-2", Step: "解得 $m=1,n=0$", Score: 1, MaxScore: 1, Note: "最终参数结论正确。"},
		},
	}
	dingCands := BuildReviewCandidates(2, dingPrimary, ReadingOption{}, ReviewEvidence{})
	if len(dingCands) != 4 {
		t.Fatalf("expected 4 candidates for conclusion-correct derivation-doubt item, got %d: %+v", len(dingCands), dingCands)
	}
	// Candidate #0: 2/2 lenient full credit; Candidate #1: 1/2 deduct step 1 (0/1) & keep step 2 conclusion (1/1)!
	if *dingCands[0].EarnedScore != 2 ||
		*dingCands[1].EarnedScore != 1 || dingCands[1].StepScores[0].Score != 0 || dingCands[1].StepScores[1].Score != 1 ||
		*dingCands[3].EarnedScore != 0 {
		t.Fatalf("unexpected step deduction priority for Ding Chenxi Q2(2): %+v", dingCands)
	}
	dingPrompt := DisputeQuestion(dingPrimary, ReadingOption{}, "", "这一步符合采分标准吗？")
	if !strings.Contains(dingPrompt, "闭区间包含关系") || strings.Contains(dingPrompt, "请教师复核") {
		t.Fatalf("expected clean domain dispute prompt without 请教师复核 tail, got %q", dingPrompt)
	}
}

// @regression HB-REG-P0-HARNESS-20261231
func TestWrittenProofChainedConclusionAgreementAndFlatRecheckParts(t *testing.T) {
	zero := 0.0
	// 1. Chained equality \frac{CE}{DG}=\frac{CD}{AD}=\frac{CD}{DP}=k matches reference "k" without false symbol mismatch
	stdRatio := &StandardItem{
		No:          "1(2)(2)",
		Kind:        "written",
		MaxScore:    0,
		StemLatex:   "设 \\dfrac{CD}{DP}=k，求 \\dfrac{CE}{DG} 的值。",
		AnswerLatex: "k",
	}
	gated := EnforceSafetyGates(GradedQuestion{
		QuestionNo:         "1(2)(2)",
		Verdict:            "correct",
		Score:              &zero,
		MaxScore:           0,
		Status:             "ok",
		StudentAnswerLatex: "\\frac{CE}{DG}=\\frac{CD}{AD}=\\frac{CD}{DP}=k",
		Comment:            "辅助线ED作得合理，等腰三角形与相似关系成立，结合上一问的全等结论可得所求比值为k。",
	}, stdRatio)
	if gated.Status != "ok" || gated.HardGateReason != "" {
		t.Fatalf("expected chained equality ending in =k to pass Gate-1 cleanly, got status=%s reason=%s", gated.Status, gated.HardGateReason)
	}

	rcRatio := &QuestionRecheck{
		Verdict:  "correct",
		Score:    &zero,
		MaxScore: 0,
		Comment:  "作答正确，CE/DG=CD/AD=CD/DP=k。",
		Evidence: ReviewEvidence{
			Reading: "连接ED。∵AB⊥CD，∴EC=ED。∴△AGD∽△CED。∴CE/DG=CD/AD=CD/DP=k。",
		},
	}
	ComparePrimaryAndBlindRecheck(primarySummary(gated), rcRatio, stdRatio)
	if !rcRatio.Agreed || rcRatio.Status != "agreed" {
		t.Fatalf("expected written proof ending in =k to agree across primary & blind recheck, got %+v", rcRatio)
	}

	// 2. Congruence proof with prose blind reading & superfluous flat part_results agrees cleanly
	stdProof := &StandardItem{
		No:          "1(2)(1)",
		Kind:        "written",
		MaxScore:    0,
		StemLatex:   "求证：\\triangle GAC\\cong\\triangle GDP",
		AnswerLatex: "$\\triangle GAC\\cong\\triangle GDP\\;(ASA)$",
	}
	rcProof, err := RecheckSingleQuestion(t.Context(), RecheckQuestionInput{
		QuestionNo:       "1(2)(1)",
		ExpectedMaxScore: 0,
		Standard:         stdProof,
		Primary: RecheckPrimarySummary{
			QuestionNo:         "1(2)(1)",
			Verdict:            "correct",
			Score:              &zero,
			MaxScore:           0,
			Status:             "ok",
			StudentAnswerLatex: "\\triangle GAC\\cong\\triangle GDP\\;(ASA)",
		},
		Ask: masteryResponse(map[string]any{
			"reading":       "弧中点推出 GA=GD；列出 ∠GAC=∠GDP、∠AGC=∠DGP，结论为 △GAC≌△GDP（ASA）。",
			"verdict":       "correct",
			"score":         0,
			"max_score":     0,
			"intentSummary": "按 ASA 证明全等",
			"issues":        []string{},
			"comment":       "证明结论正确。",
			"part_results": []map[string]any{{
				"partNo": "1(2)(1)", "verdict": "correct", "score": 0, "maxScore": 0,
				"studentAnswerLatex": "△GAC≌△GDP", "comment": "正确",
			}},
		}),
	})
	if err != nil {
		t.Fatalf("RecheckSingleQuestion flat proof: %v", err)
	}
	if len(rcProof.PartResults) != 0 || !rcProof.Agreed || rcProof.Status != "agreed" {
		t.Fatalf("expected flat subquestion part_results stripped and congruence proof agreed, got %+v", rcProof)
	}

	// 3. Mastery (maxScore == 0) disputes: full 3-tier options (correct/partial/wrong), no "初审得分 0，独立复核得分 0",
	//    no 200-char proof wall in DisputeQuestion, and flat primary immune to stray 1-part blind PartScores.
	primMastery := ReadingOption{
		Reading:     "\\triangle GAC\\sim\\triangle GDP",
		Outcome:     "partial",
		EarnedScore: &zero,
		Rationale:   "角度关系推导基本正确。末行暂辨为相似符号，还需结合AG=GD才能完成全等证明。",
	}
	blindMastery := ReadingOption{
		Reading:     "由(1)，∠1=∠2=∠3=∠ACD；∵CG平分∠ACD，∴∠4=∠5。又∵弧AG=弧GD，∴△GAC≅△GDP。",
		Outcome:     "wrong",
		EarnedScore: &zero,
		Rationale:   "关键推理把弧中点与圆周角关系混淆，证明未成立。",
		PartScores: []GradedPartResult{
			{PartNo: "1(2)(1)", Verdict: "wrong", Score: &zero, MaxScore: 0},
		},
	}
	masteryCands := BuildReviewCandidates(0, primMastery, blindMastery, ReviewEvidence{})
	if len(masteryCands) != 3 {
		t.Fatalf("expected 3 distinct mastery options (partial/wrong/correct), got %d: %+v", len(masteryCands), masteryCands)
	}
	outcomes := map[string]bool{}
	for _, c := range masteryCands {
		outcomes[c.Outcome] = true
	}
	if !outcomes["correct"] || !outcomes["partial"] || !outcomes["wrong"] {
		t.Fatalf("expected all 3 mastery verdicts covered, got %+v", masteryCands)
	}
	masteryPrompt := DisputeQuestion(primMastery, blindMastery, "", "对照原卷")
	if strings.Contains(masteryPrompt, "学生写的是") {
		t.Fatalf("long proof transcript must not dump into 学生写的是 prompt: %q", masteryPrompt)
	}

	rcDisagree := &QuestionRecheck{
		Verdict:  "wrong",
		Score:    &zero,
		MaxScore: 0,
		Comment:  "未建立完整全等条件",
		Evidence: ReviewEvidence{Reading: blindMastery.Reading},
	}
	ComparePrimaryAndBlindRecheck(RecheckPrimarySummary{
		QuestionNo: "1(2)(1)", Verdict: "partial", Score: &zero, MaxScore: 0,
		Status: "needs_review", StudentAnswerLatex: primMastery.Reading,
	}, rcDisagree, stdProof)
	for _, iss := range rcDisagree.Issues {
		if strings.Contains(iss, "初审得分 0") {
			t.Fatalf("0-point mastery disagreement must report verdicts instead of 初审得分 0: %q", iss)
		}
	}

	// Same-verdict prose twins on mastery item collapse redundant twin and still offer full 3-tier choices
	proseTwinCands := BuildReviewCandidates(0,
		ReadingOption{Reading: "\\frac{CE}{DG}=\\frac{DG}{DP}=k", Outcome: "partial", EarnedScore: &zero, Rationale: "中间相似不成立"},
		ReadingOption{Reading: "设 DP=PG=2，则 CD=2k。连 DE，DE=CE，最终 CE/DG=DG/DP=k。", Outcome: "partial", EarnedScore: &zero, Rationale: "比例替换有误"},
		ReviewEvidence{},
	)
	if len(proseTwinCands) != 3 {
		t.Fatalf("expected prose twin collapsed into 3 distinct mastery options, got %d: %+v", len(proseTwinCands), proseTwinCands)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestBlindRecheckNeverWashesGatesPrimaryReviewOrConsensus(t *testing.T) {
	// 1. Gate-1 G1-5 on teacher-verified question WITH rubric must set HardGateReason and stay needs_review on blind agreement.
	stdRubric := &StandardItem{
		No:           "22",
		Kind:         "written",
		MaxScore:     10,
		AnswerLatex:  "$x=5$",
		AnswerSource: "teacher",
		Rubric: []RubricItem{
			{ID: "r1", Step: "常规列式", Points: 4},
			{ID: "r2", Step: "求解", Points: 6},
		},
	}
	altMethod := EnforceSafetyGates(GradedQuestion{
		QuestionNo:         "22",
		Pages:              []int{1},
		Verdict:            "partial",
		Score:              floatPtr(6),
		MaxScore:           10,
		Status:             "ok",
		PrimaryStatus:      "ok",
		StudentAnswerLatex: "x=5",
		StepScores: []StepScoreItem{
			{StepID: "r1", Step: "常规列式", Score: 0, MaxScore: 4},
			{StepID: "r2", Step: "求解", Score: 6, MaxScore: 6},
		},
		Comment: "采用数形结合另解",
	}, stdRubric)
	if altMethod.Status != "needs_review" || altMethod.HardGateReason != "matched_conclusion_penalized" {
		t.Fatalf("expected Gate-1 G1-5 matched_conclusion_penalized on teacher+rubric question, got status=%s reason=%q", altMethod.Status, altMethod.HardGateReason)
	}
	rcSameDeduct := &QuestionRecheck{
		Status:     "agreed",
		Agreed:     true,
		Verdict:    "partial",
		Score:      floatPtr(6),
		MaxScore:   10,
		StepScores: altMethod.StepScores,
		Evidence:   ReviewEvidence{Reading: "x=5"},
	}
	auditG1 := RecheckAuditRecord{Status: RecheckAuditAgreed}
	applyRecheck(&altMethod, rcSameDeduct, &auditG1, stdRubric)
	if altMethod.Status != "needs_review" || auditG1.Evidence == nil || !strings.Contains(auditG1.Evidence.QuestionToTeacher, "最终结论") {
		t.Fatalf("Gate-1 G1-5 teacher+rubric row was washed to ok or lost prompt: status=%s ev=%+v", altMethod.Status, auditG1.Evidence)
	}

	// 2. Cross-window single-side needs_review merge sets cross_window_needs_review and stays needs_review.
	w1 := GradedQuestion{QuestionNo: "15", Page: 1, Pages: []int{1}, Verdict: "correct", Score: floatPtr(5), MaxScore: 5, Status: "ok", PrimaryStatus: "ok", StudentAnswerLatex: "12"}
	w2 := GradedQuestion{QuestionNo: "15", Page: 1, Pages: []int{1}, Verdict: "correct", Score: floatPtr(5), MaxScore: 5, Status: "needs_review", PrimaryStatus: "needs_review", StudentAnswerLatex: "12"}
	merged := MergeDuplicateQuestion(w1, w2)
	if merged.HardGateReason == "" || merged.PrimaryStatus != "needs_review" {
		t.Fatalf("expected non-empty HardGateReason and PrimaryStatus=needs_review on cross-window eitherRev, got %+v", merged)
	}
	rcMerged := &QuestionRecheck{Status: "agreed", Agreed: true, Verdict: "correct", Score: floatPtr(5), MaxScore: 5, Evidence: ReviewEvidence{Reading: "12"}}
	auditMerged := RecheckAuditRecord{Status: RecheckAuditAgreed}
	applyRecheck(&merged, rcMerged, &auditMerged, nil)
	if merged.Status != "needs_review" {
		t.Fatal("cross-window eitherRev merge must NOT be washed to ok")
	}

	// 3. RecheckOnly on cohort_consensus row preserves decisionSource="cohort_consensus" and status="needs_review".
	restored, err := restorePrimary(sqlcgen.QuestionResult{
		QuestionNo: "9", Page: 1, Pages: []byte(`[1]`), Verdict: "correct", Score: floatPtr(4), MaxScore: 4,
		Status: "needs_review", StudentAnswerLatex: "30°",
	})
	if err != nil {
		t.Fatal(err)
	}
	applyStoredReviewEvidence(restored, []byte(`{"primary":"30°","decisionSource":"cohort_consensus","questionToTeacher":"同班同答判分不一致","focusPartNos":["(1)"]}`))
	rcConsensus := &QuestionRecheck{Status: "agreed", Agreed: true, Verdict: "correct", Score: floatPtr(4), MaxScore: 4, Evidence: ReviewEvidence{Reading: "30°"}}
	auditConsensus := RecheckAuditRecord{Status: RecheckAuditAgreed}
	applyRecheck(restored, rcConsensus, &auditConsensus, nil)
	if restored.Status != "needs_review" || auditConsensus.Evidence == nil ||
		auditConsensus.Evidence.DecisionSource != "cohort_consensus" ||
		!strings.Contains(auditConsensus.Evidence.QuestionToTeacher, "同班同答判分不一致") {
		t.Fatalf("cohort_consensus recall washed by RecheckOnly: status=%s ev=%+v", restored.Status, auditConsensus.Evidence)
	}
}
