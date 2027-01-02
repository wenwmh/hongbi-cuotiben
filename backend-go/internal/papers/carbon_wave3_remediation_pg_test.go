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

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon15_PaperEditMistakeSyncAuthzGuardsPG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_c15p", "teacher", "StrongPass!1234")
	for _, sid := range []string{"stu-detached", "stu-rebound", "stu-left", "stu-unreturned", "stu-resub", "stu-unpub", "stu-online-ok", "stu-off-hide"} {
		f.seedUser(sid, "u_"+sid, "student", "StrongPass!1234")
	}
	cookie := f.login("teacher_c15p", "StrongPass!1234")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	qOldID := uuid.NewString()
	qTargetID := uuid.NewString()
	f.seedPoolQuestion(qOldID, "t1", "verified", "旧母题原题干", 5)
	f.seedPoolQuestion(qTargetID, "t1", "verified", "目标母题原题干", 5)
	if _, err := f.pg.Pool.Exec(ctx, `UPDATE questions SET answer_source = 'teacher', analysis_latex = '旧解析' WHERE id IN ($1, $2)`, qOldID, qTargetID); err != nil {
		t.Fatal(err)
	}

	asmRec := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
		"title":   "错题同步权限卷",
		"subject": "数学",
		"items":   []map[string]any{{"questionId": qTargetID, "no": "1", "maxScore": 5}},
	}, cookie)
	if asmRec.Code != http.StatusCreated {
		t.Fatalf("assemble failed: %d %s", asmRec.Code, asmRec.Body.String())
	}
	asm := decodeBody[struct {
		Paper     papers.PaperView           `json:"paper"`
		Questions []papers.PaperQuestionView `json:"questions"`
	}](t, asmRec)
	paperID := asm.Paper.ID
	pqID := asm.Questions[0].ID

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := f.pg.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, 't1', '高二一班', '334455', $2)`, clsID, now)
	// Enroll active students; intentionally omit 'stu-left' (ex-class student).
	for _, sid := range []string{"stu-detached", "stu-rebound", "stu-unreturned", "stu-resub", "stu-unpub", "stu-online-ok", "stu-off-hide"} {
		mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1, $2, $3, $4)`, uuid.NewString(), clsID, sid, now)
	}

	// Batches:
	// 1) Offline published + show_answers=true
	bOffPubShow := uuid.NewString()
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, 't1', '离线已发显答', $2, $3, true, true, $4)`, bOffPubShow, clsID, paperID, now)
	// 2) Offline published + show_answers=false
	bOffPubHide := uuid.NewString()
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, 't1', '离线已发隐答', $2, $3, true, false, $4)`, bOffPubHide, clsID, paperID, now)
	// 3) Offline unpublished + show_answers=true
	bOffUnpub := uuid.NewString()
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, 't1', '离线未发', $2, $3, false, true, $4)`, bOffUnpub, clsID, paperID, now)
	// 4) Online assignment batch (published=true, show_answers=true)
	bOnline := uuid.NewString()
	asgnID := uuid.NewString()
	mustExec(`INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, show_answers, created_at) VALUES ($1, 't1', '在线作业批次', $2, $3, true, true, $4)`, bOnline, clsID, paperID, now)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1, 't1', $2, $3, '在线作业', 'closed', $4, $4)`, asgnID, clsID, bOnline, now)

	seedSubResultMistake := func(mID, studentID, batchID, qrQID string, mQID *string) (subID string) {
		t.Helper()
		subID = uuid.NewString()
		qrID := uuid.NewString()
		mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, $3, $3, '[]'::jsonb, 'done', $4, $4)`, subID, batchID, studentID, now)
		mustExec(`INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '1', 'wrong', 0, 5, 'ok', $5)`, qrID, subID, pqID, qrQID, now)
		mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, '错题', 'OLD_STEM', 'OLD_ANA', $6, $6)`, mID, studentID, qrID, pqID, mQID, now)
		return subID
	}

	mTeacher := uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, 't1', $2, $3, '师错题', 'OLD_STEM', 'OLD_ANA', $4, $4)`, mTeacher, pqID, qTargetID, now)

	// (1) Detached student mistake (question_result_id IS NULL)
	mDetached := uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, title, stem_latex, analysis_latex, created_at, updated_at) VALUES ($1, 'stu-detached', NULL, $2, $3, '脱钩错题', 'OLD_STEM', 'OLD_ANA', $4, $4)`, mDetached, pqID, qTargetID, now)

	// (2) Historical rebound mistake: qr.question_id = qOldID != qTargetID, linked via paper_question_id
	mRebound := uuid.NewString()
	seedSubResultMistake(mRebound, "stu-rebound", bOffPubShow, qOldID, &qTargetID)

	// (3) Ex-class student (not in memberships)
	mLeft := uuid.NewString()
	seedSubResultMistake(mLeft, "stu-left", bOffPubShow, qTargetID, &qTargetID)

	// (4a) Online assignment: state = 'graded' (not returned)
	mUnret := uuid.NewString()
	subUnret := seedSubResultMistake(mUnret, "stu-unreturned", bOnline, qTargetID, &qTargetID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, updated_at) VALUES ($1, $2, 'stu-unreturned', $3, 'graded', $4, $4)`, uuid.NewString(), asgnID, subUnret, now)

	// (4b) Online assignment: state = 'returned' BUT submission_id points to a NEWER resubmission != old sub
	mResub := uuid.NewString()
	_ = seedSubResultMistake(mResub, "stu-resub", bOnline, qTargetID, &qTargetID)
	subNewer := uuid.NewString()
	mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 'stu-resub', 'stu-resub-v2', '[]'::jsonb, 'done', $3, $3)`, subNewer, bOnline, now)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES ($1, $2, 'stu-resub', $3, 'returned', $4, $4, $4)`, uuid.NewString(), asgnID, subNewer, now)

	// (4c) Offline unpublished batch
	mUnpub := uuid.NewString()
	seedSubResultMistake(mUnpub, "stu-unpub", bOffUnpub, qTargetID, &qTargetID)

	// (4d) Online returned + matching submission_id + in class + show_answers=true -> MUST sync stem + analysis!
	mOnlineOK := uuid.NewString()
	subOK := seedSubResultMistake(mOnlineOK, "stu-online-ok", bOnline, qTargetID, &qTargetID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, state, submitted_at, returned_at, updated_at) VALUES ($1, $2, 'stu-online-ok', $3, 'returned', $4, $4, $4)`, uuid.NewString(), asgnID, subOK, now)

	// (4e) Offline published + in class + show_answers=false -> MUST sync stem, keep analysis empty!
	mOffHide := uuid.NewString()
	seedSubResultMistake(mOffHide, "stu-off-hide", bOffPubHide, qTargetID, &qTargetID)

	// Perform pure content errata (stem + analysis) via PATCH /papers/{id}/questions/{qid}
	rec := f.doJSON(http.MethodPatch, "/papers/"+paperID+"/questions/"+pqID, map[string]any{
		"stemLatex":     "NEW_STEM_CONTENT",
		"analysisLatex": "NEW_VERIFIED_ANALYSIS",
	}, cookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("paper question errata failed: %d %s", rec.Code, rec.Body.String())
	}

	assertMistake := func(label, id, wantStem, wantAna string) {
		t.Helper()
		var gotStem, gotAna string
		if err := f.pg.Pool.QueryRow(ctx, `SELECT stem_latex, analysis_latex FROM mistakes WHERE id = $1`, id).Scan(&gotStem, &gotAna); err != nil {
			t.Fatalf("query mistake %s: %v", label, err)
		}
		if gotStem != wantStem || gotAna != wantAna {
			t.Fatalf("%s mismatch: got stem=%q ana=%q, want stem=%q ana=%q", label, gotStem, gotAna, wantStem, wantAna)
		}
	}

	assertMistake("teacher own", mTeacher, "NEW_STEM_CONTENT", "NEW_VERIFIED_ANALYSIS")
	assertMistake("detached student", mDetached, "OLD_STEM", "OLD_ANA")
	assertMistake("rebound historical student", mRebound, "OLD_STEM", "OLD_ANA")
	assertMistake("ex-class student", mLeft, "OLD_STEM", "OLD_ANA")
	assertMistake("online unreturned student", mUnret, "OLD_STEM", "OLD_ANA")
	assertMistake("online resubmitted student", mResub, "OLD_STEM", "OLD_ANA")
	assertMistake("offline unpublished student", mUnpub, "OLD_STEM", "OLD_ANA")
	assertMistake("online returned show_answers=true", mOnlineOK, "NEW_STEM_CONTENT", "NEW_VERIFIED_ANALYSIS")
	assertMistake("offline published show_answers=false", mOffHide, "NEW_STEM_CONTENT", "")
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon22_SplitQuestionScoringAndMistakeHistory409PG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_c22", "teacher", "StrongPass!1234")
	f.seedUser("s1", "student_c22", "student", "StrongPass!1234")
	cookie := f.login("teacher_c22", "StrongPass!1234")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	clsID := uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, 't1', '初三二班', '778899', $2)`, clsID, now); err != nil {
		t.Fatal(err)
	}

	makeTwoSlotPaper := func(prefix string) (pid string, pq1, pq2 papers.PaperQuestionView, q1ID, q2ID string) {
		t.Helper()
		q1ID, q2ID = uuid.NewString(), uuid.NewString()
		f.seedPoolQuestion(q1ID, "t1", "verified", prefix+"大题1", 10)
		f.seedPoolQuestion(q2ID, "t1", "verified", prefix+"大题2", 10)
		rec := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
			"title":   prefix + "测试卷",
			"subject": "数学",
			"items": []map[string]any{
				{"questionId": q1ID, "no": "1", "maxScore": 10},
				{"questionId": q2ID, "no": "2", "maxScore": 10},
			},
		}, cookie)
		if rec.Code != http.StatusCreated {
			t.Fatalf("assemble %s: %d %s", prefix, rec.Code, rec.Body.String())
		}
		out := decodeBody[struct {
			Paper     papers.PaperView           `json:"paper"`
			Questions []papers.PaperQuestionView `json:"questions"`
		}](t, rec)
		return out.Paper.ID, out.Questions[0], out.Questions[1], q1ID, q2ID
	}

	splitPayload := map[string]any{
		"parts": []map[string]any{
			{"no": "1(1)", "maxScore": 4, "stemLatex": "子题1"},
			{"no": "1(2)", "maxScore": 6, "stemLatex": "子题2"},
		},
	}

	assertSplit409 := func(label, pid, pqID string) {
		t.Helper()
		for _, path := range []string{
			"/papers/" + pid + "/questions/" + pqID + "/split",
			"/paper-questions/" + pqID + "/split",
		} {
			r := f.doJSON(http.MethodPost, path, splitPayload, cookie)
			if r.Code != http.StatusConflict {
				t.Fatalf("%s (%s): want 409 Conflict, got %d %s", label, path, r.Code, r.Body.String())
			}
		}
	}

	// 1. Target slot has question_results -> 409
	pid1, pq1a, _, q1a, _ := makeTwoSlotPaper("目标槽位有批改")
	bFree, subFree := uuid.NewString(), uuid.NewString()
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, published, created_at) VALUES ($1, 't1', '自由批次', $2, false, $3)`, bFree, clsID, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 's1', 's1', '[]'::jsonb, 'done', $3, $3)`, subFree, bFree, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '1', 'wrong', 0, 10, 'ok', $5)`, uuid.NewString(), subFree, pq1a.ID, q1a, now)
	assertSplit409("target slot question_results", pid1, pq1a.ID)

	// 2. Sibling slot on same paper has question_results (splitting slot 1 would shift slot 2's order_index!) -> 409
	pid2, pq2a, pq2b, _, q2b := makeTwoSlotPaper("同卷邻题有批改")
	sub2 := uuid.NewString()
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 's1', 's1-2', '[]'::jsonb, 'done', $3, $3)`, sub2, bFree, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 1, '2', 'correct', 10, 10, 'ok', $5)`, uuid.NewString(), sub2, pq2b.ID, q2b, now)
	assertSplit409("sibling slot question_results", pid2, pq2a.ID)

	// 3. Target slot has mistake -> 409
	pid3, pq3a, _, q3a, _ := makeTwoSlotPaper("槽位有错题")
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, created_at, updated_at) VALUES ($1, 't1', $2, $3, '槽位错题', '题干', $4, $4)`, uuid.NewString(), pq3a.ID, q3a, now)
	assertSplit409("slot mistake history", pid3, pq3a.ID)

	// 4. Target questionId has standalone mistake (paper_question_id IS NULL) -> 409
	pid4, pq4a, _, q4a, _ := makeTwoSlotPaper("母题有独立错题")
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, question_id, title, stem_latex, created_at, updated_at) VALUES ($1, 't1', $2, '独立错题', '题干', $3, $3)`, uuid.NewString(), q4a, now)
	assertSplit409("question_id mistake history", pid4, pq4a.ID)

	// 5. Unpublished batch with closed assignment + returned assignment_submission -> 409
	pid5, pq5a, _, _, _ := makeTwoSlotPaper("在线已发还")
	b5, a5 := uuid.NewString(), uuid.NewString()
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, created_at) VALUES ($1, 't1', '在线批次', $2, $3, false, $4)`, b5, clsID, pid5, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1, 't1', $2, $3, '作业', 'closed', $4, $4)`, a5, clsID, b5, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, state, submitted_at, updated_at) VALUES ($1, $2, 's1', 'returned', $3, $3)`, uuid.NewString(), a5, now)
	assertSplit409("returned assignment_submission", pid5, pq5a.ID)

	// 6. Clean idle paper -> 200 OK
	pidClean, pqClean, _, _, _ := makeTwoSlotPaper("洁净可拆卷")
	recOK := f.doJSON(http.MethodPost, "/papers/"+pidClean+"/questions/"+pqClean.ID+"/split", splitPayload, cookie)
	if recOK.Code != http.StatusOK {
		t.Fatalf("clean split want 200, got %d %s", recOK.Code, recOK.Body.String())
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon23_AddQuestionModeAAndModeBHistory409PG(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_c23", "teacher", "StrongPass!1234")
	f.seedUser("s1", "student_c23", "student", "StrongPass!1234")
	cookie := f.login("teacher_c23", "StrongPass!1234")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)

	clsID := uuid.NewString()
	if _, err := f.pg.Pool.Exec(ctx, `INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1, 't1', '高三一班', '556677', $2)`, clsID, now); err != nil {
		t.Fatal(err)
	}

	// Create a verified pool question via HTTP to get a valid questionVersion for Mode A.
	recPool := f.doJSON(http.MethodPost, "/questions", map[string]any{
		"poolStatus": "verified", "subject": "数学", "kind": "written",
		"defaultMaxScore": 5, "stemLatex": "待引用题库题：求 $2+3$", "answerLatex": "5", "answerSource": "teacher",
	}, cookie)
	if recPool.Code != http.StatusCreated {
		t.Fatalf("create pool q: %d %s", recPool.Code, recPool.Body.String())
	}
	poolCreated := decodeBody[struct {
		Question        pool.PoolQuestionView `json:"question"`
		QuestionVersion string                `json:"questionVersion"`
	}](t, recPool)

	makePaper := func(name string) (pid, slotID, qID string) {
		t.Helper()
		qID = uuid.NewString()
		f.seedPoolQuestion(qID, "t1", "verified", name+"初始题", 5)
		rec := f.doJSON(http.MethodPost, "/papers/assemble", map[string]any{
			"title":   name,
			"subject": "数学",
			"items":   []map[string]any{{"questionId": qID, "no": "2", "maxScore": 5}},
		}, cookie)
		if rec.Code != http.StatusCreated {
			t.Fatalf("assemble %s: %d %s", name, rec.Code, rec.Body.String())
		}
		out := decodeBody[struct {
			Paper     papers.PaperView           `json:"paper"`
			Questions []papers.PaperQuestionView `json:"questions"`
		}](t, rec)
		return out.Paper.ID, out.Questions[0].ID, qID
	}

	modeABody := map[string]any{
		"questionId":      poolCreated.Question.ID,
		"questionVersion": poolCreated.QuestionVersion,
		"no":              "1",
		"maxScore":        5,
	}
	modeBBody := map[string]any{
		"no":           "1",
		"kind":         "written",
		"maxScore":     5,
		"stemLatex":    "新增直建题：求解 $x+5=9$",
		"answerLatex":  "4",
		"answerSource": "teacher",
	}

	assertBothModes409 := func(label, pid string) {
		t.Helper()
		for mode, body := range map[string]map[string]any{"ModeA-Ref": modeABody, "ModeB-Direct": modeBBody} {
			r := f.doJSON(http.MethodPost, "/papers/"+pid+"/questions", body, cookie)
			if r.Code != http.StatusConflict {
				t.Fatalf("%s (%s): want 409 Conflict, got %d %s", label, mode, r.Code, r.Body.String())
			}
		}
		var itemCnt int
		_ = f.pg.Pool.QueryRow(ctx, `SELECT count(*) FROM paper_items WHERE paper_id = $1`, pid).Scan(&itemCnt)
		if itemCnt != 1 {
			t.Fatalf("%s: expected 1 untouched paper_item, got %d", label, itemCnt)
		}
	}

	// 1. Published batch -> 409
	pPub, _, _ := makePaper("已发布卷")
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, created_at) VALUES ($1, 't1', '已发批次', $2, $3, true, $4)`, uuid.NewString(), clsID, pPub, now)
	assertBothModes409("published batch", pPub)

	// 2. Open online assignment -> 409
	pOpen, _, _ := makePaper("收交中作业卷")
	bOpen := uuid.NewString()
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, created_at) VALUES ($1, 't1', '在线批次', $2, $3, false, $4)`, bOpen, clsID, pOpen, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1, 't1', $2, $3, '开放作业', 'open', $4, $4)`, uuid.NewString(), clsID, bOpen, now)
	assertBothModes409("open assignment", pOpen)

	// 3. Closed online assignment with graded/returned assignment_submissions -> 409
	pAsgnHist, _, _ := makePaper("已发还作业卷")
	bAH, aAH := uuid.NewString(), uuid.NewString()
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, created_at) VALUES ($1, 't1', '闭环批次', $2, $3, false, $4)`, bAH, clsID, pAsgnHist, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1, 't1', $2, $3, '已闭合作业', 'closed', $4, $4)`, aAH, clsID, bAH, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO assignment_submissions (id, assignment_id, student_id, state, submitted_at, updated_at) VALUES ($1, $2, 's1', 'returned', $3, $3)`, uuid.NewString(), aAH, now)
	assertBothModes409("returned assignment_submission", pAsgnHist)

	// 4. Unpublished batch with done submission -> 409
	pDoneSub, _, _ := makePaper("已批完批次卷")
	bDS := uuid.NewString()
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, paper_id, published, created_at) VALUES ($1, 't1', '批完未发', $2, $3, false, $4)`, bDS, clsID, pDoneSub, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 's1', '甲', '[]'::jsonb, 'done', $3, $3)`, uuid.NewString(), bDS, now)
	assertBothModes409("done submission on unpublished batch", pDoneSub)

	// 5. Paper slot referenced by question_results -> 409
	pQR, slotQR, qQR := makePaper("有批改结果卷")
	bDet, subDet := uuid.NewString(), uuid.NewString()
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO batches (id, owner_id, title, class_id, published, created_at) VALUES ($1, 't1', '脱钩批次', $2, false, $3)`, bDet, clsID, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO submissions (id, batch_id, student_id, label, source_files, status, created_at, updated_at) VALUES ($1, $2, 's1', '乙', '[]'::jsonb, 'done', $3, $3)`, subDet, bDet, now)
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, paper_item_id, paper_question_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, $3, $4, 0, '2', 'wrong', 0, 5, 'ok', $5)`, uuid.NewString(), subDet, slotQR, qQR, now)
	assertBothModes409("slot question_results", pQR)

	// 6. Paper slot referenced by mistakes -> 409
	pMis, slotMis, qMis := makePaper("有错题历史卷")
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO mistakes (id, owner_id, paper_question_id, question_id, title, stem_latex, created_at, updated_at) VALUES ($1, 't1', $2, $3, '槽位错题', '题干', $4, $4)`, uuid.NewString(), slotMis, qMis, now)
	assertBothModes409("slot mistakes", pMis)

	// 7. Clean idle paper MUST still allow BOTH Mode A (even referencing a pool question graded on another paper!) and Mode B -> 201 Created!
	_, _ = f.pg.Pool.Exec(ctx, `INSERT INTO question_results (id, submission_id, question_id, order_index, question_no, verdict, score, max_score, status, updated_at) VALUES ($1, $2, $3, 9, '99', 'correct', 5, 5, 'ok', $4)`, uuid.NewString(), subDet, poolCreated.Question.ID, now)
	pClean, _, _ := makePaper("洁净可加题卷")
	if r := f.doJSON(http.MethodPost, "/papers/"+pClean+"/questions", modeABody, cookie); r.Code != http.StatusCreated {
		t.Fatalf("clean paper Mode A want 201, got %d %s", r.Code, r.Body.String())
	}
	if r := f.doJSON(http.MethodPost, "/papers/"+pClean+"/questions", map[string]any{
		"no": "3", "kind": "written", "maxScore": 5, "stemLatex": "新增第3题", "answerLatex": "3", "answerSource": "teacher",
	}, cookie); r.Code != http.StatusCreated {
		t.Fatalf("clean paper Mode B want 201, got %d %s", r.Code, r.Body.String())
	}
}
