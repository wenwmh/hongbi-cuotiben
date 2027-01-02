package papers_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestPaperEditorConfirmAnswerPromotesVerifiedAndSyncsMistakesPG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_p01", "teacher", "StrongPass!1234")
	f.seedUser("s1", "student_p01", "student", "StrongPass!1234")
	cookie := f.login("teacher_p01", "StrongPass!1234")
	ctx := context.Background()

	verByID := map[string]string{}
	createPoolQ := func(body map[string]any) pool.PoolQuestionView {
		t.Helper()
		rec := f.doJSON(http.MethodPost, "/questions", body, cookie)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create pool question failed: %d %s", rec.Code, rec.Body.String())
		}
		out := decodeBody[struct {
			Question        pool.PoolQuestionView `json:"question"`
			QuestionVersion string                `json:"questionVersion"`
		}](t, rec)
		verByID[out.Question.ID] = out.QuestionVersion
		return out.Question
	}

	// 1. Candidate AI question with conflict warning in analysisLatex -> assembled via real HTTP API.
	qConflict := createPoolQ(map[string]any{
		"poolStatus":    "candidate",
		"subject":       "数学",
		"kind":          "written",
		"stemLatex":     "求解方程 $2x + 3 = 11$",
		"answerLatex":   "$x=4$",
		"analysisLatex": "移项得 $2x=8$\n[多窗口定锚答案冲突待核] 保留「x=4」",
		"answerSource":  "ai_generated",
	})
	// 2. Composite candidate question with unverified geometry sandbox warning in sub-question.
	qPartWarn := createPoolQ(map[string]any{
		"poolStatus":   "candidate",
		"subject":      "数学",
		"kind":         "written",
		"stemLatex":    "已知等腰三角形 ABC",
		"answerSource": "ai_generated",
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "maxScore": 4, "stemLatex": "求顶角", "answerLatex": "60°", "analysisLatex": "推导过程\n[几何定锚未经数值沙箱验证]"},
			{"id": "p2", "partNo": "(2)", "maxScore": 6, "stemLatex": "求面积", "answerLatex": "4", "analysisLatex": "正常解析"},
		},
	})
	// 3. Replacement target paper question (clean verified question) for testing replace after promotion.
	qClean := createPoolQ(map[string]any{
		"poolStatus":    "verified",
		"subject":       "数学",
		"kind":          "written",
		"stemLatex":     "求解方程 $3x - 1 = 8$",
		"answerLatex":   "$x=3$",
		"analysisLatex": "解得 $x=3$",
		"answerSource":  "teacher",
	})

	// Formal library assembly MUST reject unverified candidate / conflict-warning questions with 409 Conflict!
	asmBlocked := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title":   "未审校组卷拦截验证",
		"subject": "数学",
		"items": []map[string]any{
			{"questionId": qConflict.ID, "no": "1", "maxScore": 5},
			{"questionId": qPartWarn.ID, "no": "2", "maxScore": 10},
		},
	}, cookie)
	if asmBlocked.Code != http.StatusConflict {
		t.Fatalf("assemble with unverified candidate questions must return 409, got %d %s", asmBlocked.Code, asmBlocked.Body.String())
	}

	// Seed an extracted paper (source_kind='visual') and attach the two candidate questions for editor proofreading.
	now := time.Now().UTC().Truncate(time.Millisecond)
	paperID := uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		 VALUES ($1, 't1', '校对晋升闭环卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'visual', $2, $2)`,
		paperID, now,
	); err != nil {
		t.Fatalf("seed visual paper: %v", err)
	}
	addRef := func(q pool.PoolQuestionView, no string, maxScore float64) papers.PaperQuestionView {
		t.Helper()
		rec := f.doJSON(http.MethodPost, "/papers/"+paperID+"/questions", map[string]any{
			"questionId": q.ID, "questionVersion": verByID[q.ID], "no": no, "maxScore": maxScore,
		}, cookie)
		if rec.Code != http.StatusCreated {
			t.Fatalf("add candidate ref to visual paper failed: %d %s", rec.Code, rec.Body.String())
		}
		return decodeBody[papers.PaperQuestionView](t, rec)
	}
	pq1 := addRef(qConflict, "1", 5)
	pq2 := addRef(qPartWarn, "2", 10)
	asm := struct {
		Paper papers.PaperView
	}{Paper: papers.PaperView{ID: paperID}}

	// Seed linked mistakes (teacher mistake + published/show_answers student mistake) with scrubbed analysis.
	clsID, batchID, subID, resID := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	tMisID, sMisID := uuid.NewString(), uuid.NewString()
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, 't1', '初二一班', '654321', $2)`, []any{clsID, now}},
		{`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1, $2, 's1', $3)`, []any{uuid.NewString(), clsID, now}},
		{`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, 't1', '校对批次', $2, $3, true, true, $4)`, []any{batchID, clsID, asm.Paper.ID, now}},
		{`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 's1', '李四', '[]'::jsonb, 'done', $3, $3)`, []any{subID, batchID, now}},
		{`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '1', 'wrong', 0, 5, 'ok', $5)`, []any{resID, subID, pq1.ID, qConflict.ID, now}},
		{`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, 't1', $2, $3, '师错题', 'old', '', $4, $4)`, []any{tMisID, pq1.ID, qConflict.ID, now}},
		{`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, question_result_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, 's1', $2, $3, $4, '生错题', 'old', '', $5, $5)`, []any{sMisID, pq1.ID, qConflict.ID, resID, now}},
	} {
		if _, err := f.pg.Pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed mistake context: %v", err)
		}
	}

	// Step A: Confirm answerSource="teacher" WITHOUT clearing conflict marker -> MUST return 409 Conflict!
	// Neither answer_source nor pool_status may change, and linked mistakes must stay strictly empty!
	recBlocked := f.doJSON(http.MethodPatch, "/papers/"+asm.Paper.ID+"/questions/"+pq1.ID, map[string]any{
		"answerSource": "teacher",
	}, cookie)
	if recBlocked.Code != http.StatusConflict {
		t.Fatalf("patch confirm with conflict must return 409, got %d %s", recBlocked.Code, recBlocked.Body.String())
	}
	var st1, srcBlocked string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status, answer_source FROM questions WHERE id=$1`, qConflict.ID).Scan(&st1, &srcBlocked)
	if st1 != "candidate" || srcBlocked != "ai_generated" {
		t.Fatalf("expected pool_status=candidate & answer_source=ai_generated after 409, got status=%q source=%q", st1, srcBlocked)
	}
	var tAnaBlocked, sAnaBlocked string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, tMisID).Scan(&tAnaBlocked)
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, sMisID).Scan(&sAnaBlocked)
	if tAnaBlocked != "" || sAnaBlocked != "" {
		t.Fatalf("blocked confirm must keep mistakes.analysis_latex empty, got teacher=%q student=%q", tAnaBlocked, sAnaBlocked)
	}

	// Mutating scoring/structural contract (maxScore / sort) on a published+graded paper in errata mode MUST return 409 Conflict!
	recScoreBlocked := f.doJSON(http.MethodPatch, "/papers/"+asm.Paper.ID+"/questions/"+pq1.ID, map[string]any{
		"maxScore": 6,
	}, cookie)
	if recScoreBlocked.Code != http.StatusConflict {
		t.Fatalf("errata maxScore mutation on published/graded paper must return 409, got %d %s", recScoreBlocked.Code, recScoreBlocked.Body.String())
	}
	recSortBlocked := f.doJSON(http.MethodPost, "/papers/"+asm.Paper.ID+"/questions/sort", nil, cookie)
	if recSortBlocked.Code != http.StatusConflict {
		t.Fatalf("sort on published/graded paper must return 409, got %d %s", recSortBlocked.Code, recSortBlocked.Body.String())
	}

	// Pure non-scoring errata (e.g. knowledgePoints) on candidate+none question carrying unverified analysis succeeds (200) and must NOT leak into mistakes!
	_, _ = f.pg.Pool.Exec(ctx, `UPDATE questions SET answer_source='none' WHERE id=$1`, qConflict.ID)
	recPureErrata := f.doJSON(http.MethodPatch, "/papers/"+asm.Paper.ID+"/questions/"+pq1.ID, map[string]any{
		"knowledgePoints": []string{"一元一次方程"},
	}, cookie)
	if recPureErrata.Code != http.StatusOK {
		t.Fatalf("pure errata on candidate+none failed: %d %s", recPureErrata.Code, recPureErrata.Body.String())
	}
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, tMisID).Scan(&tAnaBlocked)
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, sMisID).Scan(&sAnaBlocked)
	if tAnaBlocked != "" || sAnaBlocked != "" {
		t.Fatalf("pure errata on candidate+none leaked unverified analysis to mistakes: teacher=%q student=%q", tAnaBlocked, sAnaBlocked)
	}
	_, _ = f.pg.Pool.Exec(ctx, `UPDATE questions SET answer_source='ai_generated' WHERE id=$1`, qConflict.ID)

	// Step B: Clear conflict marker and confirm answerSource="teacher" -> MUST auto-promote to verified & sync linked mistakes!
	recPromo := f.doJSON(http.MethodPatch, "/papers/"+asm.Paper.ID+"/questions/"+pq1.ID, map[string]any{
		"answerSource":  "teacher",
		"answerLatex":   "$x=4$",
		"analysisLatex": "移项得 $2x=8$，故 $x=4$。",
	}, cookie)
	if recPromo.Code != http.StatusOK {
		t.Fatalf("patch confirm failed: %d %s", recPromo.Code, recPromo.Body.String())
	}
	var ansSrc1 string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status, answer_source FROM questions WHERE id=$1`, qConflict.ID).Scan(&st1, &ansSrc1)
	if st1 != "verified" || ansSrc1 != "teacher" {
		t.Fatalf("expected auto-promoted verified/teacher, got status=%q source=%q", st1, ansSrc1)
	}
	var tAna, sAna string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, tMisID).Scan(&tAna)
	_ = f.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, sMisID).Scan(&sAna)
	if tAna != "移项得 $2x=8$，故 $x=4$。" || sAna != "移项得 $2x=8$，故 $x=4$。" {
		t.Fatalf("syncLinkedMistakesTx did not propagate verified analysis: teacher=%q student=%q", tAna, sAna)
	}

	// Promoted question now appears in default verified pool listing & works in replace-question (zero 409)!
	listRec := f.doJSON(http.MethodGet, "/questions?poolStatus=verified", nil, cookie)
	listResp := decodeBody[pool.ListPoolQuestionsResponse](t, listRec)
	found := false
	for _, it := range listResp.Items {
		if it.ID == qConflict.ID {
			found = true
		}
	}
	if !found {
		t.Fatalf("promoted question %s missing from default verified pool list", qConflict.ID)
	}
	asm2Rec := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title":   "换题验证卷",
		"subject": "数学",
		"items":   []map[string]any{{"questionId": qClean.ID, "no": "1", "maxScore": 5}},
	}, cookie)
	asm2 := decodeBody[struct {
		Paper     papers.PaperView           `json:"paper"`
		Questions []papers.PaperQuestionView `json:"questions"`
	}](t, asm2Rec)
	repRec := f.doJSON(http.MethodPost, "/papers/"+asm2.Paper.ID+"/questions/"+asm2.Questions[0].ID+"/replace", map[string]any{
		"expectedQuestionId": qClean.ID,
		"questionId":         qConflict.ID,
	}, cookie)
	if repRec.Code != http.StatusOK {
		t.Fatalf("replace with promoted question failed (want 200): %d %s", repRec.Code, repRec.Body.String())
	}

	// Step C: Composite part warning rejects confirm with 409 until cleared.
	recP2Block := f.doJSON(http.MethodPatch, "/papers/"+asm.Paper.ID+"/questions/"+pq2.ID, map[string]any{
		"answerSource": "official",
	}, cookie)
	if recP2Block.Code != http.StatusConflict {
		t.Fatalf("patch confirm with composite part warning must return 409, got %d %s", recP2Block.Code, recP2Block.Body.String())
	}
	var st2, src2 string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status, answer_source FROM questions WHERE id=$1`, qPartWarn.ID).Scan(&st2, &src2)
	if st2 != "candidate" || src2 != "ai_generated" {
		t.Fatalf("composite part warning must reject confirm, got status=%q source=%q", st2, src2)
	}
	// Placeholder stem must ALSO return 409 when explicitly confirming answerSource on a non-draft paper.
	cleanVisualID := uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx,
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
		 VALUES ($1, 't1', '洁净校对卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'visual', $2, $2)`,
		cleanVisualID, now,
	); err != nil {
		t.Fatalf("seed clean visual paper: %v", err)
	}
	recStubAdd := f.doJSON(http.MethodPost, "/papers/"+cleanVisualID+"/questions", map[string]any{
		"no": "99", "kind": "written", "maxScore": 5, "stemLatex": "第 99 题（可在试卷校对台补全原题干）",
		"answerSource": "ai_generated",
	}, cookie)
	if recStubAdd.Code != http.StatusCreated {
		t.Fatalf("add placeholder question failed: %d %s", recStubAdd.Code, recStubAdd.Body.String())
	}
	pqStub := decodeBody[papers.PaperQuestionView](t, recStubAdd)
	recStubConfirm := f.doJSON(http.MethodPatch, "/papers/"+cleanVisualID+"/questions/"+pqStub.ID, map[string]any{
		"answerSource": "teacher",
	}, cookie)
	if recStubConfirm.Code != http.StatusConflict {
		t.Fatalf("confirming answer on placeholder stem must return 409, got %d %s", recStubConfirm.Code, recStubConfirm.Body.String())
	}
	recP2OK := f.doJSON(http.MethodPatch, "/papers/"+asm.Paper.ID+"/questions/"+pq2.ID, map[string]any{
		"answerSource": "official",
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "maxScore": 4, "stemLatex": "求顶角", "answerLatex": "60°", "analysisLatex": "人工核验解析"},
			{"id": "p2", "partNo": "(2)", "maxScore": 6, "stemLatex": "求面积", "answerLatex": "4", "analysisLatex": "正常解析"},
		},
	}, cookie)
	if recP2OK.Code != http.StatusOK {
		t.Fatalf("patch p2 clean failed: %d %s", recP2OK.Code, recP2OK.Body.String())
	}
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, qPartWarn.ID).Scan(&st2)
	if st2 != "verified" {
		t.Fatalf("expected composite question promoted to verified after clearing part warning, got %q", st2)
	}

	// Step D: Geometry question missing SVG stays incomplete/candidate until valid SVG is saved; unreviewed docx bitmap never promotes; draft paper never promotes.
	recGeoAdd := f.doJSON(http.MethodPost, "/papers/"+cleanVisualID+"/questions", map[string]any{
		"no": "3", "kind": "written", "maxScore": 6, "stemLatex": "如图求三角形面积",
		"figureKind": "geometry", "answerSource": "ai_generated",
	}, cookie)
	if recGeoAdd.Code != http.StatusCreated {
		t.Fatalf("add geo question failed: %d %s", recGeoAdd.Code, recGeoAdd.Body.String())
	}
	pqGeo := decodeBody[papers.PaperQuestionView](t, recGeoAdd)
	_, _ = f.pg.Pool.Exec(ctx, `UPDATE questions SET pool_status='incomplete', figure_image_key='papers/p/figures/crop.jpg' WHERE id=$1`, *pqGeo.QuestionID)

	recGeoStillBad := f.doJSON(http.MethodPatch, "/papers/"+cleanVisualID+"/questions/"+pqGeo.ID, map[string]any{
		"answerSource": "teacher", "answerLatex": "12",
	}, cookie)
	if recGeoStillBad.Code != http.StatusOK {
		t.Fatalf("patch geo without svg failed: %d %s", recGeoStillBad.Code, recGeoStillBad.Body.String())
	}
	var stGeo string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, *pqGeo.QuestionID).Scan(&stGeo)
	if stGeo == "verified" {
		t.Fatalf("geometry question missing vector SVG must not promote to verified")
	}

	recGeoFixed := f.doJSON(http.MethodPatch, "/papers/"+cleanVisualID+"/questions/"+pqGeo.ID, map[string]any{
		"answerSource": "teacher",
		"figureSvg":    `<svg viewBox="0 0 100 100"><polygon points="10,90 50,10 90,90"/></svg>`,
	}, cookie)
	if recGeoFixed.Code != http.StatusOK {
		t.Fatalf("patch geo with svg failed: %d %s", recGeoFixed.Code, recGeoFixed.Body.String())
	}
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, *pqGeo.QuestionID).Scan(&stGeo)
	if stGeo != "verified" {
		t.Fatalf("expected geometry question with valid SVG + teacher answerSource to promote to verified, got %q", stGeo)
	}

	// Unreviewed docx bitmap must downgrade to incomplete and never promote to verified even when teacher confirms answer.
	recDocxAdd := f.doJSON(http.MethodPost, "/papers/"+cleanVisualID+"/questions", map[string]any{
		"no": "4", "kind": "written", "maxScore": 4, "stemLatex": "观察实验装置图",
		"figureKind": "illustration", "answerSource": "ai_generated",
	}, cookie)
	pqDocx := decodeBody[papers.PaperQuestionView](t, recDocxAdd)
	_, _ = f.pg.Pool.Exec(ctx, `UPDATE questions SET pool_status='candidate', figure_image_key='papers/p/figures/docx-legacy.png' WHERE id=$1`, *pqDocx.QuestionID)
	_ = f.doJSON(http.MethodPatch, "/papers/"+cleanVisualID+"/questions/"+pqDocx.ID, map[string]any{"answerSource": "teacher"}, cookie)
	var stDocx string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, *pqDocx.QuestionID).Scan(&stDocx)
	if stDocx != "incomplete" {
		t.Fatalf("unreviewed docx bitmap must downgrade to incomplete, got %q", stDocx)
	}

	// Draft paper must NOT auto-promote to verified on confirm answer.
	draftID := uuid.NewString()
	_, err := f.pg.Pool.Exec(ctx, `INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, source_kind, created_at, updated_at)
	 VALUES ($1, 't1', '草稿卷', '数学', '[]'::jsonb, '[]'::jsonb, 'done', 'draft', $2, $2)`, draftID, now)
	if err != nil {
		t.Fatal(err)
	}
	recDraftAdd := f.doJSON(http.MethodPost, "/papers/"+draftID+"/questions", map[string]any{
		"no": "1", "kind": "written", "maxScore": 5, "stemLatex": "草稿卷题干 $x+1=2$", "answerSource": "ai_generated",
	}, cookie)
	pqDraft := decodeBody[papers.PaperQuestionView](t, recDraftAdd)
	_ = f.doJSON(http.MethodPatch, "/papers/"+draftID+"/questions/"+pqDraft.ID, map[string]any{"answerSource": "teacher", "answerLatex": "1"}, cookie)
	var stDraft string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, *pqDraft.QuestionID).Scan(&stDraft)
	if stDraft != "candidate" {
		t.Fatalf("draft paper question must remain candidate, got %q", stDraft)
	}
}

