package pool_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pool"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon15_PoolErrataMistakeSyncAuthzGuardsPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := env.pg.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	// Create target & old verified questions
	createVerified := func(stem string) pool.PoolQuestionView {
		t.Helper()
		rec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
			"poolStatus": "verified", "subject": "数学", "kind": "written",
			"stemLatex": stem, "answerLatex": "1", "analysisLatex": "旧解析", "answerSource": "teacher",
		})
		if rec.Code != http.StatusCreated {
			t.Fatalf("create q: %d %s", rec.Code, rec.Body.String())
		}
		return decodeJSON[struct {
			Question pool.PoolQuestionView `json:"question"`
		}](t, rec).Question
	}
	qOld := createVerified("旧题库母题")
	qTarget := createVerified("目标题库母题")

	paperID, slots := seedPaperWithSlots(t, env.pg.Pool, env.teacher1.ID, "题库勘误联动卷", "done", []string{qTarget.ID})
	pqID := slots[0]

	studentIDs := map[string]string{}
	for _, name := range []string{"detached", "rebound", "left", "unreturned", "resub", "unpub", "online_ok", "off_hide"} {
		uid := uuid.NewString()
		mustExec(`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at) VALUES ($1, $2, 'student', 'hash', 1, false, '{}'::jsonb, $3)`, uid, "c15pool_"+name, now)
		studentIDs[name] = uid
	}

	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, $2, '高一二班', '445566', $3)`, clsID, env.teacher1.ID, now)
	for name, uid := range studentIDs {
		if name == "left" {
			continue
		}
		mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1, $2, $3, $4)`, uuid.NewString(), clsID, uid, now)
	}

	bOffPubShow := uuid.NewString()
	bOffPubHide := uuid.NewString()
	bOffUnpub := uuid.NewString()
	bOnline := uuid.NewString()
	asgnID := uuid.NewString()
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '离线显答', $3, $4, true, true, $5)`, bOffPubShow, env.teacher1.ID, clsID, paperID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '离线隐答', $3, $4, true, false, $5)`, bOffPubHide, env.teacher1.ID, clsID, paperID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '离线未发', $3, $4, false, true, $5)`, bOffUnpub, env.teacher1.ID, clsID, paperID, now)
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, $2, '在线作业', $3, $4, true, true, $5)`, bOnline, env.teacher1.ID, clsID, paperID, now)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1, $2, $3, $4, '在线作业', 'closed', $5, $5)`, asgnID, env.teacher1.ID, clsID, bOnline, now)

	seedStuMistake := func(mID, stuID, batchID, qrQID string) (subID string) {
		t.Helper()
		subID = uuid.NewString()
		qrID := uuid.NewString()
		mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, $3, 'stu', '[]'::jsonb, 'done', $4, $4)`, subID, batchID, stuID, now)
		mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '1', 'wrong', 0, 5, 'ok', $5)`, qrID, subID, pqID, qrQID, now)
		mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, '生错题', 'OLD_STEM', 'OLD_ANA', $6, $6)`, mID, stuID, qrID, pqID, qTarget.ID, now)
		return subID
	}

	mTeacher := uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, $2, $3, $4, '师错题', 'OLD_STEM', 'OLD_ANA', $5, $5)`, mTeacher, env.teacher1.ID, pqID, qTarget.ID, now)

	mDetached := uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, $2, NULL, $3, $4, '脱钩错题', 'OLD_STEM', 'OLD_ANA', $5, $5)`, mDetached, studentIDs["detached"], pqID, qTarget.ID, now)

	mRebound := uuid.NewString()
	seedStuMistake(mRebound, studentIDs["rebound"], bOffPubShow, qOld.ID)

	mLeft := uuid.NewString()
	seedStuMistake(mLeft, studentIDs["left"], bOffPubShow, qTarget.ID)

	mUnret := uuid.NewString()
	subUnret := seedStuMistake(mUnret, studentIDs["unreturned"], bOnline, qTarget.ID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES ($1, $2, $3, $4, 'graded', $5, $5)`, uuid.NewString(), asgnID, studentIDs["unreturned"], subUnret, now)

	mResub := uuid.NewString()
	_ = seedStuMistake(mResub, studentIDs["resub"], bOnline, qTarget.ID)
	subNew := uuid.NewString()
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, $3, 'stu-v2', '[]'::jsonb, 'done', $4, $4)`, subNew, bOnline, studentIDs["resub"], now)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES ($1, $2, $3, $4, 'returned', $5, $5, $5)`, uuid.NewString(), asgnID, studentIDs["resub"], subNew, now)

	mUnpub := uuid.NewString()
	seedStuMistake(mUnpub, studentIDs["unpub"], bOffUnpub, qTarget.ID)

	mOnlineOK := uuid.NewString()
	subOK := seedStuMistake(mOnlineOK, studentIDs["online_ok"], bOnline, qTarget.ID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES ($1, $2, $3, $4, 'returned', $5, $5, $5)`, uuid.NewString(), asgnID, studentIDs["online_ok"], subOK, now)

	mOffHide := uuid.NewString()
	seedStuMistake(mOffHide, studentIDs["off_hide"], bOffPubHide, qTarget.ID)

	rec := env.do(env.teacher1.Cookie, http.MethodPatch, "/api/questions/"+qTarget.ID, map[string]any{
		"editMode":      "errata",
		"stemLatex":     "POOL_ERRATA_NEW_STEM",
		"analysisLatex": "POOL_ERRATA_NEW_ANA",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("pool errata failed: %d %s", rec.Code, rec.Body.String())
	}

	assertRow := func(label, id, wantStem, wantAna string) {
		t.Helper()
		var gotStem, gotAna string
		if err := env.pg.Pool.QueryRow(ctx, `SELECT stem_latex, analysis_latex FROM mistakes WHERE id = $1`, id).Scan(&gotStem, &gotAna); err != nil {
			t.Fatalf("query %s: %v", label, err)
		}
		if gotStem != wantStem || gotAna != wantAna {
			t.Fatalf("%s mismatch: got stem=%q ana=%q, want stem=%q ana=%q", label, gotStem, gotAna, wantStem, wantAna)
		}
	}

	assertRow("teacher own", mTeacher, "POOL_ERRATA_NEW_STEM", "POOL_ERRATA_NEW_ANA")
	assertRow("detached student", mDetached, "OLD_STEM", "OLD_ANA")
	assertRow("rebound historical student", mRebound, "OLD_STEM", "OLD_ANA")
	assertRow("ex-class student", mLeft, "OLD_STEM", "OLD_ANA")
	assertRow("online unreturned", mUnret, "OLD_STEM", "OLD_ANA")
	assertRow("online resubmitted", mResub, "OLD_STEM", "OLD_ANA")
	assertRow("offline unpublished", mUnpub, "OLD_STEM", "OLD_ANA")
	assertRow("online returned show_answers=true", mOnlineOK, "POOL_ERRATA_NEW_STEM", "POOL_ERRATA_NEW_ANA")
	assertRow("offline published show_answers=false", mOffHide, "POOL_ERRATA_NEW_STEM", "")
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon33b_PoolCreateOptionFigureImagesPG(t *testing.T) {
	env := setupPGEnv(t)
	ctx := context.Background()

	pngA := makeTestPNGBase64(t, 10)
	pngB := makeTestPNGBase64(t, 20)
	pngC := makeTestPNGBase64(t, 30)
	pngD := makeTestPNGBase64(t, 40)

	// 1. Map format (data URL + raw base64) for 4-panel graphic choice question
	recMap := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"subject":      "物理",
		"kind":         "choice",
		"figureKind":   "illustration",
		"stemLatex":    "观察下列四幅实验示意图，正确的是",
		"answerLatex":  "B",
		"answerSource": "teacher",
		"optionFigureImages": map[string]any{
			"A": "data:image/png;base64," + pngA,
			"B": pngB,
			"C": "data:image/png;base64," + pngC,
			"D": pngD,
		},
		"deduplicate": true,
	})
	if recMap.Code != http.StatusCreated {
		t.Fatalf("map optionFigureImages create failed: %d %s", recMap.Code, recMap.Body.String())
	}
	resMap := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
		Reused   bool                  `json:"reused"`
	}](t, recMap)
	if resMap.Reused || resMap.Question.PoolStatus != "verified" {
		t.Fatalf("expected new verified question, got reused=%v status=%q", resMap.Reused, resMap.Question.PoolStatus)
	}
	if len(resMap.Question.StructuredOptions) != 4 {
		t.Fatalf("expected 4 structuredOptions, got %+v", resMap.Question.StructuredOptions)
	}
	for idx, wantKey := range []string{"A", "B", "C", "D"} {
		opt := resMap.Question.StructuredOptions[idx]
		if opt.Key != wantKey || opt.FigureImageKey == nil || !strings.Contains(*opt.FigureImageKey, "/figures/opt-"+wantKey+"-") {
			t.Fatalf("option %s missing expected figureImageKey: %+v", wantKey, opt)
		}
		if raw, err := env.store.Get(ctx, *opt.FigureImageKey, 1024*1024); err != nil || len(raw) == 0 {
			t.Fatalf("option %s image missing from storage (%s): %v", wantKey, *opt.FigureImageKey, err)
		}
	}

	// Re-submitting identical 4-panel question with deduplicate=true MUST reuse!
	recDup := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"subject":      "物理",
		"kind":         "choice",
		"figureKind":   "illustration",
		"stemLatex":    "观察下列四幅实验示意图，正确的是",
		"answerLatex":  "B",
		"answerSource": "teacher",
		"optionFigureImages": map[string]any{
			"A": pngA,
			"B": pngB,
			"C": pngC,
			"D": pngD,
		},
		"deduplicate": true,
	})
	if recDup.Code != http.StatusOK {
		t.Fatalf("duplicate optionFigureImages create want 200, got %d %s", recDup.Code, recDup.Body.String())
	}
	resDup := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
		Reused   bool                  `json:"reused"`
	}](t, recDup)
	if !resDup.Reused || resDup.Question.ID != resMap.Question.ID {
		t.Fatalf("expected dedup reuse of %s, got reused=%v id=%s", resMap.Question.ID, resDup.Reused, resDup.Question.ID)
	}

	// 2. Array format (aligned with papers/question_add.go) + optionsJson + ai_generated -> candidate
	recArr := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"subject":      "生物",
		"kind":         "choice",
		"figureKind":   "illustration",
		"stemLatex":    "下列细胞切片图对应正确的是",
		"optionsJson":  []string{"A. 切片甲", "B. 切片乙"},
		"answerLatex":  "A",
		"answerSource": "ai_generated",
		"optionFigureImages": []map[string]any{
			{"optionKey": "A", "mime": "image/png", "data": pngA},
			{"optionKey": "B", "mime": "image/png", "data": pngB},
		},
	})
	if recArr.Code != http.StatusCreated {
		t.Fatalf("array optionFigureImages create failed: %d %s", recArr.Code, recArr.Body.String())
	}
	resArr := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
	}](t, recArr)
	if resArr.Question.PoolStatus != "candidate" || len(resArr.Question.StructuredOptions) != 2 ||
		resArr.Question.StructuredOptions[0].FigureImageKey == nil || resArr.Question.StructuredOptions[1].FigureImageKey == nil {
		t.Fatalf("unexpected array optionFigureImages result: %+v", resArr.Question)
	}

	// 3. Vector-only figureKind + optionFigureImages bitmap -> 400 Bad Request
	recVec := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"subject":            "数学",
		"kind":               "choice",
		"figureKind":         "geometry",
		"stemLatex":          "下列几何图正确的是",
		"optionFigureImages": map[string]any{"A": pngA, "B": pngB},
	})
	if recVec.Code != http.StatusBadRequest {
		t.Fatalf("vector figureKind with optionFigureImages want 400, got %d %s", recVec.Code, recVec.Body.String())
	}

	// 4. Composite question with non-vector top-level optionFigureImages + vector part missing SVG obeys verify_gate.go!
	recComp409 := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"poolStatus":   "verified",
		"subject":      "物理",
		"kind":         "choice",
		"figureKind":   "illustration",
		"stemLatex":    "综合实验题",
		"answerSource": "teacher",
		"optionFigureImages": map[string]any{
			"A": pngA,
		},
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "kind": "written", "maxScore": 5, "stemLatex": "画出电路图", "figureKind": "circuit"},
		},
	})
	if recComp409.Code != http.StatusConflict {
		t.Fatalf("explicit verified with missing part vector SVG want 409, got %d %s", recComp409.Code, recComp409.Body.String())
	}
	recCompInc := env.do(env.teacher1.Cookie, http.MethodPost, "/api/questions", map[string]any{
		"subject":      "物理",
		"kind":         "choice",
		"figureKind":   "illustration",
		"stemLatex":    "综合实验题（省略状态自动降级）",
		"answerSource": "teacher",
		"optionFigureImages": map[string]any{
			"A": pngA,
		},
		"parts": []map[string]any{
			{"id": "p1", "partNo": "(1)", "kind": "written", "maxScore": 5, "stemLatex": "画出电路图", "figureKind": "circuit"},
		},
	})
	if recCompInc.Code != http.StatusCreated {
		t.Fatalf("omitted status with missing part vector SVG want 201 incomplete, got %d %s", recCompInc.Code, recCompInc.Body.String())
	}
	resCompInc := decodeJSON[struct {
		Question pool.PoolQuestionView `json:"question"`
	}](t, recCompInc)
	if resCompInc.Question.PoolStatus != "incomplete" {
		t.Fatalf("expected poolStatus=incomplete, got %q", resCompInc.Question.PoolStatus)
	}
}
