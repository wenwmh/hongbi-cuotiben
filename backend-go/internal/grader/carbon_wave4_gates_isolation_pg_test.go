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
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_FormalConflictGate1AndWarningSuppressionPG16(t *testing.T) {
	// 1. buildActiveStandards Gate-1 flags on formal papers (top-level & parts conflict, unverified AI planar geometry, official with sandbox tag).
	pqs := []sqlcgen.ListPaperQuestionsByPaperIDRow{
		{
			ID: "pi-1", No: "1", Kind: "written", MaxScore: 5, StemLatex: "解方程 $2x=6$",
			AnswerLatex: "3", AnalysisLatex: "多窗口同级别(official)答案冲突待核：保留「3」", AnswerSource: "official",
			Rubric: []byte("[]"), Parts: []byte("[]"),
		},
		{
			ID: "pi-2", No: "2", Kind: "written", MaxScore: 10, StemLatex: "解答题",
			AnswerLatex: "", AnalysisLatex: "顶层干净", AnswerSource: "teacher", Rubric: []byte("[]"),
			Parts: []byte(`[{"id":"p1","partNo":"(1)","stemLatex":"求值","maxScore":5,"answerLatex":"2","analysisLatex":"[答案冲突待核]"}]`),
		},
		{
			ID: "pi-3", No: "3", Kind: "written", MaxScore: 8, StemLatex: "如图，在\\triangle ABC中求边长",
			AnswerLatex: "4", AnalysisLatex: "AI纯推导无标签", AnswerSource: "ai_generated", Rubric: []byte("[]"), Parts: []byte("[]"),
		},
		{
			ID: "pi-4", No: "4", Kind: "written", MaxScore: 10, StemLatex: "综合题",
			AnswerLatex: "", AnalysisLatex: "顶层解析", AnswerSource: "ai_generated", Rubric: []byte("[]"),
			Parts: []byte(`[{"id":"p1","partNo":"(1)","stemLatex":"如图在圆O中求角度","maxScore":10,"answerLatex":"60","analysisLatex":"AI解析"}]`),
		},
		{
			ID: "pi-5", No: "5", Kind: "written", MaxScore: 8, StemLatex: "求值题",
			AnswerLatex: "5", AnalysisLatex: "顶层干净", AnswerSource: "official", Rubric: []byte("[]"),
			Parts: []byte(`[{"id":"p1","partNo":"(1)","stemLatex":"求角","maxScore":8,"answerLatex":"60","analysisLatex":"[几何定锚未经数值沙箱验证]"}]`),
		},
		{
			ID: "pi-6", No: "6", Kind: "written", MaxScore: 6, StemLatex: "如图，在\\triangle ABC中求角",
			AnswerLatex: "60", AnalysisLatex: "官方已审校解析", AnswerSource: "official", Rubric: []byte("[]"), Parts: []byte("[]"),
		},
	}
	stds := buildActiveStandards(true, pqs, nil)
	if !stds[0].HasConflict || !stds[1].HasConflict {
		t.Fatalf("formal paper top-level & part conflict must set HasConflict=true: [0]=%+v [1]=%+v", stds[0], stds[1])
	}
	if !stds[2].UnverifiedGeometry || !stds[3].UnverifiedGeometry || !stds[4].UnverifiedGeometry {
		t.Fatalf("formal unverified AI planar geometry & part sandbox tag must set UnverifiedGeometry=true: [2]=%v [3]=%v [4]=%v",
			stds[2].UnverifiedGeometry, stds[3].UnverifiedGeometry, stds[4].UnverifiedGeometry)
	}
	if stds[5].HasConflict || stds[5].UnverifiedGeometry {
		t.Fatalf("clean official planar geometry must not trigger Gate-1 flags: %+v", stds[5])
	}
	gatedConflict := EnforceSafetyGates(GradedQuestion{QuestionNo: "1", Verdict: "correct", Score: floatPtr(5), MaxScore: 5, Status: "ok"}, &stds[0])
	if gatedConflict.Status != "needs_review" || gatedConflict.HardGateReason != "anchor_conflict" {
		t.Fatalf("formal conflict must trigger G1-2 anchor_conflict: %+v", gatedConflict)
	}
	gatedGeo := EnforceSafetyGates(GradedQuestion{QuestionNo: "3", Verdict: "wrong", Score: floatPtr(0), MaxScore: 8, Status: "ok"}, &stds[2])
	if gatedGeo.Status != "needs_review" || gatedGeo.HardGateReason != "unverified_geometry_anchor" {
		t.Fatalf("formal unverified AI geometry must hold penalized verdict in needs_review: %+v", gatedGeo)
	}

	// 2. PG16 cross-layer warning suppression even when pool_status='verified' AND answer_source='official'/'teacher'.
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	box, err := crypto.NewSecretBox(strings.Repeat("1", 64))
	if err != nil {
		t.Fatal(err)
	}
	teacherID, studentID, provID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	clsID, paperID, qConfID, qPartTagID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	batchID, subID, qrConfID, qrPartID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	encKey, _ := box.Seal("sk-warn", provID)

	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, stmt)
		}
	}
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES ($1,'w4_warn_t','teacher','h',$3::jsonb,$4), ($2,'w4_warn_s','student','h','{}'::jsonb,$4)`,
		teacherID, studentID, `{"helperProviderId":"`+provID+`"}`, now)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES ($1,$2,'P','openai-completions','https://example.invalid/v1','gpt-w4',$3,false,'off',$4)`,
		provID, teacherID, encKey, now)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'告警压制班','445566',$3)`, clsID, teacherID, now)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,$4)`, uuid.NewString(), clsID, studentID, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at) VALUES ($1,$2,'告警正式卷','math','[]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`,
		paperID, teacherID, now)
	warnParts := `[{"id":"p1","partNo":"(1)","stemLatex":"求角","maxScore":5,"answerLatex":"60","analysisLatex":"SECRET_PART_TAG 未经数值沙箱验证"}]`
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, created_at, updated_at) VALUES
		($1,$3,'verified','math','written',5,'冲突题干','[]'::jsonb,'3','SECRET_TOP_CONFLICT 冲突待核','official',$5,$5),
		($2,$3,'verified','math','written',5,'子问未验题干',$4,'60','SECRET_CLEAN_TOP_WITH_WARN_PART','teacher',$5,$5)`,
		qConfID, qPartTagID, teacherID, warnParts, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES
		($1,$3,$1,$4,0,'1',5,$5,$5), ($2,$3,$2,$4,1,'2',5,$5,$5)`, qConfID, qPartTagID, paperID, teacherID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, reference_text, reference_files, instructions, created_at) VALUES
		($1,$2,'公开告警批',$3,$4,true,true,'','[]'::jsonb,'',$5)`, batchID, teacherID, clsID, paperID, now)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		($1,$2,$3,'学生','[]'::jsonb,1,'done',$4,$4)`, subID, batchID, studentID, now)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, updated_at) VALUES
		($1,$3,$4,$4,$4,0,'1',1,'[1]'::jsonb,'wrong',0,5,'ok','错1',$6),
		($2,$3,$5,$5,$5,1,'2',1,'[1]'::jsonb,'wrong',0,5,'ok','错2',$6)`, qrConfID, qrPartID, subID, qConfID, qPartTagID, now)

	// SyncMistakeTx must write empty analysis_latex for both teacher and student!
	q := sqlcgen.New(pg.Pool)
	qr1, _ := q.GetQuestionResultByID(ctx, qrConfID)
	qr2, _ := q.GetQuestionResultByID(ctx, qrPartID)
	outT1, err := SyncMistakeTx(ctx, q, teacherID, qr1, nil, false, nil, false)
	if err != nil || outT1.MistakeID == "" {
		t.Fatalf("SyncMistakeTx teacher conflict: %v", err)
	}
	outT2, err := SyncMistakeTx(ctx, q, teacherID, qr2, nil, false, nil, false)
	if err != nil || outT2.MistakeID == "" {
		t.Fatalf("SyncMistakeTx teacher part-tag: %v", err)
	}
	outS1, err := SyncMistakeTx(ctx, q, studentID, qr1, nil, false, nil, false)
	if err != nil || outS1.MistakeID == "" {
		t.Fatalf("SyncMistakeTx student conflict: %v", err)
	}
	for _, mid := range []string{outT1.MistakeID, outT2.MistakeID, outS1.MistakeID} {
		var ana string
		_ = pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id = $1`, mid).Scan(&ana)
		if ana != "" {
			t.Fatalf("mistake %s persisted unresolved-warning analysis despite official/teacher source: %q", mid, ana)
		}
	}

	// Poison mistakes.analysis_latex with stale text; teacher/student views AND correction prompts MUST still strip it!
	mustExec(`UPDATE mistakes SET analysis_latex = 'STALE_POISONED_ANAL' WHERE id IN ($1,$2,$3)`, outT1.MistakeID, outT2.MistakeID, outS1.MistakeID)

	var capturedPrompts []string
	askCap := func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		capturedPrompts = append(capturedPrompts, req.SystemPrompt)
		return &agent.RunResult{
			Data: correctionCheckModelOut{Verdict: "partial", Summary: "再核对", MissingPoints: []string{}, SuggestMastered: false},
			Meta: agent.AIMeta{CallID: uuid.NewString(), Model: req.Config.Model, InputTokens: 10, OutputTokens: 10},
		}, nil
	}
	svcT, _ := NewService(ServiceDeps{Pool: pg.Pool, Box: box, Bridge: &wave3RecordingBridge{actor: Actor{ID: teacherID, Role: "teacher"}}, NowFunc: func() time.Time { return now }, AskOverride: askCap})
	svcS, _ := NewService(ServiceDeps{Pool: pg.Pool, Box: box, Bridge: &wave3RecordingBridge{actor: Actor{ID: studentID, Role: "student"}}, NowFunc: func() time.Time { return now }, AskOverride: askCap})

	rT1, _ := svcT.q.GetMistakeByID(ctx, outT1.MistakeID)
	rT2, _ := svcT.q.GetMistakeByID(ctx, outT2.MistakeID)
	tViews, err := svcT.attachTeacherSources(ctx, []mistakeDBRow{rowFromGetMistake(rT1), rowFromGetMistake(rT2)}, nil)
	if err != nil || len(tViews) != 2 {
		t.Fatalf("attachTeacherSources: %v", err)
	}
	for i, v := range tViews {
		if v.AnalysisLatex != "" || strings.Contains(string(v.Parts), "SECRET_PART_TAG") {
			t.Fatalf("teacher view[%d] leaked warning-tagged analysis: ana=%q parts=%s", i, v.AnalysisLatex, string(v.Parts))
		}
	}
	rS1, _ := svcS.q.GetMistakeByID(ctx, outS1.MistakeID)
	sViews, err := svcS.enrichStudentMistakes(ctx, studentID, []mistakeDBRow{rowFromGetMistake(rS1)}, nil)
	if err != nil || len(sViews) != 1 || sViews[0].AnalysisLatex != "" {
		t.Fatalf("student view leaked warning-tagged analysis: %+v err=%v", sViews, err)
	}

	// Teacher & student correction-check prompts must NOT contain STALE_POISONED_ANAL or SECRET_TOP_CONFLICT.
	callCorr := func(svc *Service, isStudent bool, mid string) {
		body, _ := json.Marshal(map[string]any{"answer": "3"})
		req := httptest.NewRequest("POST", "/check", bytes.NewReader(body))
		rctx := chi.NewRouteContext()
		rctx.URLParams.Add("id", mid)
		req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
		rec := httptest.NewRecorder()
		var herr error
		if isStudent {
			herr = svc.handleStudentCorrectionCheck(rec, req)
		} else {
			herr = svc.handleTeacherCorrectionCheck(rec, req)
		}
		if herr != nil || rec.Code != 200 {
			t.Fatalf("correction check failed (student=%v): code=%d err=%v", isStudent, rec.Code, herr)
		}
	}
	callCorr(svcT, false, outT2.MistakeID)
	callCorr(svcS, true, outS1.MistakeID)
	for i, pr := range capturedPrompts {
		for _, sec := range []string{"STALE_POISONED_ANAL", "SECRET_TOP_CONFLICT", "SECRET_CLEAN_TOP_WITH_WARN_PART"} {
			if strings.Contains(pr, sec) {
				t.Fatalf("correction prompt[%d] leaked %s", i, sec)
			}
		}
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave4_WithdrawnStudentIsolationBillingAndWrittenShortAntiOraclePG16(t *testing.T) {
	pg := testpg.Open(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	box, err := crypto.NewSecretBox(strings.Repeat("2", 64))
	if err != nil {
		t.Fatal(err)
	}
	adminID, teacherID, studentID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	privProvID, sharedProvID, clsID, paperID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	qWrittenID, batchPubID, batchHideID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	subPubID, subHideID, qrPubID, qrHideID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	mWithdrawnID, mOrphanHistID, mWrittenShortID := uuid.NewString(), uuid.NewString(), uuid.NewString()

	mustExec := func(stmt string, args ...any) {
		t.Helper()
		if _, err := pg.Pool.Exec(ctx, stmt, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql: %s", err, stmt)
		}
	}
	privEnc, _ := box.Seal("sk-t-priv", privProvID)
	sharedEnc, _ := box.Seal("sk-a-shared", sharedProvID)
	mustExec(`INSERT INTO users (id, username, role, password_hash, prefs, created_at) VALUES
		($1,'w4_adm','admin','h','{}'::jsonb,$4),
		($2,'w4_t','teacher','h',$5::jsonb,$4),
		($3,'w4_s','student','h','{}'::jsonb,$4)`,
		adminID, teacherID, studentID, now, `{"helperProviderId":"`+privProvID+`"}`)
	mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, encrypted_key, shared, thinking, created_at) VALUES
		($1,$2,'教师私有','openai-completions','https://example.invalid/v1','teacher-priv',$3,false,'off',$4),
		($5,$6,'平台共享','openai-completions','https://example.invalid/v1','admin-shared',$7,true,'off',$4)`,
		privProvID, teacherID, privEnc, now, sharedProvID, adminID, sharedEnc)
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'退班隔离班','556677',$3)`, clsID, teacherID, now)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,$4)`, uuid.NewString(), clsID, studentID, now)
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at) VALUES ($1,$2,'隔离卷','math','[]'::jsonb,'[]'::jsonb,1,'done','library',$3,$3)`,
		paperID, teacherID, now)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, options_json, parts, answer_latex, analysis_latex, answer_source, rubric, figure_svg, created_at, updated_at) VALUES
		($1,$2,'verified','math','written',4,'解方程 $2x=8$','[]'::jsonb,'[]'::jsonb,'4','SECRET_CLASS_ANAL','official','[]'::jsonb,'<svg>FIG</svg>',$3,$3)`,
		qWrittenID, teacherID, now)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at) VALUES ($1,$2,$1,$3,0,'1',4,$4,$4)`,
		qWrittenID, paperID, teacherID, now)

	// Batch A: show_answers=false while still enrolled -> test Defect 3 (kind="written", rubric=[], answerLatex="4" anti-oracle).
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, reference_text, reference_files, instructions, created_at) VALUES
		($1,$2,'未公开答案批',$3,$4,true,false,'','[]'::jsonb,'',$5),
		($6,$2,'后公开答案批',$3,$4,true,true,'','[]'::jsonb,'',$5)`, batchHideID, teacherID, clsID, paperID, now, batchPubID)
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at) VALUES
		($1,$2,$3,'生1','[]'::jsonb,1,'done',$4,$4),
		($5,$6,$3,'生1','[]'::jsonb,1,'done',$4,$4)`, subHideID, batchHideID, studentID, now, subPubID, batchPubID)
	mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, anchor_y, updated_at) VALUES
		($1,$2,$3,$3,$3,0,'1',1,'[1]'::jsonb,'wrong',0,4,'ok','3',100,$4),
		($5,$6,$3,$3,$3,0,'1',1,'[1]'::jsonb,'wrong',0,4,'ok','5',100,$4)`, qrHideID, subHideID, qWrittenID, now, qrPubID, subPubID)
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, figure_svg, figure_image_key, created_at, updated_at) VALUES
		($1,$4,$5,$7,$7,$8::jsonb,'短单值解答题','解方程 $2x=8$','3','SECRET_HIDE_ANAL',NULL,NULL,$10,$10),
		($2,$4,$6,$7,$7,$9::jsonb,'退班原题','解方程 $2x=8$','5','SECRET_PUB_ANAL','<svg>FIG</svg>','figs/class.png',$10,$10),
		($3,$4,NULL,NULL,NULL,'["deleted-old-qr"]'::jsonb,'孤儿历史题','旧题干','错','SECRET_ORPHAN_ANAL',NULL,NULL,$10,$10)`,
		mWrittenShortID, mWithdrawnID, mOrphanHistID, studentID, qrHideID, qrPubID, qWrittenID,
		`["`+qrHideID+`"]`, `["`+qrPubID+`"]`, now)

	svc, _ := NewService(ServiceDeps{
		Pool: pg.Pool, Box: box, Bridge: &wave3RecordingBridge{actor: Actor{ID: studentID, Role: "student"}}, NowFunc: func() time.Time { return now },
		AskOverride: func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
			return &agent.RunResult{
				Data: correctionCheckModelOut{Verdict: "correct", Summary: "正确", MissingPoints: []string{}, SuggestMastered: true},
				Meta: agent.AIMeta{CallID: uuid.NewString(), Model: req.Config.Model, InputTokens: 15, OutputTokens: 10},
			}, nil
		},
	})

	// 1. Defect 3: kind="written", rubric=[], answerLatex="4" on show_answers=false MUST enable anti-oracle and persist AntiOracle=true!
	body, _ := json.Marshal(map[string]any{"answer": "4", "note": "两边除以2得4"})
	req := httptest.NewRequest("POST", "/api/student/mistakes/"+mWrittenShortID+"/corrections/check", bytes.NewReader(body))
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("id", mWrittenShortID)
	req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	rec := httptest.NewRecorder()
	if err := svc.handleStudentCorrectionCheck(rec, req); err != nil || rec.Code != 200 {
		t.Fatalf("written short anti-oracle check failed: code=%d err=%v", rec.Code, err)
	}
	var resp correctionCheckResp
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	if resp.Review.Verdict != "partial" || resp.Review.SuggestMastered || resp.Review.AntiOracle {
		t.Fatalf("kind=written short single-value answer MUST be anti-oracle masked: %+v", resp.Review)
	}
	var rawCorrs []byte
	_ = pg.Pool.QueryRow(ctx, `SELECT corrections FROM mistakes WHERE id = $1`, mWrittenShortID).Scan(&rawCorrs)
	parsedCorrs := parseCorrectionsJSON(rawCorrs)
	if len(parsedCorrs) != 1 || parsedCorrs[0].AIReview == nil || !parsedCorrs[0].AIReview.AntiOracle {
		t.Fatalf("expected AntiOracle=true persisted for kind=written short single-value answer, got %s", string(rawCorrs))
	}

	// 2. Defect 5a: Orphan mistake with ONLY non-empty history_result_ids MUST have showAnswers=false (AnalysisLatex == "").
	mOrphRow, _ := svc.q.GetMistakeByID(ctx, mOrphanHistID)
	orphViews, err := svc.enrichStudentMistakes(ctx, studentID, []mistakeDBRow{rowFromGetMistake(mOrphRow)}, nil)
	if err != nil || len(orphViews) != 1 || orphViews[0].AnalysisLatex != "" {
		t.Fatalf("history_result_ids-only orphan mistake leaked analysis: %+v err=%v", orphViews, err)
	}

	// 3. Defect 5b: Withdraw student from class -> cannot read class answers/live pool/figure AND cannot bill former teacher's private key!
	mustExec(`DELETE FROM memberships WHERE student_id = $1 AND class_id = $2`, studentID, clsID)
	mWRow, _ := svc.q.GetMistakeByID(ctx, mWithdrawnID)
	mW := rowFromGetMistake(mWRow)
	wViews, err := svc.enrichStudentMistakes(ctx, studentID, []mistakeDBRow{mW}, nil)
	if err != nil || len(wViews) != 1 {
		t.Fatalf("enrichStudentMistakes withdrawn: %v", err)
	}
	wv := wViews[0]
	if wv.AnalysisLatex != "" || wv.QuestionID != nil || wv.FigureSvg != nil || wv.HasFigureImage || wv.AnswerSliceURL != nil || wv.Source != nil || string(wv.Parts) != "[]" {
		t.Fatalf("withdrawn student leaked former class batch/pool fields: %+v", wv)
	}
	cfg, billingOwner, err := svc.resolveStudentModelConfigWithBilling(ctx, studentID, &mW)
	if err != nil || cfg == nil || cfg.Model != "admin-shared" || billingOwner != studentID {
		t.Fatalf("withdrawn student MUST NOT use former teacher private key: cfg=%+v billingOwner=%q err=%v", cfg, billingOwner, err)
	}
}
