package grader

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_BinaryObjectiveAndCompositeDisputeReviewCandidates(t *testing.T) {
	// 1. Single-choice (3 pts) & boolean (2 pts): MUST NOT generate partial / 1.5-pt half cards!
	stdChoice := &StandardItem{No: "1", Kind: "choice", MaxScore: 3, AnswerLatex: "B"}
	rowChoice := GradedQuestion{QuestionNo: "1", Verdict: "wrong", Score: floatPtr(0), MaxScore: 3, Status: "needs_review", StudentAnswerLatex: "A", SelectedOption: strPtr("A")}
	evChoice := BuildPrimaryReviewEvidence(rowChoice, stdChoice)
	if evChoice == nil || !evChoice.BinaryObjective {
		t.Fatalf("expected BinaryObjective=true on single-choice evidence: %+v", evChoice)
	}
	choiceCands := BuildReviewCandidates(3,
		ReadingOption{Reading: "A", Outcome: "wrong", EarnedScore: floatPtr(0)},
		ReadingOption{},
		*evChoice,
	)
	if len(choiceCands) != 2 {
		t.Fatalf("3-pt single-choice must emit only 2 binary cards (0 and 3), got %d: %+v", len(choiceCands), choiceCands)
	}
	for _, c := range choiceCands {
		if c.Outcome == "partial" || (c.EarnedScore != nil && *c.EarnedScore > 0 && *c.EarnedScore < 3) {
			t.Fatalf("binary single-choice leaked partial/half card: %+v", c)
		}
	}

	boolCands := BuildReviewCandidates(2,
		ReadingOption{Reading: "×", Outcome: "wrong", EarnedScore: floatPtr(0)},
		ReadingOption{},
		ReviewEvidence{QuestionKind: "boolean"},
	)
	for _, c := range boolCands {
		if c.Outcome == "partial" || (c.EarnedScore != nil && *c.EarnedScore == 1) {
			t.Fatalf("boolean objective leaked partial/half card: %+v", c)
		}
	}

	// Multi-choice ("A,C") MUST still allow partial-credit cards even when student chose single letter "A".
	stdMulti := &StandardItem{No: "2", Kind: "choice", MaxScore: 4, AnswerLatex: "A,C"}
	evMulti := BuildPrimaryReviewEvidence(GradedQuestion{QuestionNo: "2", Verdict: "wrong", Score: floatPtr(0), MaxScore: 4, SelectedOption: strPtr("A")}, stdMulti)
	if evMulti != nil && evMulti.BinaryObjective {
		t.Fatalf("multi-choice A,C must NOT be marked BinaryObjective: %+v", evMulti)
	}
	multiCands := BuildReviewCandidates(4, ReadingOption{Reading: "A", Outcome: "wrong", EarnedScore: floatPtr(0)}, ReadingOption{}, ReviewEvidence{QuestionKind: "choice"})
	hasHalf := false
	for _, c := range multiCands {
		if c.Outcome == "partial" {
			hasHalf = true
		}
	}
	if !hasHalf {
		t.Fatalf("multi-choice should keep partial option: %+v", multiCands)
	}

	// 2. Composite question dispute where blind gives full marks (6/6) on part (2) while primary gave 2/6:
	//    Part (1) is settled (4/4 on both); Part (2) MUST be in uncertainIdx (NEVER locked at 6/6 or wiping Part (1))!
	eComp := ReviewEvidence{
		Parts: []StandardPartItem{
			{ID: "p1", PartNo: "(1)", MaxScore: 4},
			{ID: "p2", PartNo: "(2)", MaxScore: 6},
		},
	}
	primComp := ReadingOption{
		Reading: "(1) ok; (2) partial", Outcome: "partial", EarnedScore: floatPtr(6),
		PartScores: []GradedPartResult{
			{PartID: "p1", PartNo: "(1)", Verdict: "correct", Score: floatPtr(4), MaxScore: 4},
			{PartID: "p2", PartNo: "(2)", Verdict: "partial", Score: floatPtr(2), MaxScore: 6},
		},
	}
	blindComp := ReadingOption{
		Reading: "(1) ok; (2) full", Outcome: "correct", EarnedScore: floatPtr(10),
		PartScores: []GradedPartResult{
			{PartID: "p1", PartNo: "(1)", Verdict: "correct", Score: floatPtr(4), MaxScore: 4},
			{PartID: "p2", PartNo: "(2)", Verdict: "correct", Score: floatPtr(6), MaxScore: 6},
		},
	}
	compCands := BuildReviewCandidates(10, primComp, blindComp, eComp)
	if len(compCands) != 4 {
		t.Fatalf("expected 4 targeted composite candidates (6, 10, 7, 4), got %d: %+v", len(compCands), compCands)
	}
	var sawPart2Zero, sawPart2Half bool
	for _, c := range compCands {
		if len(c.PartScores) != 2 || c.PartScores[0].Score == nil || !SameScore(*c.PartScores[0].Score, 4) {
			t.Fatalf("settled part (1)=4/4 was wiped out in candidate %+v", c)
		}
		if c.PartScores[1].Score != nil && SameScore(*c.PartScores[1].Score, 0) {
			sawPart2Zero = true
		}
		if c.PartScores[1].Score != nil && SameScore(*c.PartScores[1].Score, 3) {
			sawPart2Half = true
		}
	}
	if !sawPart2Zero || !sawPart2Half {
		t.Fatalf("disputed part (2) was locked instead of targeted: %+v", compCands)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_TeacherSearchUnverifiedAIAndStudentPromptIsolationPG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	box, err := crypto.NewSecretBox(strings.Repeat("b", 64))
	if err != nil {
		t.Fatal(err)
	}

	teacherID, studentID := uuid.NewString(), uuid.NewString()
	provID, clsID, paperID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	qCandID, qOtherID, qVerID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	piCandID, piReboundID, piVerID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	mDirectID, mReboundID, mVerID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	bStuID, subStuID, qrStuID, mStuID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()

	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, stmt)
		}
	}
	encKey, _ := box.Seal("sk-test-t", provID)
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES
		($1,'w3_t_iso','teacher','h',$3::jsonb,$4), ($2,'w3_s_iso','student','h','{}'::jsonb,$4)`,
		teacherID, studentID, `{"helperProviderId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at)
		VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-iso',$3,false,'off',$4)`,
		provID, teacherID, encKey, now)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'隔离班','778899',$3)`, clsID, teacherID, now)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,$4)`, uuid.NewString(), clsID, studentID, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'隔离测试卷','math','[]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`, paperID, teacherID, now)

	unverParts := `[{"id":"p1","partNo":"(1)","stemLatex":"小问1","maxScore":5,"answerLatex":"2","analysisLatex":"UNVERIFIED_PART_ANAL_SECRET"}]`
	verParts := `[{"id":"p2","partNo":"(1)","stemLatex":"小问1","maxScore":5,"answerLatex":"3","analysisLatex":"VERIFIED_PART_ANAL_OK"}]`
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, created_at, updated_at) VALUES
		($1,$4,'candidate','math','written',10,'未审校AI题干',$5,'2','UNVERIFIED_TOP_ANAL_SECRET','ai_generated',$7,$7),
		($2,$4,'verified','math','written',10,'换绑后的其他题','[]'::jsonb,'9','OTHER_ANAL','official',$7,$7),
		($3,$4,'verified','math','written',10,'已审校正式题干',$6,'3','VERIFIED_TOP_ANAL_OK','official',$7,$7)`,
		qCandID, qOtherID, qVerID, teacherID, unverParts, verParts, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		($1,$4,$5,$7,0,'1',10,$8,$8),
		($2,$4,$6,$7,1,'2',10,$8,$8),
		($3,$4,$9,$7,2,'3',10,$8,$8)`,
		piCandID, piReboundID, piVerID, paperID, qCandID, qOtherID, teacherID, now, qVerID)

	mustExec(`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at) VALUES
		($1,$4,$5,$8,'未审直连','未审校AI题干','错','STALE_MISTAKE_UNVER_SECRET',$10,$10),
		($2,$4,$6,$8,'未审换绑','旧题干','错','STALE_REBOUND_UNVER_SECRET',$10,$10),
		($3,$4,$7,$9,'正式已审','已审校正式题干','错','VERIFIED_TOP_ANAL_OK',$10,$10)`,
		mDirectID, mReboundID, mVerID, teacherID, piCandID, piReboundID, piVerID, qCandID, qVerID, now)

	tBridge := &wave3RecordingBridge{actor: Actor{ID: teacherID, Role: "teacher"}}
	svcT, err := NewService(ServiceDeps{Pool: pg.Pool, Box: box, Bridge: tBridge, NowFunc: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	var dbRows []mistakeDBRow
	for _, mid := range []string{mDirectID, mReboundID, mVerID} {
		r, gerr := svcT.q.GetMistakeByID(ctx, mid)
		if gerr != nil {
			t.Fatal(gerr)
		}
		dbRows = append(dbRows, rowFromGetMistake(r))
	}
	views, err := svcT.attachTeacherSources(ctx, dbRows, nil)
	if err != nil || len(views) != 3 {
		t.Fatalf("attachTeacherSources: len=%d err=%v", len(views), err)
	}
	for _, idx := range []int{0, 1} {
		if views[idx].AnalysisLatex != "" {
			t.Fatalf("teacher view[%d] leaked unverified top-level AnalysisLatex: %q", idx, views[idx].AnalysisLatex)
		}
		if strings.Contains(string(views[idx].Parts), "UNVERIFIED_PART_ANAL_SECRET") {
			t.Fatalf("teacher view[%d] leaked unverified part analysisLatex: %s", idx, string(views[idx].Parts))
		}
	}
	if views[2].AnalysisLatex != "VERIFIED_TOP_ANAL_OK" || !strings.Contains(string(views[2].Parts), "VERIFIED_PART_ANAL_OK") {
		t.Fatalf("verified question view was unexpectedly stripped: %+v", views[2])
	}

	// Student correction check when showAnswers=true AND unverifiedAI=true: stale m.AnalysisLatex MUST NOT enter Prompt!
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, reference_text, reference_files, instructions, created_at)
		VALUES ($1,$2,'未审公开批',$3,$4,true,true,'','[]'::jsonb,'',$5)`, bStuID, teacherID, clsID, paperID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,$3,'学生','[]'::jsonb,1,'done',$4,$4)`, subStuID, bStuID, studentID, now)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at)
		VALUES ($1,$2,$3,$4,0,'1',1,'[1]'::jsonb,'wrong',0,10,'ok','错',$5)`, qrStuID, subStuID, piCandID, qCandID, now)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, created_at, updated_at)
		VALUES ($1,$2,$3,$4,$5,'学生未审题','未审校AI题干','错','STALE_UNVERIFIED_PROMPT_SECRET',$6,$6)`,
		mStuID, studentID, qrStuID, piCandID, qCandID, now)

	var capturedPrompt string
	sBridge := &wave3RecordingBridge{actor: Actor{ID: studentID, Role: "student"}}
	svcS, err := NewService(ServiceDeps{
		Pool: pg.Pool, Box: box, Bridge: sBridge, NowFunc: func() time.Time { return now },
		AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			capturedPrompt = req.SystemPrompt
			return &agent.RunResult{
				Data: correctionCheckModelOut{Verdict: "partial", Summary: "继续检查", MissingPoints: []string{}, SuggestMastered: false},
				Meta: agent.AIMeta{CallID: uuid.NewString(), Model: req.Config.Model, InputTokens: 20, OutputTokens: 10},
			}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"answer": "重新推导"})
	req := httptest.NewRequest("POST", "/api/student/mistakes/"+mStuID+"/corrections/check", bytes.NewReader(body))
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("id", mStuID)
	req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	rec := httptest.NewRecorder()
	if err := svcS.handleStudentCorrectionCheck(rec, req); err != nil {
		t.Fatalf("handleStudentCorrectionCheck: %v", err)
	}
	if strings.Contains(capturedPrompt, "STALE_UNVERIFIED_PROMPT_SECRET") || strings.Contains(capturedPrompt, "UNVERIFIED_TOP_ANAL_SECRET") {
		t.Fatalf("unverified AI analysis leaked into student correction-check prompt: %s", capturedPrompt)
	}
}
