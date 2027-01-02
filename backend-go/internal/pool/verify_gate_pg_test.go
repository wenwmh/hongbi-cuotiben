package pool_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

// @regression HB-REG-CARBON-WAVE2-20270101
func TestPoolVerifyAndPatchHardGatesPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	createQ := func(body map[string]any) pool.PoolQuestionView {
		t.Helper()
		rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", body)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create question failed: %d %s", rec.Code, rec.Body.String())
		}
		out := decodeJSON[struct {
			Question pool.PoolQuestionView `json:"question"`
		}](t, rec)
		return out.Question
	}

	// 1. Reject incomplete question with 409.
	qInc := createQ(map[string]any{
		"poolStatus": "incomplete", "subject": "数学", "kind": "written", "stemLatex": "完整题干但标记incomplete",
	})
	if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+qInc.ID+"/verify", nil); r.Code != http.StatusConflict {
		t.Fatalf("incomplete verify want 409, got %d %s", r.Code, r.Body.String())
	}

	// 2. Reject placeholder stem even if pool_status=candidate.
	for _, stub := range []string{"第 1 题", "第 3 题（自由直批占位，待补充原题干）", "（Word 试卷内容）"} {
		qStub := createQ(map[string]any{
			"poolStatus": "candidate", "subject": "数学", "kind": "written", "stemLatex": stub,
		})
		if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+qStub.ID+"/verify", nil); r.Code != http.StatusConflict {
			t.Fatalf("placeholder stem %q verify want 409, got %d %s", stub, r.Code, r.Body.String())
		}
	}

	// 3. Reject missing vector figure (AssemblyVectorProblem != "").
	qGeo := createQ(map[string]any{
		"poolStatus": "candidate", "subject": "数学", "kind": "written",
		"stemLatex": "如图，求三角形面积", "figureKind": "geometry", "answerSource": "ai_generated",
	})
	if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+qGeo.ID+"/verify", nil); r.Code != http.StatusConflict || !strings.Contains(r.Body.String(), "配图") {
		t.Fatalf("missing vector verify want 409 with figure hint, got %d %s", r.Code, r.Body.String())
	}
	// PATCH explicitly setting poolStatus="verified" without SVG must ALSO be rejected with 409!
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qGeo.ID, map[string]any{"poolStatus": "verified"}); r.Code != http.StatusConflict {
		t.Fatalf("patch poolStatus=verified without SVG want 409, got %d %s", r.Code, r.Body.String())
	}
	// PATCH adding valid SVG + answerSource="teacher" auto-promotes candidate -> verified!
	recGeoPatch := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qGeo.ID, map[string]any{
		"figureSvg":    `<svg viewBox="0 0 100 100"><polygon points="0,100 50,0 100,100"/></svg>`,
		"answerSource": "teacher",
		"answerLatex":  "10",
	})
	if recGeoPatch.Code != http.StatusOK {
		t.Fatalf("patch geo with valid svg failed: %d %s", recGeoPatch.Code, recGeoPatch.Body.String())
	}
	patchedGeo := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
	}](t, recGeoPatch)
	if patchedGeo.Question.PoolStatus != "verified" || patchedGeo.Question.AnswerSource != "teacher" {
		t.Fatalf("expected auto-promoted verified/teacher on pool patch, got %+v", patchedGeo.Question)
	}

	// 4. Reject unreviewed legacy bitmap (history.UnreviewedBitmap).
	qDocx := createQ(map[string]any{
		"poolStatus": "candidate", "subject": "数学", "kind": "written",
		"stemLatex": "实验插图题", "figureKind": "illustration", "answerSource": "ai_generated",
	})
	_, err := env.pg.Pool.Exec(ctx, `UPDATE questions SET figure_image_key = 'papers/p1/figures/docx-legacy.png' WHERE id = $1`, qDocx.ID)
	if err != nil {
		t.Fatal(err)
	}
	if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+qDocx.ID+"/verify", nil); r.Code != http.StatusConflict {
		t.Fatalf("unreviewed docx bitmap verify want 409, got %d %s", r.Code, r.Body.String())
	}

	// 5. Reject unresolved top-level and composite-part AI warning markers.
	qTopWarn := createQ(map[string]any{
		"poolStatus": "candidate", "subject": "数学", "kind": "written",
		"stemLatex":     "解方程 $x^2=9$",
		"analysisLatex": "多窗口同级别(ai_generated)答案冲突待核：保留「3」",
		"answerSource":  "ai_generated",
	})
	if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+qTopWarn.ID+"/verify", nil); r.Code != http.StatusConflict || !strings.Contains(r.Body.String(), "冲突待核") {
		t.Fatalf("top-level conflict verify want 409, got %d %s", r.Code, r.Body.String())
	}

	qPartWarn := createQ(map[string]any{
		"poolStatus": "candidate", "subject": "数学", "kind": "written",
		"stemLatex":    "综合几何题",
		"answerSource": "ai_generated",
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "maxScore": 5, "stemLatex": "求角度", "analysisLatex": "结论\n[几何定锚未经数值沙箱验证]"},
		},
	})
	if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+qPartWarn.ID+"/verify", nil); r.Code != http.StatusConflict || !strings.Contains(r.Body.String(), "未经数值沙箱验证") {
		t.Fatalf("part sandbox warning verify want 409, got %d %s", r.Code, r.Body.String())
	}

	// 6. Clean candidate with answer_source in ('ai_generated','none') promotes to verified + answer_source='teacher',
	//    while preserving 'official', and syncs linked mistakes!
	for _, tc := range []struct {
		origSrc string
		wantSrc string
	}{
		{"ai_generated", "teacher"},
		{"none", "teacher"},
		{"official", "official"},
	} {
		q := createQ(map[string]any{
			"poolStatus":    "candidate",
			"subject":       "数学",
			"kind":          "written",
			"stemLatex":     "审定晋升测试题 " + tc.origSrc,
			"answerLatex":   "$x=5$",
			"analysisLatex": "审定通过后的标准解析 " + tc.origSrc,
			"answerSource":  tc.origSrc,
		})
		misID := uuid.NewString()
		now := time.Now().UTC().Truncate(time.Millisecond)
		if _, err := env.pg.Pool.Exec(ctx,
			`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at)
			 VALUES ($1, $2, $3, '关联错题', 'old', '', $4, $4)`,
			misID, env.teacher1.ID, q.ID, now,
		); err != nil {
			t.Fatal(err)
		}

		r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions/"+q.ID+"/verify", nil)
		if r.Code != http.StatusOK {
			t.Fatalf("verify (%s) failed: %d %s", tc.origSrc, r.Code, r.Body.String())
		}
		got := decodeJSON[pool.PoolQuestionView](t, r)
		if got.PoolStatus != "verified" || got.AnswerSource != tc.wantSrc {
			t.Fatalf("verify (%s): got status=%q source=%q, want verified/%q", tc.origSrc, got.PoolStatus, got.AnswerSource, tc.wantSrc)
		}
		var misAna string
		_ = env.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, misID).Scan(&misAna)
		if misAna != "审定通过后的标准解析 "+tc.origSrc {
			t.Fatalf("verify (%s) did not sync analysis to linked mistake: got %q", tc.origSrc, misAna)
		}
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestPoolWave4WriteGatesAndConfirmCloseLoopPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	// 1. POST /api/questions explicit poolStatus="verified" MUST reject unready / AI / warning / placeholder questions.
	for _, tc := range []struct {
		name string
		body map[string]any
		want int
	}{
		{"ai_generated explicit verified", map[string]any{
			"poolStatus": "verified", "stemLatex": "求解方程 $x+1=5$", "answerSource": "ai_generated",
		}, http.StatusConflict},
		{"ai_unverified explicit verified", map[string]any{
			"poolStatus": "verified", "stemLatex": "求解方程 $x+2=5$", "answerSource": "ai_unverified",
		}, http.StatusBadRequest},
		{"placeholder stem explicit verified", map[string]any{
			"poolStatus": "verified", "stemLatex": "第 1 题",
		}, http.StatusConflict},
		{"missing geometry svg explicit verified", map[string]any{
			"poolStatus": "verified", "stemLatex": "如图，求三角形面积", "figureKind": "geometry",
		}, http.StatusConflict},
		{"conflict warning explicit verified", map[string]any{
			"poolStatus": "verified", "stemLatex": "求解方程 $x+3=7$", "analysisLatex": "[答案冲突待核]",
		}, http.StatusConflict},
	} {
		if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", tc.body); r.Code != tc.want {
			t.Fatalf("%s: want %d, got %d %s", tc.name, tc.want, r.Code, r.Body.String())
		}
	}

	// Implicit poolStatus auto-downgrades AI / warning -> candidate, missing SVG / placeholder -> incomplete, normal teacher -> verified.
	createAndDecode := func(body map[string]any) pool.PoolQuestionView {
		t.Helper()
		r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", body)
		if r.Code != http.StatusCreated {
			t.Fatalf("create failed: %d %s", r.Code, r.Body.String())
		}
		return decodeJSON[struct {
			Question pool.PoolQuestionView `json:"question"`
		}](t, r).Question
	}
	qAutoAI := createAndDecode(map[string]any{"stemLatex": "求 $x^2=4$ 的根", "answerSource": "ai_generated"})
	if qAutoAI.PoolStatus != "candidate" {
		t.Fatalf("implicit AI create should downgrade to candidate, got %q", qAutoAI.PoolStatus)
	}
	qAutoGeo := createAndDecode(map[string]any{"stemLatex": "如图求面积", "figureKind": "geometry"})
	if qAutoGeo.PoolStatus != "incomplete" {
		t.Fatalf("implicit missing-SVG geometry create should downgrade to incomplete, got %q", qAutoGeo.PoolStatus)
	}
	qNormal := createAndDecode(map[string]any{"stemLatex": "手工新建无图题 $3x=12$", "answerLatex": "4"})
	if qNormal.PoolStatus != "verified" {
		t.Fatalf("normal teacher manual create must stay verified, got %q", qNormal.PoolStatus)
	}

	// 2. PATCH /api/questions/{id}: explicit answerSource confirm rejects conflict/placeholder with 409;
	//    editing candidate+none must not leak unverified analysis into mistakes; fork_variant enforces verify readiness!
	qCandConflict := createAndDecode(map[string]any{
		"poolStatus": "candidate", "subject": "数学", "kind": "written",
		"stemLatex": "解方程 $5x=15$", "analysisLatex": "推导\n[多窗口答案冲突待核]", "answerSource": "ai_generated",
	})
	misID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := env.pg.Pool.Exec(ctx,
		`INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at)
		 VALUES ($1, $2, $3, '冲突题错题', 'old', '', $4, $4)`,
		misID, env.teacher1.ID, qCandConflict.ID, now,
	); err != nil {
		t.Fatal(err)
	}
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qCandConflict.ID, map[string]any{
		"answerSource": "teacher",
	}); r.Code != http.StatusConflict {
		t.Fatalf("pool patch confirming answerSource with conflict must 409, got %d %s", r.Code, r.Body.String())
	}
	// candidate+none score edit must NOT leak dirty analysis into mistakes.
	_, _ = env.pg.Pool.Exec(ctx, `UPDATE questions SET answer_source='none', analysis_latex='UNVERIFIED_NONE_ANAL' WHERE id=$1`, qCandConflict.ID)
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qCandConflict.ID, map[string]any{
		"defaultMaxScore": 8,
	}); r.Code != http.StatusOK {
		t.Fatalf("score patch failed: %d %s", r.Code, r.Body.String())
	}
	var misAna string
	_ = env.pg.Pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE id=$1`, misID).Scan(&misAna)
	if misAna != "" {
		t.Fatalf("candidate+none errata leaked unverified analysis into mistake: %q", misAna)
	}

	// fork_variant MUST reject unready verified results and sync answerSource -> teacher when promoting verified cleanly.
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qNormal.ID, map[string]any{
		"editMode": "fork_variant", "stemLatex": "第 1 题",
	}); r.Code != http.StatusConflict {
		t.Fatalf("fork_variant verified with placeholder stem must 409, got %d %s", r.Code, r.Body.String())
	}
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qNormal.ID, map[string]any{
		"editMode": "fork_variant", "analysisLatex": "[几何未经数值沙箱验证]",
	}); r.Code != http.StatusConflict {
		t.Fatalf("fork_variant verified with sandbox warning must 409, got %d %s", r.Code, r.Body.String())
	}
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qAutoGeo.ID, map[string]any{
		"editMode": "fork_variant", "poolStatus": "verified",
	}); r.Code != http.StatusConflict {
		t.Fatalf("fork_variant verified missing geometry SVG must 409, got %d %s", r.Code, r.Body.String())
	}
	recForkPromo := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qAutoAI.ID, map[string]any{
		"editMode": "fork_variant", "poolStatus": "verified", "stemLatex": "变式题：求 $x^2=9$ 的根",
	})
	if recForkPromo.Code != http.StatusOK {
		t.Fatalf("clean fork_variant promotion failed: %d %s", recForkPromo.Code, recForkPromo.Body.String())
	}
	forked := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
	}](t, recForkPromo).Question
	if forked.PoolStatus != "verified" || forked.AnswerSource != "teacher" {
		t.Fatalf("clean fork_variant verify should set verified/teacher, got status=%q source=%q", forked.PoolStatus, forked.AnswerSource)
	}

	// 3. POST /api/questions/archive/import MUST clamp AI/warning -> candidate and placeholder/missing-SVG -> incomplete.
	makeArchQ := func(stem, ansSrc, ana, figKind string) map[string]any {
		return map[string]any{
			"poolStatus": "verified", "subject": "数学", "kind": "written", "defaultMaxScore": 5,
			"stemLatex": stem, "answerSource": ansSrc, "analysisLatex": ana,
			"figureKind": figKind, "figureMode": "auto", "optionLayout": "auto",
			"optionsJson": []any{}, "structuredOptions": []any{}, "parts": []any{},
			"knowledgePoints": []any{}, "rubric": []any{},
		}
	}
	manifest := map[string]any{
		"version": 1,
		"questions": []map[string]any{
			makeArchQ("归档AI题", "ai_generated", "", "none"),
			makeArchQ("归档未核AI题", "ai_unverified", "", "none"),
			makeArchQ("归档冲突题", "teacher", "含[冲突待核]", "none"),
			makeArchQ("第 2 题", "teacher", "", "none"),
			makeArchQ("如图求圆半径", "teacher", "", "geometry"),
		},
	}
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	wEntry, err := zw.Create("manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.NewEncoder(wEntry).Encode(manifest); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/questions/archive/import", bytes.NewReader(zipBuf.Bytes()))
	req.Header.Set("Origin", testOrigin)
	req.Header.Set("Content-Type", "application/zip")
	req.AddCookie(&http.Cookie{Name: crypto.SessionCookieName, Value: env.teacher1.Cookie})
	recImp := httptest.NewRecorder()
	env.srv.Handler().ServeHTTP(recImp, req)
	if recImp.Code != http.StatusCreated {
		t.Fatalf("archive import failed: %d %s", recImp.Code, recImp.Body.String())
	}
	imp := decodeJSON[struct {
		QuestionIDs []string `json:"questionIds"`
		Incomplete  int      `json:"incomplete"`
	}](t, recImp)
	if len(imp.QuestionIDs) != 5 || imp.Incomplete != 2 {
		t.Fatalf("unexpected archive import summary: %+v", imp)
	}
	wantStatuses := []string{"candidate", "candidate", "candidate", "incomplete", "incomplete"}
	for i, want := range wantStatuses {
		var got string
		if err := env.pg.Pool.QueryRow(ctx, `SELECT pool_status FROM questions WHERE id=$1`, imp.QuestionIDs[i]).Scan(&got); err != nil || got != want {
			t.Fatalf("archive question[%d] pool_status=%q (err=%v), want %q", i, got, err, want)
		}
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestPoolTeacherOfficialAnswerSourceConflictBlockerAllStatusesPG(t *testing.T) {
	env := setupPGEnv(t)

	// 1. POST /api/questions MUST reject answerSource=teacher|official with placeholder or conflict/sandbox warnings even when poolStatus is candidate/incomplete.
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{"candidate teacher conflict", map[string]any{
			"poolStatus": "candidate", "stemLatex": "求解方程 $2x=6$", "analysisLatex": "解析[多窗口答案冲突待核]", "answerSource": "teacher",
		}},
		{"incomplete official sandbox warning", map[string]any{
			"poolStatus": "incomplete", "stemLatex": "几何证明题", "analysisLatex": "结论[未经数值沙箱验证]", "answerSource": "official",
		}},
		{"candidate teacher placeholder stem", map[string]any{
			"poolStatus": "candidate", "stemLatex": "第 1 题", "answerSource": "teacher",
		}},
		{"candidate official part warning", map[string]any{
			"poolStatus": "candidate", "stemLatex": "已知函数 $f(x)=x^2$", "answerSource": "official",
			"parts": []map[string]any{
				{"id": "p1", "partNo": "(1)", "maxScore": 5, "stemLatex": "求极值", "analysisLatex": "[几何定锚未经数值沙箱验证]"},
			},
		}},
		{"candidate teacher placeholder part stem", map[string]any{
			"poolStatus": "candidate", "stemLatex": "综合题", "answerSource": "teacher",
			"parts": []map[string]any{
				{"id": "p1", "partNo": "(1)", "maxScore": 5, "stemLatex": "(1)"},
			},
		}},
	} {
		if r := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", tc.body); r.Code != http.StatusConflict {
			t.Fatalf("%s: want 409, got %d %s", tc.name, r.Code, r.Body.String())
		}
	}

	// 2. PATCH /api/questions/{id} MUST reject answerSource=teacher|official even when target poolStatus stays candidate/incomplete AND even when liveAnswerSource was already teacher/official!
	rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"poolStatus": "candidate", "stemLatex": "已知 $a+b=5$", "analysisLatex": "正常解析", "answerSource": "teacher",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("seed clean candidate teacher failed: %d %s", rec.Code, rec.Body.String())
	}
	q := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
	}](t, rec).Question

	// Already answer_source='teacher': injecting conflict warning or placeholder stem without re-sending answerSource MUST still 409!
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+q.ID, map[string]any{
		"poolStatus":    "candidate",
		"analysisLatex": "推导[答案冲突待核]",
	}); r.Code != http.StatusConflict {
		t.Fatalf("patch already-teacher candidate with conflict warning must 409, got %d %s", r.Code, r.Body.String())
	}
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+q.ID, map[string]any{
		"poolStatus": "incomplete",
		"stemLatex":  "第 3 题",
	}); r.Code != http.StatusConflict {
		t.Fatalf("patch already-teacher to placeholder stem must 409, got %d %s", r.Code, r.Body.String())
	}
	// Downgrading answerSource away from teacher/official while keeping warning is allowed for draft/AI review work.
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+q.ID, map[string]any{
		"poolStatus":    "candidate",
		"answerSource":  "ai_generated",
		"analysisLatex": "推导[答案冲突待核]",
	}); r.Code != http.StatusOK {
		t.Fatalf("patch downgrading to ai_generated with conflict warning should 200, got %d %s", r.Code, r.Body.String())
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestPoolErrataBlocksScoringContractMutationsOnActiveOrGradedPapersPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"poolStatus":      "verified",
		"subject":         "数学",
		"kind":            "written",
		"defaultMaxScore": 10,
		"stemLatex":       "已知函数 $f(x)=x^2-2x$",
		"answerSource":    "teacher",
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "maxScore": 4, "stemLatex": "求对称轴", "answerLatex": "$x=1$"},
			{"id": "p2", "partNo": "(2)", "maxScore": 6, "stemLatex": "求最小值", "answerLatex": "$-1$"},
		},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create composite question: %d %s", rec.Code, rec.Body.String())
	}
	q := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
	}](t, rec).Question

	paperID, slotIDs := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "期末统考卷", "done", []string{q.ID})
	now := time.Now().UTC().Truncate(time.Millisecond)
	batchID := uuid.NewString()
	subID := uuid.NewString()
	resID := uuid.NewString()
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO batches (id, owner_id, title, paper_id, published, created_at) VALUES ($1, $2, '已发布统考', $3, true, $4)`, []any{batchID, env.teacher1.ID, paperID, now}},
		{`INSERT INTO submissions (id, batch_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, '张三', '[]'::jsonb, 'done', $3, $3)`, []any{subID, batchID, now}},
		{`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '1', 'correct', 10, 10, 'ok', $5)`, []any{resID, subID, slotIDs[0], q.ID, now}},
	} {
		if _, err := env.pg.Pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed graded batch: %v", err)
		}
	}

	// Changing defaultMaxScore or part structure/scores in errata mode MUST 409!
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+q.ID, map[string]any{
		"defaultMaxScore": 12,
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "maxScore": 6, "stemLatex": "求对称轴", "answerLatex": "$x=1$"},
			{"id": "p2", "partNo": "(2)", "maxScore": 6, "stemLatex": "求最小值", "answerLatex": "$-1$"},
		},
	}); r.Code != http.StatusConflict {
		t.Fatalf("errata score mutation on published/graded paper must 409, got %d %s", r.Code, r.Body.String())
	}
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+q.ID, map[string]any{
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "maxScore": 10, "stemLatex": "合并为一问", "answerLatex": "$-1$"},
		},
	}); r.Code != http.StatusConflict {
		t.Fatalf("errata part count mutation on published/graded paper must 409, got %d %s", r.Code, r.Body.String())
	}

	// Pure errata (fixing typo in stem/part stem/analysis while keeping part IDs, partNo, kind, maxScore intact) succeeds (200)!
	if r := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+q.ID, map[string]any{
		"stemLatex":     "已知二次函数 $f(x)=x^2-2x$",
		"analysisLatex": "配方得 $f(x)=(x-1)^2-1$。",
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "maxScore": 4, "stemLatex": "求函数图象对称轴", "answerLatex": "$x=1$"},
			{"id": "p2", "partNo": "(2)", "maxScore": 6, "stemLatex": "求函数最小值", "answerLatex": "$-1$"},
		},
	}); r.Code != http.StatusOK {
		t.Fatalf("pure errata on published/graded paper should 200, got %d %s", r.Code, r.Body.String())
	}
}
