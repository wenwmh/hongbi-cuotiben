package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon_AnalysisSuppression_MultiModuleLinkSplitMerge_And_StatsSettledPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_carbon_1", "teacher")
	stuID, _ := env.createUserSession("s_carbon_1", "student")
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}

	// --- Fix 1 (0024-P0-1c): candidate+none, top-level conflict tag, and parts[*].analysisLatex sandbox warning all suppress mistakes.analysis_latex ---
	pWarn := uuid.NewString()
	qCandNone, qTopConflict, qPartSandbox, qClean := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	pi1, pi2, pi3, pi4 := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'解析压制测试卷','数学','[{"key":"w.pdf","name":"w.pdf","mime":"application/pdf","bytes":10}]'::jsonb,'[]'::jsonb,1,'done','library',now(),now())`, pWarn, teacherID)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, parts, answer_latex, analysis_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ($1,$5,'candidate','数学','written',5,'题1','[]'::jsonb,'1','SECRET_CAND_NONE','none','fp-c1',now(),now()),
		       ($2,$5,'verified','数学','written',5,'题2','[]'::jsonb,'2','推导[答案冲突待核]SECRET_CONFLICT','official','fp-c2',now(),now()),
		       ($3,$5,'verified','数学','written',5,'题3','[{"id":"p1","partNo":"(1)","stemLatex":"s","analysisLatex":"[几何定锚未经数值沙箱验证]SECRET_PART"}]'::jsonb,'3','CLEAN_TOP_WITH_BAD_PART','official','fp-c3',now(),now()),
		       ($4,$5,'verified','数学','written',5,'题4','[]'::jsonb,'4','VISIBLE_OFFICIAL_ANALYSIS','official','fp-c4',now(),now())`,
		qCandNone, qTopConflict, qPartSandbox, qClean, teacherID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$5,$6,$9,0,'1',5,now(),now()),
		       ($2,$5,$7,$9,1,'2',5,now(),now()),
		       ($3,$5,$8,$9,2,'3',5,now(),now()),
		       ($4,$5,$10,$9,3,'4',5,now(),now())`,
		pi1, pi2, pi3, pi4, pWarn, qCandNone, qTopConflict, qPartSandbox, teacherID, qClean)

	bWarn := env.seedBatch(teacherID, "压制解析批次", &pWarn)
	subWarn := env.seedSubmission(bWarn, "学生W", "done", 1, nil)
	rW1 := env.seedResult(subWarn, "1", 0, ptrF(0), 5, "wrong", "ok")
	rW2 := env.seedResult(subWarn, "2", 1, ptrF(0), 5, "wrong", "ok")
	rW3 := env.seedResult(subWarn, "3", 2, ptrF(0), 5, "wrong", "ok")
	rW4 := env.seedResult(subWarn, "4", 3, ptrF(0), 5, "wrong", "ok")
	for _, pair := range [][3]string{{rW1, pi1, qCandNone}, {rW2, pi2, qTopConflict}, {rW3, pi3, qPartSandbox}, {rW4, pi4, qClean}} {
		mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, pair[0], pair[1], pair[2])
	}
	if rr := env.doJSON(http.MethodPost, "/api/batches/"+bWarn+"/link-paper", tCookie, map[string]any{"paperId": pWarn}); rr.Code != http.StatusOK {
		t.Fatalf("link-paper pWarn: %d %s", rr.Code, rr.Body.String())
	}
	for _, tc := range []struct {
		rid  string
		want string
	}{
		{rW1, ""},
		{rW2, ""},
		{rW3, ""},
		{rW4, "VISIBLE_OFFICIAL_ANALYSIS"},
	} {
		var anal string
		if err := env.pool.QueryRow(ctx, `SELECT analysis_latex FROM mistakes WHERE owner_id=$1 AND question_result_id=$2`, teacherID, tc.rid).Scan(&anal); err != nil {
			t.Fatalf("query mistake %s: %v", tc.rid, err)
		}
		if anal != tc.want {
			t.Fatalf("0024-P0-1c: result %s analysis_latex=%q, want %q", tc.rid, anal, tc.want)
		}
	}

	// --- Fix 2 (0024-P0-2c): Multi-module link-paper (M2-1 + sequential dup "1.") & split/merge slot disambiguation ---
	pMod := uuid.NewString()
	qM1, qM2, qM3 := uuid.NewString(), uuid.NewString(), uuid.NewString()
	piM1, piM2, piM3 := "c-pi-m1-"+uuid.NewString()[:6], "c-pi-m2-"+uuid.NewString()[:6], "c-pi-2-"+uuid.NewString()[:6]
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'多模块映射卷','数学','[{"key":"m.pdf","name":"m.pdf","mime":"application/pdf","bytes":10}]'::jsonb,'[]'::jsonb,1,'done','library',now(),now())`, pMod, teacherID)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, answer_source, content_fingerprint, created_at, updated_at)
		VALUES ($1,$4,'verified','数学','fill',3,'模块一第1题','A','official','fp-cm1',now(),now()),
		       ($2,$4,'verified','数学','written',7,'模块二第1题','B','official','fp-cm2',now(),now()),
		       ($3,$4,'verified','数学','written',10,'第2题','C','official','fp-cm3',now(),now())`, qM1, qM2, qM3, teacherID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$4,$5,$7,0,'1.',3,now(),now()),
		       ($2,$4,$6,$7,1,'1.',7,now(),now()),
		       ($3,$4,$8,$7,2,'2.',10,now(),now())`, piM1, piM2, piM3, pMod, qM1, qM2, teacherID, qM3)

	bLink := env.seedBatch(teacherID, "多模块关联批次", nil)
	subSeq := env.seedSubmission(bLink, "顺序重号卷", "done", 1, nil)
	rSeq1 := env.seedResult(subSeq, "1.", 0, ptrF(3), 3, "correct", "ok")
	rSeq2 := env.seedResult(subSeq, "第1题", 1, ptrF(7), 7, "correct", "ok")
	subPref := env.seedSubmission(bLink, "M2前缀卷", "done", 1, nil)
	rPref1 := env.seedResult(subPref, "1.", 0, ptrF(3), 3, "correct", "ok")
	rPref2 := env.seedResult(subPref, "M2-1", 1, ptrF(5), 7, "partial", "ok")
	rPref3 := env.seedResult(subPref, "2.", 2, ptrF(10), 10, "correct", "ok")

	if rr := env.doJSON(http.MethodPost, "/api/batches/"+bLink+"/link-paper", tCookie, map[string]any{"paperId": pMod}); rr.Code != http.StatusOK {
		t.Fatalf("link-paper pMod: %d %s", rr.Code, rr.Body.String())
	}
	var gotPQ, gotNo string
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(paper_question_id,'') FROM question_results WHERE id=$1`, rSeq1).Scan(&gotPQ)
	if gotPQ != piM1 {
		t.Fatalf("sequential dup #1 expected %s, got %s", piM1, gotPQ)
	}
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(paper_question_id,'') FROM question_results WHERE id=$1`, rSeq2).Scan(&gotPQ)
	if gotPQ != piM2 {
		t.Fatalf("sequential dup #2 expected %s, got %s", piM2, gotPQ)
	}
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(paper_question_id,'') FROM question_results WHERE id=$1`, rPref1).Scan(&gotPQ)
	if gotPQ != piM1 {
		t.Fatalf("prefixed sub row 1 expected %s, got %s", piM1, gotPQ)
	}
	_ = env.pool.QueryRow(ctx, `SELECT coalesce(paper_question_id,''), question_no FROM question_results WHERE id=$1`, rPref2).Scan(&gotPQ, &gotNo)
	if gotPQ != piM2 || gotNo != "1." {
		t.Fatalf("M2-1 expected slot %s and aligned no '1.', got slot=%q no=%q", piM2, gotPQ, gotNo)
	}

	// Split rPref3 ("2.") into ["1." (auto picks unused piM2? wait piM2 already used -> 400!), then remove rPref2 -> split succeeds using piM2!]
	if rr := env.doJSON(http.MethodPost, "/api/results/"+rPref3+"/split", tCookie, map[string]any{
		"parts": []map[string]any{
			{"questionNo": "1.", "maxScore": 7, "score": 7, "verdict": "correct"},
			{"questionNo": "2.", "maxScore": 3, "score": 3, "verdict": "correct"},
		},
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 splitting 3rd '1.' when both module slots occupied, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodDelete, "/api/results/"+rPref2, tCookie, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("delete rPref2: %d %s", rr.Code, rr.Body.String())
	}
	// Duplicate explicit slot piM1 -> 400; distinct unoccupied slot piM2 -> 200!
	if rr := env.doJSON(http.MethodPost, "/api/results/"+rPref3+"/split", tCookie, map[string]any{
		"parts": []map[string]any{
			{"questionNo": "1.", "paperQuestionId": piM1, "maxScore": 7, "score": 7, "verdict": "correct"},
			{"questionNo": "2.", "maxScore": 3, "score": 3, "verdict": "correct"},
		},
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 splitting onto occupied slot piM1, got %d %s", rr.Code, rr.Body.String())
	}
	rrSplitOK := env.doJSON(http.MethodPost, "/api/results/"+rPref3+"/split", tCookie, map[string]any{
		"parts": []map[string]any{
			{"questionNo": "1.", "maxScore": 7, "score": 7, "verdict": "correct"},
			{"questionNo": "2.", "maxScore": 3, "score": 3, "verdict": "correct"},
		},
	})
	if rrSplitOK.Code != http.StatusOK {
		t.Fatalf("expected 200 splitting onto free multi-module slot piM2, got %d %s", rrSplitOK.Code, rrSplitOK.Body.String())
	}
	var splitRows []struct {
		ID              string  `json:"id"`
		PaperQuestionID *string `json:"paperQuestionId"`
	}
	_ = json.Unmarshal(rrSplitOK.Body.Bytes(), &splitRows)
	if len(splitRows) != 2 || splitRows[0].PaperQuestionID == nil || *splitRows[0].PaperQuestionID != piM2 {
		t.Fatalf("expected split part 0 bound to piM2=%s, got %s", piM2, rrSplitOK.Body.String())
	}
	// Merge splitRows back into "1." while rPref1 occupies piM1 -> succeeds onto piM2!
	rrMergeOK := env.doJSON(http.MethodPost, "/api/submissions/"+subPref+"/results/merge", tCookie, map[string]any{
		"resultIds":  []string{splitRows[0].ID, splitRows[1].ID},
		"questionNo": "1.",
	})
	if rrMergeOK.Code != http.StatusOK {
		t.Fatalf("expected 200 merging onto multi-module slot piM2, got %d %s", rrMergeOK.Code, rrMergeOK.Body.String())
	}
	var merged struct {
		PaperQuestionID *string `json:"paperQuestionId"`
	}
	_ = json.Unmarshal(rrMergeOK.Body.Bytes(), &merged)
	if merged.PaperQuestionID == nil || *merged.PaperQuestionID != piM2 {
		t.Fatalf("expected merged row bound to piM2=%s, got %s", piM2, rrMergeOK.Body.String())
	}

	// --- Fix 3 (0024-P2-1a): batches_stats settled predicate & sample.settled ---
	bStat := env.seedBatch(teacherID, "Stats终态测试", nil)
	subClean := env.seedSubmission(bStat, "干净卷", "done", 1, &stuID)
	rClean := env.seedResult(subClean, "1", 0, ptrF(5), 5, "correct", "ok")
	rHeld := env.seedResult(subClean, "2", 1, ptrF(3), 5, "partial", "ok")
	mustExec(`UPDATE question_results SET review_hold='{"reason":"待看原卷"}'::jsonb WHERE id=$1`, rHeld)
	rPend := env.seedResult(subClean, "3", 2, ptrF(4), 5, "partial", "ok")
	mustExec(`UPDATE question_results SET recheck='{"status":"pending"}'::jsonb WHERE id=$1`, rPend)
	rPh := env.seedResult(subClean, "未识别题号", 3, ptrF(2), 5, "partial", "ok")

	subAnom := env.seedSubmission(bStat, "异常卷", "done", 1, nil)
	rInAnom := env.seedResult(subAnom, "1", 0, ptrF(4), 5, "partial", "ok")
	mustExec(`UPDATE submissions SET grading_anomalies='[{"kind":"unknown_question_no","questionNo":"99","detail":"越界"}]'::jsonb WHERE id=$1`, subAnom)

	rrStats := env.doJSON(http.MethodGet, "/api/batches/"+bStat+"/stats", tCookie, nil)
	if rrStats.Code != http.StatusOK {
		t.Fatalf("stats: %d %s", rrStats.Code, rrStats.Body.String())
	}
	var statViews []struct {
		QuestionNo string `json:"questionNo"`
		Samples    []struct {
			ResultID string `json:"resultId"`
			Settled  bool   `json:"settled"`
		} `json:"samples"`
	}
	if err := json.Unmarshal(rrStats.Body.Bytes(), &statViews); err != nil {
		t.Fatal(err)
	}
	settledByRID := map[string]bool{}
	for _, sv := range statViews {
		for _, smp := range sv.Samples {
			settledByRID[smp.ResultID] = smp.Settled
		}
	}
	if !settledByRID[rClean] || settledByRID[rHeld] || settledByRID[rPend] || settledByRID[rPh] || settledByRID[rInAnom] {
		t.Fatalf("unexpected sample.settled map: %+v", settledByRID)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon_OnlineCalibrateAndPromoteGuards_RecheckCache_And_CorrectionProtectionPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_carbon_2", "teacher")
	stuRet, _ := env.createUserSession("s_carbon_ret", "student")
	stuOpen, _ := env.createUserSession("s_carbon_open", "student")
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'在线保护班','992200',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now()),($4,$2,$5,now())`,
		uuid.NewString(), clsID, stuRet, uuid.NewString(), stuOpen)

	paperID, qID, piID := seedWave3FormalPaper(t, env, teacherID, "1", 10)

	// --- Fix 4 (0423-P1-1): Online calibrate skips returned, returns 409 when only returned remain; promote-paper blocks published/returned ---
	bOn := env.seedBatch(teacherID, "在线校准与发还保护", &paperID)
	mustExec(`UPDATE batches SET class_id=$2, published=true, show_answers=false, recheck_mode='smart' WHERE id=$1`, bOn, clsID)
	asgnOn := uuid.NewString()
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'在线作业','open',now(),now())`, asgnOn, teacherID, clsID, bOn)

	subRet := env.seedSubmission(bOn, "已发还生", "done", 1, &stuRet)
	subOpen := env.seedSubmission(bOn, "未发还生", "done", 1, &stuOpen)
	expOpen := "exports/" + subOpen + "/open.pdf"
	_ = env.store.Put(ctx, expOpen, samplePDFBytes)
	mustExec(`UPDATE submissions SET export_key=$2, needs_review_count=0 WHERE id=$1`, subOpen, expOpen)
	rRet := env.seedResult(subRet, "1", 0, ptrF(2), 10, "wrong", "ok")
	rOpen := env.seedResult(subOpen, "1", 0, ptrF(0), 10, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3, teacher_overridden=true WHERE id=$1`, rRet, piID, qID)
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rOpen, piID, qID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at)
		VALUES ($1,$3,$4,$6,'[]'::jsonb,'',1,'returned','',now(),now(),now()),
		       ($2,$3,$5,$7,'[]'::jsonb,'',1,'submitted','',now(),NULL,now())`,
		uuid.NewString(), uuid.NewString(), asgnOn, stuRet, stuOpen, subRet, subOpen)

	// Online calibrate with returned example rRet -> queues only unreturned rOpen, recomputes subOpen, clears expOpen!
	rrCal := env.doJSON(http.MethodPost, "/api/batches/"+bOn+"/calibrate-question", tCookie, map[string]any{
		"questionNo": "1", "exampleResultIds": []string{rRet},
	})
	if rrCal.Code != http.StatusAccepted {
		t.Fatalf("expected 202 online calibrate skipping returned, got %d %s", rrCal.Code, rrCal.Body.String())
	}
	var stRet, stOpen string
	var openRev int
	var openExp *string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id=$1`, rRet).Scan(&stRet)
	_ = env.pool.QueryRow(ctx, `SELECT status FROM question_results WHERE id=$1`, rOpen).Scan(&stOpen)
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count, export_key FROM submissions WHERE id=$1`, subOpen).Scan(&openRev, &openExp)
	if stRet != "ok" || stOpen != "regrading" || openRev <= 0 || openExp != nil {
		t.Fatalf("unexpected online calibrate state: stRet=%q stOpen=%q openRev=%d openExp=%v", stRet, stOpen, openRev, openExp)
	}
	if _, err := env.store.Get(ctx, expOpen, 1024); err == nil {
		t.Fatalf("expected retired export PDF %q deleted", expOpen)
	}

	// Now with only returned target left (rOpen is teacher_overridden=false, mark rOpen returned too) -> 409!
	mustExec(`UPDATE question_results SET status='ok' WHERE id=$1`, rOpen)
	mustExec(`UPDATE assignment_submissions SET state='returned', returned_at=now() WHERE submission_id=$1`, subOpen)
	rrCalNone := env.doJSON(http.MethodPost, "/api/batches/"+bOn+"/calibrate-question", tCookie, map[string]any{
		"questionNo": "1", "exampleResultIds": []string{rRet},
	})
	if rrCalNone.Code != http.StatusConflict {
		t.Fatalf("expected 409 when all calibratable online submissions are returned, got %d %s", rrCalNone.Code, rrCalNone.Body.String())
	}

	// --- Fix 4: submissions_recheck recomputes & clears PDF cache ---
	bRecheck := env.seedBatch(teacherID, "补复核缓存清理", nil)
	mustExec(`UPDATE batches SET recheck_mode='smart' WHERE id=$1`, bRecheck)
	subRC := env.seedSubmission(bRecheck, "复核卷", "done", 1, nil)
	expRC := "exports/" + subRC + "/rc.pdf"
	_ = env.store.Put(ctx, expRC, samplePDFBytes)
	mustExec(`UPDATE submissions SET export_key=$2, needs_review_count=0 WHERE id=$1`, subRC, expRC)
	rRC := env.seedResult(subRC, "1", 0, nil, 10, "review", "needs_review")
	mustExec(`UPDATE question_results SET recheck_status='failed' WHERE id=$1`, rRC)
	rrRC := env.doJSON(http.MethodPost, "/api/submissions/"+subRC+"/recheck", tCookie, nil)
	if rrRC.Code != http.StatusAccepted {
		t.Fatalf("recheck incomplete: %d %s", rrRC.Code, rrRC.Body.String())
	}
	var rcRev int
	var rcExp *string
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count, export_key FROM submissions WHERE id=$1`, subRC).Scan(&rcRev, &rcExp)
	if rcRev <= 0 || rcExp != nil {
		t.Fatalf("expected recheck to set needs_review_count>0 and export_key=NULL, got rev=%d exp=%v", rcRev, rcExp)
	}
	if _, err := env.store.Get(ctx, expRC, 1024); err == nil {
		t.Fatalf("expected retired recheck PDF %q deleted", expRC)
	}

	// --- Fix 4: promote-paper blocks published offline & returned online (fast & extractWithAi) ---
	bPromPub := env.seedBatch(teacherID, "已发布固化拦截", nil)
	subPP := env.seedSubmission(bPromPub, "种子卷", "done", 1, nil)
	_ = env.seedResult(subPP, "1", 0, ptrF(10), 10, "correct", "ok")
	mustExec(`UPDATE batches SET published=true WHERE id=$1`, bPromPub)
	for _, body := range []map[string]any{
		{"submissionId": subPP, "title": "快固化", "subject": "数学"},
		{"extractWithAi": true, "title": "AI固化", "subject": "数学"},
	} {
		if rr := env.doJSON(http.MethodPost, "/api/batches/"+bPromPub+"/promote-paper", tCookie, body); rr.Code != http.StatusConflict {
			t.Fatalf("expected 409 promote-paper on published offline (%v), got %d %s", body, rr.Code, rr.Body.String())
		}
	}
	bPromRet := env.seedBatch(teacherID, "已发还固化拦截", nil)
	asgnPR := uuid.NewString()
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'固化作业','open',now(),now())`, asgnPR, teacherID, clsID, bPromRet)
	subPR := env.seedSubmission(bPromRet, "已发还种子卷", "done", 1, &stuRet)
	_ = env.seedResult(subPR, "1", 0, ptrF(10), 10, "correct", "ok")
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned','',now(),now(),now())`, uuid.NewString(), asgnPR, stuRet, subPR)
	for _, body := range []map[string]any{
		{"submissionId": subPR, "title": "快固化", "subject": "数学"},
		{"extractWithAi": true, "title": "AI固化", "subject": "数学"},
	} {
		if rr := env.doJSON(http.MethodPost, "/api/batches/"+bPromRet+"/promote-paper", tCookie, body); rr.Code != http.StatusConflict {
			t.Fatalf("expected 409 promote-paper on returned online (%v), got %d %s", body, rr.Code, rr.Body.String())
		}
	}

	// --- Fix 5 (0423-P1-2b): Teacher patching wrong -> correct preserves student correction & photo, detaches links, and scrubs hidden aiReview ---
	misCorrID := uuid.NewString()
	imgKey := "mistakes/" + misCorrID + "/corrections/student-hand.jpg"
	if err := env.store.Put(ctx, imgKey, sampleJPEGBytes); err != nil {
		t.Fatal(err)
	}
	corrs, _ := json.Marshal([]map[string]any{{
		"createdAt": "2027-01-01T02:00:00.000Z", "answer": "我重新算出的答案",
		"imageKey": imgKey, "imageMime": "image/jpeg",
		"aiReview": map[string]any{
			"verdict": "correct", "summary": "HIDDEN_AI_SUMMARY",
			"missingPoints": []string{"HIDDEN_POINT"}, "suggestMastered": true,
		},
	}})
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, paper_question_id, question_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, corrections, created_at, updated_at)
		VALUES ($1,$2,$3,$4,$5,$6::jsonb,'第1题','原题','错','HIDDEN_ANALYSIS',$7::jsonb,now(),now())`,
		misCorrID, stuRet, rRet, piID, qID, `["`+rRet+`"]`, corrs)

	if rr := env.doJSON(http.MethodPatch, "/api/results/"+rRet, tCookie, map[string]any{"score": 10, "verdict": "correct"}); rr.Code != http.StatusOK {
		t.Fatalf("patch rRet -> correct: %d %s", rr.Code, rr.Body.String())
	}
	var gotQR, gotPQ *string
	var gotHist, gotCorrs []byte
	var gotAnal string
	if err := env.pool.QueryRow(ctx, `SELECT question_result_id, paper_question_id, history_result_ids, analysis_latex, corrections FROM mistakes WHERE id=$1`, misCorrID).
		Scan(&gotQR, &gotPQ, &gotHist, &gotAnal, &gotCorrs); err != nil {
		t.Fatalf("expected corrected mistake preserved, got err=%v", err)
	}
	if gotQR != nil || gotPQ != nil || string(gotHist) != "[]" || gotAnal != "" {
		t.Fatalf("expected detached & blank analysis, got qr=%v pq=%v hist=%s anal=%q", gotQR, gotPQ, gotHist, gotAnal)
	}
	if strings.Contains(string(gotCorrs), "HIDDEN_AI_SUMMARY") || strings.Contains(string(gotCorrs), "HIDDEN_POINT") || !strings.Contains(string(gotCorrs), "我重新算出的答案") {
		t.Fatalf("expected scrubbed aiReview with preserved text, got %s", gotCorrs)
	}
	if _, err := env.store.Get(ctx, imgKey, 1024); err != nil {
		t.Fatalf("expected student correction photo preserved, got err=%v", err)
	}
}
