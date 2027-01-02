package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave5_ResidualTerminal409Guards_And_DraftEditTimestampPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_w5_term", "teacher")
	stuID, _ := env.createUserSession("s_w5_term", "student")
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'Wave5终态门禁班','551199',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now())`, uuid.NewString(), clsID, stuID)

	// 1. Offline published batch blocks all residual write endpoints with 409 Conflict.
	bPub := env.seedBatch(teacherID, "离线已发布残余拦截批次", nil)
	mustExec(`UPDATE batches SET class_id=$2, recheck_mode='smart', solve_before_grade=true, published=true WHERE id=$1`, bPub, clsID)
	subPub := env.seedSubmission(bPub, "已发布卷", "done", 1, &stuID)
	rPub := env.seedResult(subPub, "1", 0, ptrF(6), 10, "partial", "ok")
	mustExec(`UPDATE question_results SET
		answer_regions='[{"page":1,"bbox":[10,10,100,100],"kind":"work","source":"ai"}]'::jsonb,
		recheck='{"status":"pending","model":"m","agreed":false,"verdict":"wrong","score":2,"maxScore":10,"stepScores":[],"errorTag":null,"issues":[],"comment":"diff","aiMeta":null,"checkedAt":"2027-01-01T00:00:00.000Z","resolvedAt":null}'::jsonb
		WHERE id=$1`, rPub)

	draftPayload := map[string]any{
		"questions": []map[string]any{
			{"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "题干", "answerLatex": "答案", "rubric": []any{}},
		},
	}
	for _, tc := range []struct {
		name, method, path string
		body               any
	}{
		{"regrade", http.MethodPost, "/api/results/" + rPub + "/regrade", map[string]any{}},
		{"resolve_recheck", http.MethodPost, "/api/results/" + rPub + "/resolve-recheck", map[string]any{"choice": "recheck"}},
		{"sub_recheck", http.MethodPost, "/api/submissions/" + subPub + "/recheck", map[string]any{}},
		{"solve_anchor", http.MethodPost, "/api/batches/" + bPub + "/solve-anchor", map[string]any{"submissionId": subPub}},
		{"patch_draft", http.MethodPatch, "/api/batches/" + bPub + "/draft-standard", draftPayload},
		{"delete_draft", http.MethodDelete, "/api/batches/" + bPub + "/draft-standard", nil},
		{"recrop_slice", http.MethodPost, "/api/results/" + rPub + "/recrop-slice", map[string]any{"page": 1, "bbox": [4]float64{20, 20, 200, 200}}},
		{"delete_region", http.MethodDelete, "/api/results/" + rPub + "/answer-regions/0", nil},
	} {
		if rr := env.doJSON(tc.method, tc.path, tCookie, tc.body); rr.Code != http.StatusConflict {
			t.Fatalf("offline published %s: expected 409, got %d %s", tc.name, rr.Code, rr.Body.String())
		}
	}

	// 2. Online assignment with a returned submission blocks all residual write endpoints with 409 Conflict.
	bOn := env.seedBatch(teacherID, "在线已发还残余拦截批次", nil)
	mustExec(`UPDATE batches SET class_id=$2, recheck_mode='smart', solve_before_grade=true, published=true WHERE id=$1`, bOn, clsID)
	asgnID := uuid.NewString()
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'残余拦截作业','open',now(),now())`, asgnID, teacherID, clsID, bOn)
	subRet := env.seedSubmission(bOn, "已发还卷", "done", 1, &stuID)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned','',now(),now(),now())`, uuid.NewString(), asgnID, stuID, subRet)
	rRet := env.seedResult(subRet, "1", 0, ptrF(6), 10, "partial", "ok")
	mustExec(`UPDATE question_results SET
		answer_regions='[{"page":1,"bbox":[10,10,100,100],"kind":"work","source":"ai"}]'::jsonb,
		recheck='{"status":"pending","model":"m","agreed":false,"verdict":"wrong","score":2,"maxScore":10,"stepScores":[],"errorTag":null,"issues":[],"comment":"diff","aiMeta":null,"checkedAt":"2027-01-01T00:00:00.000Z","resolvedAt":null}'::jsonb
		WHERE id=$1`, rRet)

	for _, tc := range []struct {
		name, method, path string
		body               any
	}{
		{"regrade", http.MethodPost, "/api/results/" + rRet + "/regrade", map[string]any{}},
		{"resolve_recheck", http.MethodPost, "/api/results/" + rRet + "/resolve-recheck", map[string]any{"choice": "recheck"}},
		{"sub_recheck", http.MethodPost, "/api/submissions/" + subRet + "/recheck", map[string]any{}},
		{"solve_anchor", http.MethodPost, "/api/batches/" + bOn + "/solve-anchor", map[string]any{"submissionId": subRet}},
		{"patch_draft", http.MethodPatch, "/api/batches/" + bOn + "/draft-standard", draftPayload},
		{"delete_draft", http.MethodDelete, "/api/batches/" + bOn + "/draft-standard", nil},
		{"recrop_slice", http.MethodPost, "/api/results/" + rRet + "/recrop-slice", map[string]any{"page": 1, "bbox": [4]float64{20, 20, 200, 200}}},
		{"delete_region", http.MethodDelete, "/api/results/" + rRet + "/answer-regions/0", nil},
	} {
		if rr := env.doJSON(tc.method, tc.path, tCookie, tc.body); rr.Code != http.StatusConflict {
			t.Fatalf("online returned %s: expected 409, got %d %s", tc.name, rr.Code, rr.Body.String())
		}
	}

	// 3. PATCH /draft-standard strictly advances updatedAt past generatedAt even when generatedAt is ahead of now.
	bDraft := env.seedBatch(teacherID, "草稿手改时间戳批次", nil)
	subD := env.seedSubmission(bDraft, "锚点卷", "done", 1, nil)
	futureGen := time.Now().UTC().Add(2 * time.Minute).Truncate(time.Millisecond).Format("2006-01-02T15:04:05.000Z")
	dsJSON, _ := json.Marshal(map[string]any{
		"status":             "ready",
		"sourceSubmissionId": subD,
		"generatedAt":        futureGen,
		"updatedAt":          "not-a-timestamp",
		"questions": []map[string]any{
			{"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "原题", "answerLatex": "原答", "rubric": []any{}},
		},
	})
	mustExec(`UPDATE batches SET solve_before_grade=true, draft_standard=$2::jsonb WHERE id=$1`, bDraft, string(dsJSON))

	rrPatch := env.doJSON(http.MethodPatch, "/api/batches/"+bDraft+"/draft-standard", tCookie, draftPayload)
	if rrPatch.Code != http.StatusOK {
		t.Fatalf("patch draft-standard: expected 200, got %d %s", rrPatch.Code, rrPatch.Body.String())
	}
	var rawDS []byte
	if err := env.pool.QueryRow(ctx, `SELECT draft_standard FROM batches WHERE id=$1`, bDraft).Scan(&rawDS); err != nil {
		t.Fatal(err)
	}
	var savedDS struct {
		GeneratedAt string `json:"generatedAt"`
		UpdatedAt   string `json:"updatedAt"`
	}
	if err := json.Unmarshal(rawDS, &savedDS); err != nil {
		t.Fatal(err)
	}
	if savedDS.GeneratedAt != futureGen || savedDS.UpdatedAt == savedDS.GeneratedAt {
		t.Fatalf("expected updatedAt strictly after generatedAt, got %+v", savedDS)
	}
	gt, err1 := time.Parse(time.RFC3339Nano, savedDS.GeneratedAt)
	ut, err2 := time.Parse(time.RFC3339Nano, savedDS.UpdatedAt)
	if err1 != nil || err2 != nil || !ut.After(gt) {
		t.Fatalf("expected updatedAt (%s) > generatedAt (%s)", savedDS.UpdatedAt, savedDS.GeneratedAt)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave5_MergeClearsStaleFKs_And_CreateValidatesSlotNoPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_w5_fk", "teacher")

	paperID, qID, piID := seedWave3FormalPaper(t, env, teacherID, "1", 10)
	bID := env.seedBatch(teacherID, "合并补录槽位批次", &paperID)
	subID := env.seedSubmission(bID, "答卷1", "done", 2, nil)
	r1 := env.seedResult(subID, "1", 0, ptrF(4), 10, "partial", "ok")
	r2 := env.seedResult(subID, "1b", 1, ptrF(2), 5, "partial", "ok")
	if _, err := env.pool.Exec(ctx, `UPDATE question_results SET paper_question_id=$2, paper_item_id=$2, question_id=$3 WHERE id=$1`, r1, piID, qID); err != nil {
		t.Fatal(err)
	}

	// Create result with mismatched questionNo vs paperQuestionId -> 400.
	rrMismatch := env.doJSON(http.MethodPost, "/api/submissions/"+subID+"/results", tCookie, map[string]any{
		"questionNo":      "2",
		"paperQuestionId": piID,
		"maxScore":        10,
		"score":           5,
		"verdict":         "partial",
	})
	if rrMismatch.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for mismatched create slot questionNo, got %d %s", rrMismatch.Code, rrMismatch.Body.String())
	}

	// Merge into unmatched custom questionNo "99" -> must clear stale FKs from r1.
	rrMerge := env.doJSON(http.MethodPost, "/api/submissions/"+subID+"/results/merge", tCookie, map[string]any{
		"resultIds":  []string{r1, r2},
		"questionNo": "99",
	})
	if rrMerge.Code != http.StatusOK {
		t.Fatalf("merge failed: %d %s", rrMerge.Code, rrMerge.Body.String())
	}
	var mergedPQ, mergedPI, mergedQ *string
	if err := env.pool.QueryRow(ctx, `SELECT paper_question_id, paper_item_id, question_id FROM question_results WHERE id=$1`, r1).Scan(&mergedPQ, &mergedPI, &mergedQ); err != nil {
		t.Fatal(err)
	}
	if mergedPQ != nil || mergedPI != nil || mergedQ != nil {
		t.Fatalf("expected merged custom question to clear stale FKs, got pq=%v pi=%v q=%v", mergedPQ, mergedPI, mergedQ)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave5_BatchStatsSuppressesUnverifiedAndDraftAnswersPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_w5_stat", "teacher")

	paperID := uuid.NewString()
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'统计脱敏卷','数学','[{"key":"s.pdf","name":"s.pdf","mime":"application/pdf","bytes":20}]'::jsonb,'[]'::jsonb,1,'done','library',now(),now())`, paperID, teacherID)

	seedQ := func(no, poolStatus, ansSrc, ans, ana, parts string) (string, string) {
		qid, piid := uuid.NewString(), uuid.NewString()
		mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, parts, content_fingerprint, created_at, updated_at)
			VALUES ($1,$2,$3,'数学','written',10,$4,$5,$6,$7,$8::jsonb,$9,now(),now())`,
			qid, teacherID, poolStatus, "题干"+no, ans, ana, ansSrc, parts, "fp-"+qid)
		mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
			VALUES ($1,$2,$3,$4,0,$5,10,now(),now())`, piid, paperID, qid, teacherID, no)
		return qid, piid
	}
	qClean, piClean := seedQ("1", "verified", "official", "SHOW_VERIFIED_ANS", "正常解析", `[]`)
	qAI, piAI := seedQ("2", "candidate", "ai_generated", "HIDE_UNVER_AI_ANS", "AI解析", `[]`)
	qConflict, piConflict := seedQ("3", "verified", "teacher", "HIDE_CONFLICT_ANS", "存在冲突待核标记", `[]`)
	qSandbox, piSandbox := seedQ("4", "verified", "official", "HIDE_SANDBOX_ANS", "顶层正常", `[{"id":"p1","partNo":"(1)","analysisLatex":"未经数值沙箱验证"}]`)

	bID := env.seedBatch(teacherID, "统计脱敏批次", &paperID)
	subID := env.seedSubmission(bID, "卷1", "done", 1, nil)
	for i, item := range []struct {
		no, pi, q string
	}{
		{"1", piClean, qClean},
		{"2", piAI, qAI},
		{"3", piConflict, qConflict},
		{"4", piSandbox, qSandbox},
	} {
		rid := env.seedResult(subID, item.no, i, ptrF(5), 10, "partial", "ok")
		mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rid, item.pi, item.q)
	}

	rr := env.doJSON(http.MethodGet, "/api/batches/"+bID+"/stats", tCookie, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("GET stats: %d %s", rr.Code, rr.Body.String())
	}
	var stats []struct {
		QuestionNo           string `json:"questionNo"`
		ReferenceAnswerLatex string `json:"referenceAnswerLatex"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &stats); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, st := range stats {
		got[st.QuestionNo] = st.ReferenceAnswerLatex
	}
	if got["1"] != "SHOW_VERIFIED_ANS" {
		t.Fatalf("expected verified clean answer shown, got %q", got["1"])
	}
	for _, hiddenNo := range []string{"2", "3", "4"} {
		if got[hiddenNo] != "" {
			t.Fatalf("expected q%s referenceAnswerLatex suppressed, got %q", hiddenNo, got[hiddenNo])
		}
	}

	// Free-grade draft_standard without paper slot must also suppress ReferenceAnswerLatex.
	bDraft := env.seedBatch(teacherID, "自由草稿统计脱敏", nil)
	mustExec(`UPDATE batches SET draft_standard='{"status":"ready","questions":[{"no":"1","kind":"written","maxScore":10,"stemLatex":"草稿题干","answerLatex":"HIDE_DRAFT_ANS","rubric":[]}]}'::jsonb WHERE id=$1`, bDraft)
	subD := env.seedSubmission(bDraft, "草稿卷", "done", 1, nil)
	_ = env.seedResult(subD, "1", 0, ptrF(2), 10, "wrong", "ok")
	rrD := env.doJSON(http.MethodGet, "/api/batches/"+bDraft+"/stats", tCookie, nil)
	if rrD.Code != http.StatusOK {
		t.Fatalf("GET draft stats: %d %s", rrD.Code, rrD.Body.String())
	}
	var dStats []struct {
		QuestionNo           string `json:"questionNo"`
		ReferenceAnswerLatex string `json:"referenceAnswerLatex"`
	}
	if err := json.Unmarshal(rrD.Body.Bytes(), &dStats); err != nil {
		t.Fatal(err)
	}
	if len(dStats) != 1 || dStats[0].ReferenceAnswerLatex != "" {
		t.Fatalf("expected draft_standard referenceAnswerLatex suppressed, got %+v", dStats)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave5_RevokeRetainedMistakeClearsUnreleasedFigure_And_DismissAnomaliesSyncPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_w5_rev", "teacher")
	stuID, _ := env.createUserSession("s_w5_rev", "student")
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'Wave5留存同步班','552288',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now())`, uuid.NewString(), clsID, stuID)

	// 1. Deleting submission on show_answers=false batch clears figure_image_key on retained corrected student mistake.
	bDel := env.seedBatch(teacherID, "删卷清图批次", nil)
	mustExec(`UPDATE batches SET class_id=$2, published=true, show_answers=false WHERE id=$1`, bDel, clsID)
	subDel := env.seedSubmission(bDel, "待删卷", "done", 1, &stuID)
	qrDel := env.seedResult(subDel, "1", 0, ptrF(0), 10, "wrong", "ok")
	mID := uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, history_result_ids, attempt_count, title, stem_latex, student_wrong_latex, analysis_latex, figure_image_key, figure_mode, corrections, created_at, updated_at)
		VALUES ($1,$2,$3,jsonb_build_array($3::text),1,'第1题','题干','错解','HIDDEN_ANA','figs/unreleased-crop.webp','image','[{"note":"订正笔记"}]'::jsonb,now(),now())`, mID, stuID, qrDel)

	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subDel, tCookie, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("DELETE submission: expected 204, got %d %s", rr.Code, rr.Body.String())
	}
	var figKey, qrRef *string
	var ana string
	if err := env.pool.QueryRow(ctx, `SELECT figure_image_key, question_result_id, analysis_latex FROM mistakes WHERE id=$1`, mID).Scan(&figKey, &qrRef, &ana); err != nil {
		t.Fatalf("retained mistake missing: %v", err)
	}
	if figKey != nil || qrRef != nil || ana != "" {
		t.Fatalf("expected figure_image_key, question_result_id, analysis_latex cleared, got fig=%v qr=%v ana=%q", figKey, qrRef, ana)
	}

	// 2. Dismissing anomalies on a bound submission of a published offline batch immediately syncs student mistakes.
	paperID, qID, piID := seedWave3FormalPaper(t, env, teacherID, "1", 10)
	bAnom := env.seedBatch(teacherID, "消警同步批次", &paperID)
	mustExec(`UPDATE batches SET class_id=$2, published=true, show_answers=true WHERE id=$1`, bAnom, clsID)
	subAnom := env.seedSubmission(bAnom, "异常绑定卷", "done", 1, &stuID)
	qrAnom := env.seedResult(subAnom, "1", 0, ptrF(2), 10, "wrong", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, qrAnom, piID, qID)
	mustExec(`UPDATE submissions SET grading_anomalies='[{"kind":"unknown_question_no","questionNo":"9"}]'::jsonb WHERE id=$1`, subAnom)

	var beforeCnt int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id=$1 AND question_result_id=$2`, stuID, qrAnom).Scan(&beforeCnt)
	if beforeCnt != 0 {
		t.Fatalf("expected 0 student mistakes before dismissAnomalies, got %d", beforeCnt)
	}
	var anomVer string
	if err := env.pool.QueryRow(ctx, `SELECT grading_anomalies_version FROM submissions WHERE id=$1`, subAnom).Scan(&anomVer); err != nil || anomVer == "" {
		t.Fatalf("expected non-empty grading_anomalies_version, got %q err=%v", anomVer, err)
	}
	rrDismiss := env.doJSON(http.MethodPatch, "/api/submissions/"+subAnom, tCookie, map[string]any{
		"dismissAnomalies":         true,
		"expectedAnomaliesVersion": anomVer,
	})
	if rrDismiss.Code != http.StatusOK {
		t.Fatalf("PATCH dismissAnomalies: expected 200, got %d %s", rrDismiss.Code, rrDismiss.Body.String())
	}
	var afterCnt int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE owner_id=$1 AND question_result_id=$2`, stuID, qrAnom).Scan(&afterCnt)
	if afterCnt != 1 {
		t.Fatalf("expected 1 student mistake synced immediately after dismissAnomalies, got %d", afterCnt)
	}
}