// @regression HB-REG-CARBON-WAVE2-20270101
func TestPapersMultiModuleAssembleAddEditSortPG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_mm", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_mm", "StrongPass!1234")

	createVerified := func(kind, stem string, score float64) (pool.PoolQuestionView, string) {
		t.Helper()
		rec := f.doJSON(http.MethodPost, "/questions", map[string]any{
			"poolStatus": "verified", "subject": "数学", "kind": kind,
			"defaultMaxScore": score, "stemLatex": stem, "answerLatex": "1", "answerSource": "teacher",
		}, cookie)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create pool q failed: %d %s", rec.Code, rec.Body.String())
		}
		out := decodeBody[struct {
			Question        pool.PoolQuestionView `json:"question"`
			QuestionVersion string                `json:"questionVersion"`
		}](t, rec)
		return out.Question, out.QuestionVersion
	}

	c1, _ := createVerified("choice", "模块一第1题（选择）", 3)
	c2, _ := createVerified("choice", "模块一第2题（选择）", 3)
	c3, _ := createVerified("choice", "模块一第3题（选择）", 3)
	f1, _ := createVerified("fill", "模块二第1题（填空）", 4)
	f2, _ := createVerified("fill", "模块二第2题（填空）", 4)
	f3, verF3 := createVerified("fill", "模块二第3题（填空）", 4)

	// 1. Assemble multi-module paper with repeated numbers (1, 3, 2 and 1, 2) via real HTTP POST /papers/assemble.
	asmRec := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title":   "多模块重号组卷",
		"subject": "数学",
		"items": []map[string]any{
			{"questionId": c1.ID, "no": "1", "maxScore": 3},
			{"questionId": c3.ID, "no": "3", "maxScore": 3},
			{"questionId": c2.ID, "no": "2", "maxScore": 3},
			{"questionId": f1.ID, "no": "1", "maxScore": 4},
			{"questionId": f2.ID, "no": "2", "maxScore": 4},
		},
	}, cookie)
	if asmRec.Code != http.StatusCreated {
		t.Fatalf("multi-module assemble must return 201, got %d %s", asmRec.Code, asmRec.Body.String())
	}
	asm := decodeBody[struct {
		Paper     papers.PaperView           `json:"paper"`
		Questions []papers.PaperQuestionView `json:"questions"`
	}](t, asmRec)
	pid := asm.Paper.ID
	if len(asm.Questions) != 5 {
		t.Fatalf("expected 5 items, got %d", len(asm.Questions))
	}

	// 2. Sort multi-module paper via POST /papers/{id}/questions/sort -> sorts WITHIN each module, zero cross-module interleaving!
	sortRec := f.doJSON(http.MethodPost, "/papers/"+pid+"/questions/sort", nil, cookie)
	if sortRec.Code != http.StatusOK {
		t.Fatalf("sort-questions failed: %d %s", sortRec.Code, sortRec.Body.String())
	}
	sorted := decodeBody[[]papers.PaperQuestionView](t, sortRec)
	wantStems := []string{
		"模块一第1题（选择）", "模块一第2题（选择）", "模块一第3题（选择）",
		"模块二第1题（填空）", "模块二第2题（填空）",
	}
	for i, w := range wantStems {
		if sorted[i].StemLatex != w {
			t.Fatalf("sort interleaved across modules at idx %d: got (%s, %s), want %s", i, sorted[i].No, sorted[i].StemLatex, w)
		}
	}

	// 3. Mode A zero-copy add with duplicate no "3" (appends to Module 2) -> 201 Created!
	refRec := f.doJSON(http.MethodPost, "/papers/"+pid+"/questions", map[string]any{
		"questionId": f3.ID, "questionVersion": verF3, "no": "3", "maxScore": 4,
	}, cookie)
	if refRec.Code != http.StatusCreated {
		t.Fatalf("zero-copy add duplicate no must return 201, got %d %s", refRec.Code, refRec.Body.String())
	}
	refAdded := decodeBody[papers.PaperQuestionView](t, refRec)
	if refAdded.OrderIndex != 5 {
		t.Fatalf("expected Module 2 question 3 at orderIndex=5, got %d", refAdded.OrderIndex)
	}

	// 4. Mode B direct add with duplicate no "1" (starts Module 3) -> 201 Created, stays at end (orderIndex=6)!
	dirRec := f.doJSON(http.MethodPost, "/papers/"+pid+"/questions", map[string]any{
		"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "模块三第1题（解答）", "answerSource": "teacher",
	}, cookie)
	if dirRec.Code != http.StatusCreated {
		t.Fatalf("direct add duplicate no must return 201, got %d %s", dirRec.Code, dirRec.Body.String())
	}
	dirAdded := decodeBody[papers.PaperQuestionView](t, dirRec)
	if dirAdded.OrderIndex != 6 {
		t.Fatalf("expected Module 3 question 1 at orderIndex=6 (not interleaved into Module 1), got %d", dirAdded.OrderIndex)
	}

	// 5. Edit question no to a duplicate no ("2" in Module 3 -> "1" via PATCH) -> 200 OK (zero 409)!
	dir2Rec := f.doJSON(http.MethodPost, "/papers/"+pid+"/questions", map[string]any{
		"no": "2", "kind": "written", "maxScore": 12, "stemLatex": "模块三第2题（解答）", "answerSource": "teacher",
	}, cookie)
	if dir2Rec.Code != http.StatusCreated {
		t.Fatalf("direct add Module 3 q2 failed: %d %s", dir2Rec.Code, dir2Rec.Body.String())
	}
	dir2 := decodeBody[papers.PaperQuestionView](t, dir2Rec)
	patchNoRec := f.doJSON(http.MethodPatch, "/papers/"+pid+"/questions/"+dir2.ID, map[string]any{
		"no": "1",
	}, cookie)
	if patchNoRec.Code != http.StatusOK {
		t.Fatalf("patching question no to duplicate no must return 200, got %d %s", patchNoRec.Code, patchNoRec.Body.String())
	}

	// Verify final GET /papers/{id} preserves exact 8 slots and module grouping.
	detRec := f.doJSON(http.MethodGet, "/papers/"+pid, nil, cookie)
	det := decodeBody[papers.PaperDetailView](t, detRec)
	if len(det.Questions) != 8 {
		t.Fatalf("expected 8 slots, got %d", len(det.Questions))
	}
	if det.Questions[0].No != "1" || det.Questions[3].No != "1" || det.Questions[6].No != "1" || det.Questions[7].No != "1" {
		t.Fatalf("unexpected multi-module order: %+v", det.Questions)
	}
}
