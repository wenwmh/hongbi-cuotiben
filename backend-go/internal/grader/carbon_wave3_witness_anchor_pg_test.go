package grader

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_MathWitnessIsolationInSolveGradeRecheck(t *testing.T) {
	validReceipt := "math-v1.aaaaaaaaaaaaaaaa." + strings.Repeat("c", 64)
	falseBool := false

	// 1. SolveBeforeGrade: Q18 scoped falsified "2" must NOT kill Q10 "2"; Q18 verified "3" must NOT wash Q24 "3";
	//    composite "(1) 见解析；(2) 5" with only value verified must STILL receive UnverifiedGeometryAnchorTag.
	tools := []agent.ToolDef{{Name: "verify_geometry_numeric"}}
	solved, _, err := SolveBeforeGrade(context.Background(), SolveBeforeGradeInput{
		Pages: []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Tools: tools,
		Ask: func(runCtx context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			sess := agent.MathWitnessSessionFromContext(runCtx)
			sess.RecordWithDetails("18",
				pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q18", CandidateExpr: "2"}}},
				&pytools.MathWitnessVerifyResponse{
					OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: false,
					Queries: []pytools.MathWitnessQueryResult{{Name: "q18", Verified: false, Counterexample: map[string]any{"t": 1}}},
				}, false, nil,
			)
			if _, verr := req.Validate(map[string]any{
				"questions": []map[string]any{
					{"no": "18", "kind": "fill", "maxScore": 3, "stemLatex": "如图圆 O 求线段长", "answerLatex": "2"},
				},
			}); verr == nil {
				t.Fatal("expected Q18 falsified candidate 2 rejected")
			}
			sess.RecordWithDetails("18",
				pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q18", CandidateExpr: "3"}}},
				&pytools.MathWitnessVerifyResponse{
					OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
					Queries:         []pytools.MathWitnessQueryResult{{Name: "q18", Verified: true}},
					MathGateReceipt: validReceipt,
				}, true, nil,
			)
			sess.RecordWithDetails("25",
				pytools.MathWitnessVerifyRequest{Queries: []pytools.MathWitnessQuery{{Name: "q25", CandidateExpr: "5"}}},
				&pytools.MathWitnessVerifyResponse{
					OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true, AllQueriesVerified: true,
					Queries:         []pytools.MathWitnessQueryResult{{Name: "q25", Verified: true}},
					MathGateReceipt: validReceipt,
				}, true, nil,
			)
			v, verr := req.Validate(map[string]any{
				"questions": []map[string]any{
					{"no": "10", "kind": "fill", "maxScore": 3, "stemLatex": "如图三角形求边长", "answerLatex": "2", "analysisLatex": "解析"},
					{"no": "18", "kind": "fill", "maxScore": 3, "stemLatex": "如图圆 O 求线段长", "answerLatex": "3", "analysisLatex": "解析"},
					{"no": "24", "kind": "fill", "maxScore": 3, "stemLatex": "如图四边形求面积", "answerLatex": "3", "analysisLatex": "解析"},
					{"no": "25", "kind": "written", "maxScore": 10, "stemLatex": "如图圆 O 求证相似并求值", "answerLatex": "(1) 见解析；(2) 5", "analysisLatex": "解析"},
				},
			})
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil || len(solved) != 4 {
		t.Fatalf("SolveBeforeGrade isolation failed: len=%d err=%v", len(solved), err)
	}
	byNo := map[string]DraftStandardQuestion{}
	for _, q := range solved {
		byNo[q.No] = q
	}
	if strings.Contains(byNo["18"].AnalysisLatex, UnverifiedGeometryAnchorTag) {
		t.Fatalf("Q18 verified by its own receipt should not be tagged unverified: %s", byNo["18"].AnalysisLatex)
	}
	if !strings.Contains(byNo["24"].AnalysisLatex, UnverifiedGeometryAnchorTag) {
		t.Fatalf("Q18 scoped receipt must NOT wash Q24: %s", byNo["24"].AnalysisLatex)
	}
	if !strings.Contains(byNo["25"].AnalysisLatex, UnverifiedGeometryAnchorTag) {
		t.Fatalf("Q25 composite proof+value without proof receipt must be tagged unverified: %s", byNo["25"].AnalysisLatex)
	}

	// 2. validateGradeRow: PartResults blocks falsified proposition (both parent and sub-part), without cross-question bleed.
	wGrade := agent.NewMathWitnessSession()
	wGrade.RecordWithDetails("23(1)",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_perp(A,B,C,D)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_perp(A,B,C,D)", Holds: false}},
		}, false, &falseBool,
	)
	rowPartBlocked := rawGradeRow{
		QuestionNo: "23", Verdict: "partial", Score: floatPtr(5), MaxScore: 10, NeedsReview: false,
		PartResults: []rawAIPartResult{
			{PartNo: "(1)", Verdict: "correct", Score: floatPtr(5), MaxScore: floatPtr(5), StudentAnswerLatex: "AB\\perp CD"},
			{PartNo: "(2)", Verdict: "wrong", Score: floatPtr(0), MaxScore: floatPtr(5), StudentAnswerLatex: "0"},
		},
	}
	if err := validateGradeRow(&rowPartBlocked, 0, nil, wGrade); err == nil {
		t.Fatal("expected validateGradeRow to block PartResults correct verdict when sub-part proposition is falsified")
	}

	// 3. validateRecheckOutput: blocks falsified proposition (scoped & unscoped) and scoped candidate.
	wRecheck := agent.NewMathWitnessSession()
	wRecheck.SetWindowQuestionCount(1)
	wRecheck.RecordWithDetails("",
		pytools.MathWitnessVerifyRequest{Propositions: []string{"check_similar_tri(A,B,C,D,E,F)"}},
		&pytools.MathWitnessVerifyResponse{
			OK: true, Landlock: "enforced_zero_fs", InvariantsPassed: true,
			Propositions: []pytools.MathWitnessPropositionResult{{Proposition: "check_similar_tri(A,B,C,D,E,F)", Holds: false}},
		}, false, &falseBool,
	)
	if _, err := validateRecheckOutput(map[string]any{
		"reading": "△ABC∽△DEF", "verdict": "correct", "score": 5, "max_score": 5,
		"issues": []string{}, "comment": "正确", "step_scores": []any{}, "part_results": []any{},
		"intentSummary": "", "questionToTeacher": "",
	}, "18", 5, nil, nil, wRecheck); err == nil {
		t.Fatal("expected validateRecheckOutput to reject verdict=correct when unscoped proposition is falsified")
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_MultiModuleSolveAnchorAndSolveBeforeGradeSwitchPG16(t *testing.T) {
	// 1. Same-window multi-module paper: Module 1 Q1-Q2 (choice) + Module 2 Q1-Q2 (fill) -> M2-1, M2-2, zero conflict!
	sameWinQs, _, err := SolveBeforeGrade(context.Background(), SolveBeforeGradeInput{
		Pages: []agent.PageImage{{Page: 1, Data: "AA==", MimeType: "image/jpeg"}},
		Ask: masteryResponse(map[string]any{
			"questions": []map[string]any{
				{"no": "1.", "kind": "choice", "maxScore": 3, "stemLatex": "模块一选择第1题：求 sin(30°)", "answerLatex": "A", "analysisLatex": "选A", "evidencePages": []int{1}},
				{"no": "2.", "kind": "choice", "maxScore": 3, "stemLatex": "模块一选择第2题：求 cos(60°)", "answerLatex": "B", "analysisLatex": "选B", "evidencePages": []int{1}},
				{"no": "1.", "kind": "fill", "maxScore": 4, "stemLatex": "模块二填空第1题：解方程 2x=16", "answerLatex": "8", "analysisLatex": "得8", "evidencePages": []int{1}},
				{"no": "2.", "kind": "fill", "maxScore": 4, "stemLatex": "模块二填空第2题：解方程 3x=15", "answerLatex": "5", "analysisLatex": "得5", "evidencePages": []int{1}},
			},
		}),
	})
	if err != nil || len(sameWinQs) != 4 {
		t.Fatalf("same-window multi-module SolveBeforeGrade: len=%d err=%v qs=%+v", len(sameWinQs), err, sameWinQs)
	}
	gotNos := map[string]DraftStandardQuestion{}
	for _, q := range sameWinQs {
		gotNos[q.No] = q
		if strings.Contains(q.AnalysisLatex, "多窗口定锚答案冲突待核") {
			t.Fatalf("multi-module question %s falsely flagged conflict: %s", q.No, q.AnalysisLatex)
		}
	}
	if gotNos["1."].AnswerLatex != "A" || gotNos["M2-1"].AnswerLatex != "8" || gotNos["M2-2"].AnswerLatex != "5" {
		t.Fatalf("unexpected multi-module disambiguation result: %+v", sameWinQs)
	}

	// 2. Multi-window (5 pages HighRes -> [1..4] and [4..5]):
	//    p4 Q3 overlaps across windows with matching stem -> merged with conflict note;
	//    p5 resets to Module 2 Q1 and Module 3 Q1 -> M2-1, M3-1 without conflict!
	winCall := 0
	multiWinQs, _, err := SolveBeforeGrade(context.Background(), SolveBeforeGradeInput{
		HighRes: true,
		Pages:   []agent.PageImage{{Page: 1}, {Page: 2}, {Page: 3}, {Page: 4}, {Page: 5}},
		Ask: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			winCall++
			var raw map[string]any
			if winCall == 1 {
				raw = map[string]any{"questions": []map[string]any{
					{"no": "1", "kind": "choice", "maxScore": 3, "stemLatex": "模块一第1题：集合交集运算", "answerLatex": "A", "evidencePages": []int{1}},
					{"no": "3", "kind": "written", "maxScore": 10, "stemLatex": "第3题：求函数 f(x)=x^2+1 的最小值", "answerLatex": "1", "evidencePages": []int{4}},
				}}
			} else {
				raw = map[string]any{"questions": []map[string]any{
					{"no": "3", "kind": "written", "maxScore": 10, "stemLatex": "第3题：求函数 f(x)=x^2+1 的最小值", "answerLatex": "2", "evidencePages": []int{4}},
					{"no": "1", "kind": "fill", "maxScore": 4, "stemLatex": "模块二第1题：求导数 e^x 在 0 处的值", "answerLatex": "1", "evidencePages": []int{5}},
					{"no": "1", "kind": "written", "maxScore": 8, "stemLatex": "模块三第1题：证明数列单调递增", "answerLatex": "见解析", "evidencePages": []int{5}},
				}}
			}
			v, verr := req.Validate(raw)
			return &agent.RunResult{Data: v}, verr
		},
	})
	if err != nil || len(multiWinQs) != 4 {
		t.Fatalf("multi-window multi-module SolveBeforeGrade: len=%d err=%v qs=%+v", len(multiWinQs), err, multiWinQs)
	}
	mwMap := map[string]DraftStandardQuestion{}
	for _, q := range multiWinQs {
		mwMap[q.No] = q
	}
	if !strings.Contains(mwMap["3"].AnalysisLatex, "多窗口定锚答案冲突待核") {
		t.Fatalf("true cross-window conflict on Q3 must be preserved: %+v", mwMap["3"])
	}
	if mwMap["1"].AnswerLatex != "A" || mwMap["M2-1"].AnswerLatex != "1" || mwMap["M3-1"].AnswerLatex != "见解析" {
		t.Fatalf("multi-window module disambiguation mismatch: %+v", multiWinQs)
	}

	// 3. PG16: ensureAutoDraftPaperTx creates independent slots for M2-1/M3-1 AND respects batch.SolveBeforeGrade!
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	ownerID := uuid.NewString()
	_, err = pg.Pool.Exec(ctx, `INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w3_draft_t','teacher','h','{}'::jsonb,$2)`, ownerID, now)
	if err != nil {
		t.Fatal(err)
	}

	tsAuto := FormatISOTime(now)
	tsEdited := FormatISOTime(now.Add(time.Minute))
	srcSub := uuid.NewString()
	autoDraft := mustMarshalNoEscape(DraftStandard{
		Status: "ready", SourceSubmissionID: &srcSub, GeneratedAt: &tsAuto, UpdatedAt: tsAuto,
		Questions: []DraftStandardQuestion{
			{No: "1.", Kind: "choice", MaxScore: 3, StemLatex: "模块一第1题", AnswerLatex: "A"},
			{No: "M2-1", Kind: "fill", MaxScore: 4, StemLatex: "模块二第1题", AnswerLatex: "8"},
			{No: "M3-1", Kind: "written", MaxScore: 8, StemLatex: "模块三第1题", AnswerLatex: "见解析"},
		},
	})
	editedDraft := mustMarshalNoEscape(DraftStandard{
		Status: "ready", SourceSubmissionID: &srcSub, GeneratedAt: &tsAuto, UpdatedAt: tsEdited,
		Questions: []DraftStandardQuestion{
			{No: "1", Kind: "fill", MaxScore: 5, StemLatex: "教师手动确认标准", AnswerLatex: "42"},
		},
	})

	bOffAuto, bOnAuto, bOffManual := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err = pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, reference_text, reference_files, instructions, solve_before_grade, draft_standard, created_at) VALUES
		($1,$4,'关闭开关旧AI草稿','','[]'::jsonb,'',false,$5,$7),
		($2,$4,'开启开关多模块草稿','','[]'::jsonb,'',true,$5,$7),
		($3,$4,'关闭开关但教师手改','','[]'::jsonb,'',false,$6,$7)`,
		bOffAuto, bOnAuto, bOffManual, ownerID, autoDraft, editedDraft, now)
	if err != nil {
		t.Fatal(err)
	}

	q := sqlcgen.New(pg.Pool)
	batchOffAuto, err := q.GetBatchByID(ctx, bOffAuto)
	if err != nil {
		t.Fatal(err)
	}
	if stds, err := loadBatchStandards(ctx, q, batchOffAuto, false); err != nil || len(stds) != 0 {
		t.Fatalf("expected 0 standards when SolveBeforeGrade=false with unedited AI draft, got len=%d err=%v", len(stds), err)
	}
	txOff, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer txOff.Rollback(ctx)
	pqOff, err := ensureAutoDraftPaperTx(ctx, sqlcgen.New(txOff), batchOffAuto, nil, []GradedQuestion{{QuestionNo: "9", MaxScore: 5}}, false, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(pqOff) != 1 || pqOff["9"].No != "9" {
		t.Fatalf("ensureAutoDraftPaperTx leaked stale AI draft slots when SolveBeforeGrade=false: %+v", pqOff)
	}
	_ = txOff.Rollback(ctx)

	batchOnAuto, err := q.GetBatchByID(ctx, bOnAuto)
	if err != nil {
		t.Fatal(err)
	}
	if stds, err := loadBatchStandards(ctx, q, batchOnAuto, false); err != nil || len(stds) != 3 {
		t.Fatalf("expected 3 multi-module standards when SolveBeforeGrade=true, got len=%d err=%v", len(stds), err)
	}
	txOn, err := pg.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer txOn.Rollback(ctx)
	pqOn, err := ensureAutoDraftPaperTx(ctx, sqlcgen.New(txOn), batchOnAuto, nil, nil, false, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(pqOn) != 3 || pqOn["1"].ID == "" || pqOn["m2-1"].ID == "" || pqOn["m3-1"].ID == "" {
		t.Fatalf("expected 3 independent draft paper slots for multi-module anchor, got %+v", pqOn)
	}
	_ = txOn.Rollback(ctx)

	batchOffManual, err := q.GetBatchByID(ctx, bOffManual)
	if err != nil {
		t.Fatal(err)
	}
	if stds, err := loadBatchStandards(ctx, q, batchOffManual, false); err != nil || len(stds) != 1 || stds[0].AnswerLatex != "42" {
		t.Fatalf("teacher-edited draft must stay active even when SolveBeforeGrade=false, got %+v err=%v", stds, err)
	}
}
