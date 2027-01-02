package papers_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3DraftConfirmBlockerPoolStatusProjectionAndAddSplitMergePG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_w3a", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_w3a", "StrongPass!1234")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	libPaperID, draftPaperID := uuid.NewString(), uuid.NewString()
	for _, p := range []struct{ id, title, kind string }{
		{libPaperID, "正式收口测试卷", "library"},
		{draftPaperID, "草稿收口测试卷", "draft"},
	} {
		if _, err := f.pg.Pool.Exec(ctx,
			`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
			 VALUES ($1, 't1', $2, '数学', '[]'::jsonb, '[]'::jsonb, 'done', $3, $4, $4)`,
			p.id, p.title, p.kind, now,
		); err != nil {
			t.Fatalf("seed paper %s: %v", p.kind, err)
		}
	}

	// 1. Draft paper MUST also reject answerSource=teacher|official when conflict/sandbox warning or placeholder stem exists (0024-P0-1b).
	addDraft := func(body map[string]any) papers.PaperQuestionView {
		t.Helper()
		rec := f.doJSON(http.MethodPost, "/papers/"+draftPaperID+"/questions", body, cookie)
		if rec.Code != http.StatusCreated {
			t.Fatalf("add draft q failed: %d %s", rec.Code, rec.Body.String())
		}
		return decodeBody[papers.PaperQuestionView](t, rec)
	}
	pqDraftConflict := addDraft(map[string]any{
		"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "求解方程 $2x-1=7$",
		"analysisLatex": "步骤\n[多窗口答案冲突待核]", "answerSource": "ai_generated",
	})
	if pqDraftConflict.PoolStatus != "candidate" {
		t.Fatalf("draft AI add must be candidate, got %q", pqDraftConflict.PoolStatus)
	}
	if r := f.doJSON(http.MethodPatch, "/papers/"+draftPaperID+"/questions/"+pqDraftConflict.ID, map[string]any{
		"answerSource": "teacher",
	}, cookie); r.Code != http.StatusConflict {
		t.Fatalf("draft paper confirm with conflict warning must return 409, got %d %s", r.Code, r.Body.String())
	}
	pqDraftStub := addDraft(map[string]any{
		"no": "2", "kind": "written", "maxScore": 5, "stemLatex": "第 2 题", "answerSource": "ai_generated",
	})
	if pqDraftStub.PoolStatus != "incomplete" {
		t.Fatalf("placeholder stem direct add must be incomplete, got %q", pqDraftStub.PoolStatus)
	}
	if r := f.doJSON(http.MethodPatch, "/papers/"+draftPaperID+"/questions/"+pqDraftStub.ID, map[string]any{
		"answerSource": "official",
	}, cookie); r.Code != http.StatusConflict {
		t.Fatalf("draft paper confirm with placeholder stem must return 409, got %d %s", r.Code, r.Body.String())
	}
	// Direct add with teacher + conflict warning must ALSO return 409!
	if r := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions", map[string]any{
		"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "求 $x^2=16$",
		"analysisLatex": "[几何定锚未经数值沙箱验证]", "answerSource": "teacher",
	}, cookie); r.Code != http.StatusConflict {
		t.Fatalf("direct add with teacher + sandbox warning must return 409, got %d %s", r.Code, r.Body.String())
	}

	// 2. Removing baseAnsSrc exemption + removing resolveEditedPoolStatus never-downgrade hole:
	//    Already-teacher verified question cannot inject conflict warning (409), and clearing vector SVG downgrades verified -> incomplete!
	const validSVG = `<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="30"/></svg>`
	recGeo := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions", map[string]any{
		"no": "2", "kind": "written", "maxScore": 6, "stemLatex": "如图，求圆的面积",
		"figureKind": "geometry", "figureSvg": validSVG, "answerLatex": "9\\pi", "answerSource": "teacher",
	}, cookie)
	if recGeo.Code != http.StatusCreated {
		t.Fatalf("create verified geo question failed: %d %s", recGeo.Code, recGeo.Body.String())
	}
	pqGeo := decodeBody[papers.PaperQuestionView](t, recGeo)
	if pqGeo.PoolStatus != "verified" {
		t.Fatalf("clean teacher geo question with SVG must be verified, got %q", pqGeo.PoolStatus)
	}
	// Already teacher -> injecting conflict warning WITHOUT re-sending answerSource MUST 409!
	if r := f.doJSON(http.MethodPatch, "/papers/"+libPaperID+"/questions/"+pqGeo.ID, map[string]any{
		"analysisLatex": "推导[答案冲突待核]",
	}, cookie); r.Code != http.StatusConflict {
		t.Fatalf("already-teacher question injecting conflict warning must 409, got %d %s", r.Code, r.Body.String())
	}
	// Clearing figureSvg on verified geometry question MUST downgrade pool_status verified -> incomplete!
	recClearSVG := f.doJSON(http.MethodPatch, "/papers/"+libPaperID+"/questions/"+pqGeo.ID, map[string]any{
		"figureSvg": nil,
	}, cookie)
	if recClearSVG.Code != http.StatusOK {
		t.Fatalf("clear svg patch failed: %d %s", recClearSVG.Code, recClearSVG.Body.String())
	}
	clearedGeo := decodeBody[papers.PaperQuestionView](t, recClearSVG)
	if clearedGeo.PoolStatus != "incomplete" {
		t.Fatalf("clearing geometry SVG on verified question must downgrade to incomplete, got %q", clearedGeo.PoolStatus)
	}
	// Restore SVG, then downgrade answerSource -> ai_generated: pool_status MUST downgrade verified -> candidate!
	recRestore := f.doJSON(http.MethodPatch, "/papers/"+libPaperID+"/questions/"+pqGeo.ID, map[string]any{
		"figureSvg": validSVG,
	}, cookie)
	if decodeBody[papers.PaperQuestionView](t, recRestore).PoolStatus != "verified" {
		t.Fatalf("restoring SVG on teacher question must return verified")
	}
	recDowngradeAI := f.doJSON(http.MethodPatch, "/papers/"+libPaperID+"/questions/"+pqGeo.ID, map[string]any{
		"answerSource": "ai_generated",
	}, cookie)
	if decodeBody[papers.PaperQuestionView](t, recDowngradeAI).PoolStatus != "candidate" {
		t.Fatalf("changing answerSource to ai_generated must downgrade verified -> candidate")
	}

	// 3. Sort, split, merge ALL project poolStatus AND enforce unified pool_status rules (0024-P1-3 + 0423-P0-1).
	recV1 := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions", map[string]any{
		"no": "1", "kind": "written", "maxScore": 4, "stemLatex": "求解方程 $x+3=8$",
		"answerLatex": "5", "answerSource": "teacher",
	}, cookie)
	pqV1 := decodeBody[papers.PaperQuestionView](t, recV1)
	if pqV1.PoolStatus != "verified" {
		t.Fatalf("expected pqV1 verified, got %q", pqV1.PoolStatus)
	}
	// Sort returns poolStatus on every item!
	sortRec := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions/sort", nil, cookie)
	if sortRec.Code != http.StatusOK {
		t.Fatalf("sort failed: %d %s", sortRec.Code, sortRec.Body.String())
	}
	sorted := decodeBody[[]papers.PaperQuestionView](t, sortRec)
	if len(sorted) != 2 || sorted[0].PoolStatus != "verified" || sorted[1].PoolStatus != "candidate" {
		t.Fatalf("sort response missing accurate poolStatus: %+v", sorted)
	}

	// Split verified pqV1 into 2 parts (answerSource='none') -> MUST downgrade to candidate (never stay verified) and project poolStatus!
	splitRec := f.doJSON(http.MethodPost, "/paper-questions/"+pqV1.ID+"/split", map[string]any{
		"parts": []map[string]any{
			{"no": "1(1)", "maxScore": 2, "stemLatex": "化简表达式 $2x+3x$"},
			{"no": "1(2)", "maxScore": 2, "stemLatex": "第 1(2) 题"},
		},
	}, cookie)
	if splitRec.Code != http.StatusOK {
		t.Fatalf("split failed: %d %s", splitRec.Code, splitRec.Body.String())
	}
	splitViews := decodeBody[[]papers.PaperQuestionView](t, splitRec)
	if len(splitViews) != 2 || splitViews[0].PoolStatus != "candidate" || splitViews[1].PoolStatus != "incomplete" {
		t.Fatalf("split must set candidate/incomplete and project poolStatus, got %+v", splitViews)
	}

	// Merge a verified/teacher question with an ai_generated/candidate question -> MUST NOT wash into verified/teacher!
	recM1 := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions", map[string]any{
		"no": "10", "kind": "written", "maxScore": 5, "stemLatex": "已知函数 $f(x)=2x$",
		"answerLatex": "2", "answerSource": "teacher",
	}, cookie)
	recM2 := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions", map[string]any{
		"no": "11", "kind": "written", "maxScore": 5, "stemLatex": "求 $f(3)$ 的值",
		"answerLatex": "6", "answerSource": "ai_generated",
	}, cookie)
	pqM1 := decodeBody[papers.PaperQuestionView](t, recM1)
	pqM2 := decodeBody[papers.PaperQuestionView](t, recM2)
	mergeRec := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions/merge", map[string]any{
		"questionIds": []string{pqM1.ID, pqM2.ID},
	}, cookie)
	if mergeRec.Code != http.StatusOK {
		t.Fatalf("merge failed: %d %s", mergeRec.Code, mergeRec.Body.String())
	}
	mergedView := decodeBody[papers.PaperQuestionView](t, mergeRec)
	if mergedView.PoolStatus != "candidate" || mergedView.AnswerSource != "ai_generated" {
		t.Fatalf("merging verified+ai_generated must downgrade to candidate/ai_generated, got status=%q src=%q", mergedView.PoolStatus, mergedView.AnswerSource)
	}

	// 4. Mode A zero-copy add allows clean candidate (text-only), preserves pool_status='candidate', and rejects incomplete / unready figures!
	createPoolQ := func(body map[string]any) (pool.PoolQuestionView, string) {
		t.Helper()
		r := f.doJSON(http.MethodPost, "/questions", body, cookie)
		if r.Code != http.StatusCreated {
			t.Fatalf("create pool q failed: %d %s", r.Code, r.Body.String())
		}
		out := decodeBody[struct {
			Question        pool.PoolQuestionView `json:"question"`
			QuestionVersion string                `json:"questionVersion"`
		}](t, r)
		return out.Question, out.QuestionVersion
	}
	qCandClean, verCandClean := createPoolQ(map[string]any{
		"poolStatus": "candidate", "subject": "数学", "kind": "written",
		"stemLatex": "拍录待审文字题：解方程 $4x=20$", "answerSource": "ai_generated",
	})
	refOK := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions", map[string]any{
		"questionId": qCandClean.ID, "questionVersion": verCandClean, "no": "12", "maxScore": 5,
	}, cookie)
	if refOK.Code != http.StatusCreated {
		t.Fatalf("adding clean candidate pool question to paper must succeed (201), got %d %s", refOK.Code, refOK.Body.String())
	}
	refView := decodeBody[papers.PaperQuestionView](t, refOK)
	if refView.PoolStatus != "candidate" {
		t.Fatalf("added candidate pool question must remain candidate, got %q", refView.PoolStatus)
	}
	var dbCandStatus string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, qCandClean.ID).Scan(&dbCandStatus)
	if dbCandStatus != "candidate" {
		t.Fatalf("pool question must stay candidate in DB, got %q", dbCandStatus)
	}

	qCandNoSVG, verCandNoSVG := createPoolQ(map[string]any{
		"poolStatus": "candidate", "subject": "数学", "kind": "written",
		"stemLatex": "如图求梯形面积", "figureKind": "geometry", "answerSource": "ai_generated",
	})
	if r := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions", map[string]any{
		"questionId": qCandNoSVG.ID, "questionVersion": verCandNoSVG, "no": "13", "maxScore": 5,
	}, cookie); r.Code != http.StatusConflict {
		t.Fatalf("adding candidate missing vector SVG must return 409, got %d %s", r.Code, r.Body.String())
	}

	qInc, verInc := createPoolQ(map[string]any{
		"poolStatus": "incomplete", "subject": "数学", "kind": "written",
		"stemLatex": "未完成审校题", "answerSource": "ai_generated",
	})
	if r := f.doJSON(http.MethodPost, "/papers/"+libPaperID+"/questions", map[string]any{
		"questionId": qInc.ID, "questionVersion": verInc, "no": "14", "maxScore": 5,
	}, cookie); r.Code != http.StatusConflict {
		t.Fatalf("adding incomplete question must return 409, got %d %s", r.Code, r.Body.String())
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3PromoteAndRerunLifecycleGatesPG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_w3b", "teacher", "StrongPass!1234")
	f.seedUser("s1", "student_w3b", "student", "StrongPass!1234")
	cookie := f.login("teacher_w3b", "StrongPass!1234")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	seedDraftPaper := func(id string) {
		t.Helper()
		if _, err := f.pg.Pool.Exec(ctx,
			`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
			 VALUES ($1, 't1', '待转正草稿', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'draft', $2, $2)`,
			id, now,
		); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Promote empty paper -> 409
	emptyID := uuid.NewString()
	seedDraftPaper(emptyID)
	if r := f.doJSON(http.MethodPost, "/papers/"+emptyID+"/promote", nil, cookie); r.Code != http.StatusConflict {
		t.Fatalf("promote empty paper want 409, got %d %s", r.Code, r.Body.String())
	}

	// 2. Promote blocked for every unready condition and lists pending question numbers!
	for _, tc := range []struct {
		name       string
		poolStatus string
		ansSrc     string
		stem       string
		analysis   string
		figKind    string
		figKey     *string
	}{
		{"incomplete", "incomplete", "teacher", "求解 $x=1$", "", "none", nil},
		{"placeholder stem", "candidate", "teacher", "第 7 题", "", "none", nil},
		{"missing vector svg", "candidate", "teacher", "如图求面积", "", "geometry", nil},
		{"unreviewed docx bitmap", "candidate", "teacher", "看图问答", "", "illustration", strPtrForTest("papers/p/figures/docx-old.png")},
		{"unconfirmed ai answer", "candidate", "ai_generated", "求解 $x+2=5$", "", "none", nil},
		{"unresolved conflict warning", "candidate", "teacher", "求解 $x+3=5$", "解析[冲突待核]", "none", nil},
	} {
		pid, qid, slotID := uuid.NewString(), uuid.NewString(), uuid.NewString()
		seedDraftPaper(pid)
		if _, err := f.pg.Pool.Exec(ctx,
			`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, analysis_latex, answer_source, figure_kind, figure_image_key, usage_count, created_at, updated_at)
			 VALUES ($1, 't1', $2, '数学', 'written', 5, $3, $4, $5, $6, $7, 1, $8, $8)`,
			qid, tc.poolStatus, tc.stem, tc.analysis, tc.ansSrc, tc.figKind, tc.figKey, now,
		); err != nil {
			t.Fatal(err)
		}
		if _, err := f.pg.Pool.Exec(ctx,
			`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
			 VALUES ($1, $2, $3, 't1', 0, '7', 5, $4, $4)`,
			slotID, pid, qid, now,
		); err != nil {
			t.Fatal(err)
		}
		r := f.doJSON(http.MethodPost, "/papers/"+pid+"/promote", nil, cookie)
		if r.Code != http.StatusConflict || !strings.Contains(r.Body.String(), "7") {
			t.Fatalf("promote (%s) want 409 naming qNo 7, got %d %s", tc.name, r.Code, r.Body.String())
		}
		var st string
		_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, qid).Scan(&st)
		if st == "verified" {
			t.Fatalf("promote (%s) leaked verified status into DB", tc.name)
		}
	}

	// 3. Clean draft paper with confirmed teacher + reviewed recrop illustration promotes cleanly!
	goodPID, goodQID, goodSlotID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	seedDraftPaper(goodPID)
	recropKey := "questions/" + goodQID + "/figures/recrop-clean.jpg"
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, analysis_latex, answer_source, figure_kind, figure_image_key, usage_count, created_at, updated_at)
		 VALUES ($1, 't1', 'candidate', '物理', 'written', 5, '观察实验装置图并回答', '教师审定解析', 'teacher', 'illustration', $2, 1, $3, $3)`,
		goodQID, recropKey, now,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		 VALUES ($1, $2, $3, 't1', 0, '1', 5, $4, $4)`,
		goodSlotID, goodPID, goodQID, now,
	); err != nil {
		t.Fatal(err)
	}
	if r := f.doJSON(http.MethodPost, "/papers/"+goodPID+"/promote", nil, cookie); r.Code != http.StatusOK {
		t.Fatalf("promote clean confirmed draft paper with recropped illustration failed: %d %s", r.Code, r.Body.String())
	}
	var goodSt string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, goodQID).Scan(&goodSt)
	if goodSt != "verified" {
		t.Fatalf("expected promoted question verified, got %q", goodSt)
	}

	// 4. POST /api/papers/{id}/run history protection (0822-P0-1)
	seedPDFPaperWithSlot := func() (pid, qid, slotID string) {
		t.Helper()
		pid, qid, slotID = uuid.NewString(), uuid.NewString(), uuid.NewString()
		if _, err := f.pg.Pool.Exec(ctx,
			`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
			 VALUES ($1, 't1', 'PDF测试卷', '数学', '[{"key":"k.pdf","mime":"application/pdf","name":"a.pdf","bytes":10}]'::jsonb, '[]'::jsonb, 'done', 'library', $2, $2)`,
			pid, now,
		); err != nil {
			t.Fatal(err)
		}
		if _, err := f.pg.Pool.Exec(ctx,
			`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_source, usage_count, created_at, updated_at)
			 VALUES ($1, 't1', 'verified', '数学', 'written', 5, '解方程 $x+1=3$', 'teacher', 1, $2, $2)`,
			qid, now,
		); err != nil {
			t.Fatal(err)
		}
		if _, err := f.pg.Pool.Exec(ctx,
			`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
			 VALUES ($1, $2, $3, 't1', 0, '1', 5, $4, $4)`,
			slotID, pid, qid, now,
		); err != nil {
			t.Fatal(err)
		}
		return pid, qid, slotID
	}

	clsID := uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, 't1', '高一一班', '112233', $2)`, clsID, now); err != nil {
		t.Fatal(err)
	}

	// 4a. Published batch -> 409
	pPub, _, _ := seedPDFPaperWithSlot()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, created_at) VALUES ($1, 't1', '已发布批次', $2, $3, true, $4)`, uuid.NewString(), clsID, pPub, now); err != nil {
		t.Fatal(err)
	}
	if r := f.doJSON(http.MethodPost, "/papers/"+pPub+"/run", nil, cookie); r.Code != http.StatusConflict {
		t.Fatalf("/run with published batch want 409, got %d %s", r.Code, r.Body.String())
	}

	// 4b. Closed assignment with returned assignment_submission -> 409
	pAsgn, _, _ := seedPDFPaperWithSlot()
	bAsgn, aAsgn := uuid.NewString(), uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, created_at) VALUES ($1, 't1', '在线批次', $2, $3, false, $4)`, bAsgn, clsID, pAsgn, now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1, 't1', $2, $3, '作业', 'closed', $4, $4)`, aAsgn, clsID, bAsgn, now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, state, submitted_at, updated_at) VALUES ($1, $2, 's1', 'returned', $3, $3)`, uuid.NewString(), aAsgn, now); err != nil {
		t.Fatal(err)
	}
	if r := f.doJSON(http.MethodPost, "/papers/"+pAsgn+"/run", nil, cookie); r.Code != http.StatusConflict {
		t.Fatalf("/run with returned assignment_submission want 409, got %d %s", r.Code, r.Body.String())
	}

	// 4c. Done submission on unpublished batch -> 409; grading submission -> 409
	pSubDone, _, _ := seedPDFPaperWithSlot()
	bSub := uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, created_at) VALUES ($1, 't1', '完批批次', $2, $3, false, $4)`, bSub, clsID, pSubDone, now); err != nil {
		t.Fatal(err)
	}
	subDoneID := uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 's1', '甲', '[]'::jsonb, 'done', $3, $3)`, subDoneID, bSub, now); err != nil {
		t.Fatal(err)
	}
	if r := f.doJSON(http.MethodPost, "/papers/"+pSubDone+"/run", nil, cookie); r.Code != http.StatusConflict {
		t.Fatalf("/run with done submission want 409, got %d %s", r.Code, r.Body.String())
	}
	if _, err := f.pg.Pool.Exec(ctx, `UPDATE submissions SET status = 'grading' WHERE id = $1`, subDoneID); err != nil {
		t.Fatal(err)
	}
	if r := f.doJSON(http.MethodPost, "/papers/"+pSubDone+"/run", nil, cookie); r.Code != http.StatusConflict {
		t.Fatalf("/run with grading submission want 409, got %d %s", r.Code, r.Body.String())
	}

	// 4d. Exclusive pool question referenced by a standalone mistake -> 409; slot referenced by question_results -> 409
	pMis, qMis, _ := seedPDFPaperWithSlot()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, created_at, updated_at) VALUES ($1, 't1', $2, '独占母题错题', '题干', $3, $3)`, uuid.NewString(), qMis, now); err != nil {
		t.Fatal(err)
	}
	if r := f.doJSON(http.MethodPost, "/papers/"+pMis+"/run", nil, cookie); r.Code != http.StatusConflict {
		t.Fatalf("/run with mistake referencing exclusive pool question want 409, got %d %s", r.Code, r.Body.String())
	}

	pQR, qQR, slotQR := seedPDFPaperWithSlot()
	bOther, subOther := uuid.NewString(), uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, published, created_at) VALUES ($1, 't1', '自由批次', $2, false, $3)`, bOther, clsID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 's1', '乙', '[]'::jsonb, 'done', $3, $3)`, subOther, bOther, now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '1', 'wrong', 0, 5, 'ok', $5)`, uuid.NewString(), subOther, slotQR, qQR, now); err != nil {
		t.Fatal(err)
	}
	if r := f.doJSON(http.MethodPost, "/papers/"+pQR+"/run", nil, cookie); r.Code != http.StatusConflict {
		t.Fatalf("/run with question_results referencing paper slot want 409, got %d %s", r.Code, r.Body.String())
	}

	// 4e. Clean PDF paper with zero history -> 200 OK
	pClean, _, _ := seedPDFPaperWithSlot()
	if r := f.doJSON(http.MethodPost, "/papers/"+pClean+"/run", nil, cookie); r.Code != http.StatusOK {
		t.Fatalf("/run on clean PDF paper want 200, got %d %s", r.Code, r.Body.String())
	}
}

func strPtrForTest(s string) *string { return &s }
