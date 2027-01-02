package grader

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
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
func TestRationalRootCanonicalizationAndMultiRootMatching(t *testing.T) {
	if got := CanonConsensusKey(`x = \frac{1 \pm 2}{2}`); got != "-1/2|or|3/2" {
		t.Fatalf("expected -1/2|or|3/2, got %q", got)
	}
	if got := CanonConsensusKey(`x = \frac{-1 \pm 3}{2}`); got != "-2|or|1" {
		t.Fatalf("expected -2|or|1, got %q", got)
	}
	if got := CanonConsensusKey(`x = \frac{1 \pm 0}{2}`); got != "1/2" {
		t.Fatalf("expected 1/2, got %q", got)
	}

	equalCases := [][2]string{
		{`x = \frac{1 \pm 2}{2}`, `x_1 = \frac{3}{2}, x_2 = -\frac{1}{2}`},
		{`x = \frac{1 \pm 2}{2}`, `x_1 = 1.5, x_2 = -0.5`},
		{`x = \frac{1 \pm 2}{2}`, `x_1 = \frac{6}{4}, x_2 = -\frac{2}{4}`},
		{`x = \frac{-1 \pm 2}{2}`, `x_1 = 0.5, x_2 = -1.5`},
		{`x = \frac{1 \pm 2}{-2}`, `x_1 = -1.5, x_2 = 0.5`},
		{`x = \frac{1 \pm (-2)}{2}`, `x_1 = -0.5, x_2 = 1.5`},
		{`x_1 = \frac{3}{2}, x_2 = -\frac{1}{2}`, `x_1 = 1.5 \text{ 或 } x_2 = -0.5`},
		{`x = \frac{1 \pm \sqrt{5}}{2}`, `x_1 = \frac{1+\sqrt{5}}{2}, x_2 = \frac{1-\sqrt{5}}{2}`},
	}
	for _, tc := range equalCases {
		if !CanonValueEqual(tc[0], tc[1]) || !CanonValueEqual(tc[1], tc[0]) {
			t.Errorf("expected CanonValueEqual(%q, %q) == true (keys %q vs %q)", tc[0], tc[1], CanonConsensusKey(tc[0]), CanonConsensusKey(tc[1]))
		}
	}

	nonEqualCases := [][2]string{
		{`x = 1.5`, `x = \frac{1 \pm 2}{2}`},
		{`x_1 = 1.5, x_2 = 1.5`, `x = \frac{1 \pm 2}{2}`},
		{`x_1 = 1.5, x_2 = 0.5`, `x = \frac{1 \pm 2}{2}`},
	}
	for _, tc := range nonEqualCases {
		if CanonValueEqual(tc[0], tc[1]) {
			t.Errorf("expected CanonValueEqual(%q, %q) == false", tc[0], tc[1])
		}
	}
	// Divide-by-zero input must stay unsimplified without panicking.
	if got := formatCanonicalNumberIfSimple("(1+2)/0"); got != "(1+2)/0" {
		t.Fatalf("expected (1+2)/0 untouched, got %q", got)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestAntiOracleClassificationAndSingleCharLeakGuard(t *testing.T) {
	if !isAntiOracleStudentMistake(StudentMistakeView{}, "boolean", nil, false) {
		t.Fatal("boolean kind must be anti-oracle masked")
	}
	for _, ans := range []string{"对", "错", "√", "×", "true", "false", "T", "F"} {
		if !isAntiOracleStudentMistake(StudentMistakeView{}, "written", []string{ans}, false) {
			t.Errorf("boolean answer %q must be anti-oracle masked", ans)
		}
	}
	for _, ans := range []string{"2", "-3/2", `\frac{1+\sqrt{5}}{2}`} {
		if !isAntiOracleStudentMistake(StudentMistakeView{}, "fill", []string{ans}, false) {
			t.Errorf("short fill answer %q must be anti-oracle masked", ans)
		}
	}
	if !isAntiOracleStudentMistake(StudentMistakeView{}, "fill", nil, false) {
		t.Fatal("fill without rubric and empty secrets must fail-closed anti-oracle masked")
	}
	if isAntiOracleStudentMistake(StudentMistakeView{}, "fill", []string{"2"}, true) {
		t.Fatal("fill with explicit multi-step rubric should not be masked as single-value objective")
	}
	if isAntiOracleStudentMistake(StudentMistakeView{}, "written", []string{"证明：∵ AB=CD ∴ 全等"}, false) {
		t.Fatal("written proof must not be masked as single-value objective")
	}
	if !isAntiOracleStudentMistake(StudentMistakeView{}, "written", []string{"2"}, false) {
		t.Fatal("written problem without rubric and short single numeric answer must trigger anti-oracle masking")
	}
	if isAntiOracleStudentMistake(StudentMistakeView{}, "written", []string{"2"}, true) {
		t.Fatal("written problem with explicit rubric should not trigger single-value objective masking")
	}
	if isAntiOracleStudentMistake(StudentMistakeView{Parts: json.RawMessage(`[{"partNo":"(1)"},{"partNo":"(2)"}]`)}, "written", []string{"2"}, false) {
		t.Fatal("composite multi-part written problem should not trigger single-value objective masking")
	}

	leakCases := []struct {
		text   string
		secret string
	}{
		{"代入可得结果为 2", "2"},
		{"代入可得结果为 $2$。", "2"},
		{"答案是 0", "0"},
		{"计算等于 1，请再检查", "1"},
		{"系数为 k", "k"},
		{"化简后 x = 2", "2"},
		{"解得 2", "2"},
		{"代入计算得到 2。", "2"},
		{"该命题答案为 对", "对"},
		{"结果是 ×", "×"},
	}
	for _, tc := range leakCases {
		if !leaksStudentHiddenAnswer(tc.text, []string{tc.secret}) {
			t.Errorf("expected leak detected for text=%q secret=%q", tc.text, tc.secret)
		}
	}

	safeCases := []struct {
		text   string
		secret string
	}{
		{"第 2 步计算有误", "2"},
		{"需要讨论 2 个根", "2"},
		{"可以分为 2 种情况", "2"},
		{"总共是 2 步", "2"},
		{"得到 2 个不同的解", "2"},
		{"结果为 20", "2"},
		{"结果为 2.5", "2"},
		{"结果为 2/3", "2"},
		{"结果为 2x", "2"},
		{"系数为 k1", "k"},
		{"这里把 k 移到等式左边", "k"},
		{"结果为 -2", "2"},
		{"这里分为 2 项展开", "2"},
	}
	for _, tc := range safeCases {
		if leaksStudentHiddenAnswer(tc.text, []string{tc.secret}) {
			t.Errorf("unexpected false-positive leak for text=%q secret=%q", tc.text, tc.secret)
		}
	}
}

type wave3RecordingBridge struct {
	actor             Actor
	auxOwners         []string
	auxCallIDs        []string
	handlesBudget     bool
	studentAuxRecords []struct {
		studentID      string
		billingOwnerID string
		callID         string
	}
}

func (b *wave3RecordingBridge) RequireTeacher(*http.Request) (Actor, error) { return b.actor, nil }
func (b *wave3RecordingBridge) RequireStudent(*http.Request) (Actor, error) { return b.actor, nil }
func (b *wave3RecordingBridge) TakeAILimit(string) error                    { return nil }
func (b *wave3RecordingBridge) TakeUploadLimit(string) error                { return nil }
func (b *wave3RecordingBridge) HandlesStudentAIBudget() bool                { return b.handlesBudget }
func (b *wave3RecordingBridge) RecordAuxUsage(ownerID string, meta agent.AIMeta) {
	b.auxOwners = append(b.auxOwners, ownerID)
	b.auxCallIDs = append(b.auxCallIDs, meta.CallID)
}

type wave3StudentAuxBridge struct {
	*wave3RecordingBridge
}

func (b *wave3StudentAuxBridge) RecordStudentAuxUsage(studentID, billingOwnerID string, meta agent.AIMeta) {
	b.studentAuxRecords = append(b.studentAuxRecords, struct {
		studentID      string
		billingOwnerID string
		callID         string
	}{studentID: studentID, billingOwnerID: billingOwnerID, callID: meta.CallID})
}
func (b *wave3RecordingBridge) DecodeStrictJSON(_ http.ResponseWriter, r *http.Request, _ int64, dst any) error {
	return json.NewDecoder(r.Body).Decode(dst)
}
func (b *wave3RecordingBridge) DecodeOptionalStrictJSON(_ http.ResponseWriter, r *http.Request, _ int64, dst any) error {
	return json.NewDecoder(r.Body).Decode(dst)
}
func (b *wave3RecordingBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) { _ = fn(w, r) }
}
func (b *wave3RecordingBridge) WriteJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestStudentPrivateProviderBillingAndAntiOracleCheckPG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	box, err := crypto.NewSecretBox(strings.Repeat("a", 64))
	if err != nil {
		t.Fatal(err)
	}

	adminID, teacherID, studentID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	clsID, paperID, qBoolID, qFillID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	piBoolID, piFillID := uuid.NewString(), uuid.NewString()
	batchID, asgnID, subID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	qrBoolID, qrFillID, mBoolID, mFillID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	privProvID, sharedProvID := uuid.NewString(), uuid.NewString()

	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, stmt)
		}
	}
	privEnc, _ := box.Seal("sk-teacher-private", privProvID)
	sharedEnc, _ := box.Seal("sk-admin-shared", sharedProvID)

	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w3_admin','admin','h','{}'::jsonb,$2), ($3,'w3_teacher','teacher','h',$4::jsonb,$2), ($5,'w3_student','student','h','{}'::jsonb,$2)`,
		adminID, now, teacherID, `{"helperProviderId":"`+privProvID+`"}`, studentID)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES
		($1,$2,'教师私有','openai-completions','https://example.invalid/v1','teacher-priv-model',$3,false,'off',$4),
		($5,$6,'全局共享','openai-completions','https://example.invalid/v1','admin-shared-model',$7,true,'off',$4)`,
		privProvID, teacherID, privEnc, now, sharedProvID, adminID, sharedEnc)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'高三1班','200001',$3)`, clsID, teacherID, now)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,$4)`, uuid.NewString(), clsID, studentID, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'防套题卷','math','[]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`, paperID, teacherID, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, created_at, updated_at) VALUES
		($1,$2,'verified','math','boolean',2,'判断：$\sqrt{4}=2$','[]'::jsonb,'对','算术平方根非负',$3,$3),
		($4,$2,'verified','math','fill',3,'填空：$x+1=3$ 则 $x=$____','[]'::jsonb,'2','移项得 2',$3,$3)`,
		qBoolID, teacherID, now, qFillID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		($1,$2,$3,$4,0,'1',2,$5,$5),
		($6,$2,$7,$4,1,'2',3,$5,$5)`,
		piBoolID, paperID, qBoolID, teacherID, now, piFillID, qFillID)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, reference_text, reference_files, instructions, published, show_answers, created_at)
		VALUES ($1,$2,'隐藏答案测试',$3,$4,'','[]'::jsonb,'',true,false,$5)`, batchID, teacherID, clsID, paperID, now)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, description, status, created_at, updated_at)
		VALUES ($1,$2,$3,$4,'作业','','open',$5,$5)`, asgnID, teacherID, clsID, batchID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ($1,$2,$3,'stu','[]'::jsonb,1,'done',$4,$4)`, subID, batchID, studentID, now)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, submitted_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned',$5,$5)`, uuid.NewString(), asgnID, studentID, subID, now)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at) VALUES
		($1,$2,$3,$4,0,'1',1,'[1]'::jsonb,'wrong',0,2,'ok','错','',$5),
		($6,$2,$7,$8,1,'2',1,'[1]'::jsonb,'wrong',0,3,'ok','5','',$5)`,
		qrBoolID, subID, piBoolID, qBoolID, now, qrFillID, piFillID, qFillID)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, student_wrong_latex, analysis_latex, normalized_text, created_at, updated_at) VALUES
		($1,$2,$3,$4,$5,'判断错题','判断：$\sqrt{4}=2$','错','SECRET',$6,$7,$7),
		($8,$2,$9,$10,$11,'填空错题','填空：$x+1=3$','5','SECRET',$12,$7,$7)`,
		mBoolID, studentID, qrBoolID, piBoolID, qBoolID, "判断", now,
		mFillID, qrFillID, piFillID, qFillID, "填空")

	bridge := &wave3RecordingBridge{actor: Actor{ID: studentID, Role: "student"}}
	var nextSummary string
	svc, err := NewService(ServiceDeps{
		Pool: pg.Pool, Box: box, Bridge: bridge,
		NowFunc: func() time.Time { return now },
		AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			out := correctionCheckModelOut{Verdict: "correct", Summary: nextSummary, MissingPoints: []string{}, SuggestMastered: true}
			return &agent.RunResult{
				Data: out,
				Meta: agent.AIMeta{CallID: uuid.NewString(), Model: req.Config.Model, InputTokens: 120, OutputTokens: 30, CostUsd: 0.01},
			}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	callCheck := func(mistakeID, answer, summary string) correctionCheckResp {
		t.Helper()
		nextSummary = summary
		body, _ := json.Marshal(map[string]any{"answer": answer, "note": "重新推导并核对定义域"})
		req := httptest.NewRequest("POST", "/api/student/mistakes/"+mistakeID+"/corrections/check", bytes.NewReader(body))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("id", mistakeID)
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		rec := httptest.NewRecorder()
		if err := svc.handleStudentCorrectionCheck(rec, req); err != nil {
			t.Fatalf("handleStudentCorrectionCheck(%s): %v", mistakeID, err)
		}
		if rec.Code != 200 {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var out correctionCheckResp
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode resp: %v", err)
		}
		return out
	}

	// 1. Boolean mistake: verdict=correct MUST be masked in BOTH review and mistake.corrections, billed to teacherID!
	boolResp := callCheck(mBoolID, "对", "思路清晰")
	if boolResp.Review.Verdict != "partial" || boolResp.Review.SuggestMastered || boolResp.Review.AntiOracle {
		t.Fatalf("boolean anti-oracle mask failed: %+v", boolResp.Review)
	}
	boolViewJSON, _ := json.Marshal(boolResp.Mistake)
	if strings.Contains(string(boolViewJSON), `"verdict":"correct"`) || strings.Contains(string(boolViewJSON), `"antiOracle"`) {
		t.Fatalf("boolean POST mistake payload leaked verdict=correct or internal antiOracle flag: %s", string(boolViewJSON))
	}

	// 2. Short fill mistake: verdict=correct masked AND single-char leak in summary scrubbed!
	fillResp := callCheck(mFillID, "2", "代入可得结果为 2")
	if fillResp.Review.Verdict != "partial" || fillResp.Review.SuggestMastered || fillResp.Review.AntiOracle {
		t.Fatalf("short fill anti-oracle mask failed: %+v", fillResp.Review)
	}
	if strings.Contains(fillResp.Review.Summary, "结果为 2") {
		t.Fatalf("single-char hidden answer leaked in summary: %q", fillResp.Review.Summary)
	}
	fillViewJSON, _ := json.Marshal(fillResp.Mistake)
	if strings.Contains(string(fillViewJSON), `"verdict":"correct"`) || strings.Contains(string(fillViewJSON), `"antiOracle"`) {
		t.Fatalf("fill POST mistake payload leaked verdict=correct or internal antiOracle flag: %s", string(fillViewJSON))
	}

	// 2b. Verify persisted JSONB in DB carries antiOracle:true and keeps masking even if question mutates to written!
	var persistedBoolCorrs []byte
	if err := pg.Pool.QueryRow(ctx, `SELECT corrections FROM mistakes WHERE id = $1`, mBoolID).Scan(&persistedBoolCorrs); err != nil {
		t.Fatal(err)
	}
	parsedCorrs := parseCorrectionsJSON(persistedBoolCorrs)
	if len(parsedCorrs) != 1 || parsedCorrs[0].AIReview == nil || !parsedCorrs[0].AIReview.AntiOracle {
		t.Fatalf("expected persisted corrections JSONB to record antiOracle=true, got %s", string(persistedBoolCorrs))
	}
	mustExec(`UPDATE questions SET kind = 'written', answer_latex = '证明：略' WHERE id = $1`, qBoolID)
	mBoolRow, err := svc.readStudentMistake(ctx, studentID, mBoolID)
	if err != nil {
		t.Fatal(err)
	}
	reEnriched, err := svc.enrichStudentMistakes(ctx, studentID, []mistakeDBRow{mBoolRow}, nil)
	if err != nil || len(reEnriched) != 1 || len(reEnriched[0].Corrections) != 1 || reEnriched[0].Corrections[0].AIReview == nil {
		t.Fatalf("reEnriched failed: %+v err=%v", reEnriched, err)
	}
	if reEnriched[0].Corrections[0].AIReview.Verdict != "partial" || reEnriched[0].Corrections[0].AIReview.AntiOracle {
		t.Fatalf("persisted antiOracle flag failed to deterministically mask mutated question: %+v", reEnriched[0].Corrections[0].AIReview)
	}

	// 3. Verify billing attribution: teacherID in aux bridge & ai_usage_events, studentID in ai_usage_quotas!
	if len(bridge.auxOwners) != 2 || bridge.auxOwners[0] != teacherID || bridge.auxOwners[1] != teacherID {
		t.Fatalf("expected bridge.RecordAuxUsage billed to teacher %s, got %+v", teacherID, bridge.auxOwners)
	}
	var teacherEvents, studentEvents int
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id = $1`, teacherID).Scan(&teacherEvents)
	_ = pg.Pool.QueryRow(ctx, `SELECT count(*) FROM ai_usage_events WHERE owner_id = $1`, studentID).Scan(&studentEvents)
	if teacherEvents != 2 || studentEvents != 0 {
		t.Fatalf("expected 2 usage events on teacher and 0 on student, got teacher=%d student=%d", teacherEvents, studentEvents)
	}
	var stuReqs, teacherReqs int
	_ = pg.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(request_count),0) FROM ai_usage_quotas WHERE scope_key = $1`, "user:"+studentID).Scan(&stuReqs)
	_ = pg.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(request_count),0) FROM ai_usage_quotas WHERE scope_key = $1`, "user:"+teacherID).Scan(&teacherReqs)
	if stuReqs != 2 || teacherReqs != 0 {
		t.Fatalf("expected quota charged to user:%s (2), got stu=%d teacher=%d", studentID, stuReqs, teacherReqs)
	}

	// 4. Shared provider configured in teacher prefs MUST bill studentID, NOT teacherID.
	mustExec(`UPDATE users SET prefs = $1::jsonb WHERE id = $2`, `{"helperProviderId":"`+sharedProvID+`"}`, teacherID)
	cfgShared, billingOwner, err := svc.resolveStudentModelConfigWithBilling(ctx, studentID, nil)
	if err != nil || cfgShared == nil || cfgShared.Model != "admin-shared-model" || billingOwner != studentID {
		t.Fatalf("shared provider must return billingOwner=studentID (%s), got cfg=%+v owner=%q err=%v", studentID, cfgShared, billingOwner, err)
	}

	// 5. Dual-branch production m3aBridge assertions (HandlesStudentAIBudget() == true):
	//    5a) Bridge implementing studentAuxBillingBridge receives exact (studentID, teacherID, meta) and skips redundant DB writes.
	prodBase := &wave3RecordingBridge{actor: Actor{ID: studentID, Role: "student"}, handlesBudget: true}
	prodBridge := &wave3StudentAuxBridge{wave3RecordingBridge: prodBase}
	svcProd, err := NewService(ServiceDeps{Pool: pg.Pool, Box: box, Bridge: prodBridge, NowFunc: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	var tokensBefore int64
	_ = pg.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(total_tokens),0) FROM ai_usage_quotas WHERE scope_key = $1`, "user:"+studentID).Scan(&tokensBefore)
	svcProd.recordStudentAIUsageWithBilling(studentID, teacherID, agent.AIMeta{CallID: "prod-bridge-1", Model: "m", InputTokens: 500, OutputTokens: 100, CostUsd: 0.05})
	if len(prodBase.studentAuxRecords) != 1 || prodBase.studentAuxRecords[0].studentID != studentID || prodBase.studentAuxRecords[0].billingOwnerID != teacherID || len(prodBase.auxOwners) != 0 {
		t.Fatalf("studentAuxBillingBridge mismatch: records=%+v auxOwners=%+v", prodBase.studentAuxRecords, prodBase.auxOwners)
	}
	var tokensAfterProd int64
	_ = pg.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(total_tokens),0) FROM ai_usage_quotas WHERE scope_key = $1`, "user:"+studentID).Scan(&tokensAfterProd)
	if tokensAfterProd != tokensBefore {
		t.Fatalf("studentAuxBillingBridge with HandlesStudentAIBudget=true must not double-write ai_usage_quotas: before=%d after=%d", tokensBefore, tokensAfterProd)
	}

	//    5b) Legacy budget-aware bridge WITHOUT studentAuxBillingBridge MUST fallback-deduct user:<studentID> & global:student when billingOwnerID != studentID!
	legacyAware := &wave3RecordingBridge{actor: Actor{ID: studentID, Role: "student"}, handlesBudget: true}
	svcLegacyAware, err := NewService(ServiceDeps{Pool: pg.Pool, Box: box, Bridge: legacyAware, NowFunc: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	var globalBefore int64
	_ = pg.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(total_tokens),0) FROM ai_usage_quotas WHERE scope_key = 'global:student'`).Scan(&globalBefore)
	svcLegacyAware.recordStudentAIUsageWithBilling(studentID, teacherID, agent.AIMeta{CallID: "legacy-aware-1", Model: "m", InputTokens: 400, OutputTokens: 50, CostUsd: 0.04})
	if len(legacyAware.auxOwners) != 1 || legacyAware.auxOwners[0] != teacherID {
		t.Fatalf("legacy aware bridge must still call RecordAuxUsage(teacherID): %+v", legacyAware.auxOwners)
	}
	var stuAfterFallback, globalAfterFallback int64
	_ = pg.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(total_tokens),0) FROM ai_usage_quotas WHERE scope_key = $1`, "user:"+studentID).Scan(&stuAfterFallback)
	_ = pg.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(total_tokens),0) FROM ai_usage_quotas WHERE scope_key = 'global:student'`).Scan(&globalAfterFallback)
	if stuAfterFallback != tokensBefore+450 || globalAfterFallback != globalBefore+450 {
		t.Fatalf("fallback student quota deduction missed! stu=%d (want %d) global=%d (want %d)", stuAfterFallback, tokensBefore+450, globalAfterFallback, globalBefore+450)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestStudentBillingPendingRegistryCleanupAndMatching(t *testing.T) {
	now := time.Now().UTC()
	svc := &Service{nowFn: func() time.Time { return now }}
	stuID := "stu-billing-unit"
	teacherA := "teacher-a"
	teacherB := "teacher-b"

	// Canceled context removes its pending entry automatically without leaking into subsequent calls.
	cancelCtx, cancel := context.WithCancel(context.Background())
	recordStudentBillingEntry(cancelCtx, svc, stuID, "shared-m", teacherA)
	cancel()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		studentBillingMu.Lock()
		n := len(studentBillingPending[studentBillingKey{svc: svc, studentID: stuID}])
		studentBillingMu.Unlock()
		if n == 0 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got := takeStudentBillingOwner(svc, stuID, "shared-m"); got != stuID {
		t.Fatalf("canceled billing entry leaked owner %q, want %q", got, stuID)
	}

	// Model-matched FIFO consumption distinguishes concurrent requests with different models.
	recordStudentBillingEntry(context.Background(), svc, stuID, "model-a", teacherA)
	recordStudentBillingEntry(context.Background(), svc, stuID, "model-b", teacherB)
	if got := takeStudentBillingOwner(svc, stuID, "model-b"); got != teacherB {
		t.Fatalf("expected teacherB for model-b, got %q", got)
	}
	if got := takeStudentBillingOwner(svc, stuID, "model-a-snapshot"); got != teacherA {
		t.Fatalf("expected fallback teacherA for model-a-snapshot, got %q", got)
	}
	if got := takeStudentBillingOwner(svc, stuID, "model-a"); got != stuID {
		t.Fatalf("expected default studentID after queue drained, got %q", got)
	}
}
