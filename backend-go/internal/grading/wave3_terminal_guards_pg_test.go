package grading_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/prompts"
)

func seedWave3FormalPaper(t *testing.T, env *testEnv, teacherID, qNo string, maxScore float64) (paperID, qID, piID string) {
	t.Helper()
	paperID, qID, piID = uuid.NewString(), uuid.NewString(), uuid.NewString()
	ctx := context.Background()
	for _, stmt := range []struct {
		q    string
		args []any
	}{
		{`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
			VALUES ($1,$2,'正式测试卷','数学','[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":20}]'::jsonb,'[]'::jsonb,1,'done','library',now(),now())`, []any{paperID, teacherID}},
		{`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, content_fingerprint, created_at, updated_at)
			VALUES ($1,$2,'verified','数学','written',$3,'题干','答案','解析','official',$4,now(),now())`, []any{qID, teacherID, maxScore, "fp-" + qID}},
		{`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
			VALUES ($1,$2,$3,$4,0,$5,$6,now(),now())`, []any{piID, paperID, qID, teacherID, qNo, maxScore}},
	} {
		if _, err := env.pool.Exec(ctx, stmt.q, stmt.args...); err != nil {
			t.Fatalf("seed formal paper: %v", err)
		}
	}
	return paperID, qID, piID
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_LinkPaperTerminalGuards_MaxScoreReset_And_ExportCleanupPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, cookie := env.createUserSession("t_w3_link", "teacher")
	stuID, _ := env.createUserSession("s_w3_link", "student")
	paper5, _, _ := seedWave3FormalPaper(t, env, teacherID, "1", 5)
	paper3, _, pi3 := seedWave3FormalPaper(t, env, teacherID, "1", 3)
	paperNoMatch, _, _ := seedWave3FormalPaper(t, env, teacherID, "99", 4)
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}

	// 1. Published offline batch blocks link-paper with 409.
	bPub := env.seedBatch(teacherID, "已发布离线批次", nil)
	mustExec(`UPDATE batches SET published = true WHERE id = $1`, bPub)
	rrPub := env.doJSON(http.MethodPost, "/api/batches/"+bPub+"/link-paper", cookie, map[string]any{"paperId": paper3})
	if rrPub.Code != http.StatusConflict || !strings.Contains(rrPub.Body.String(), "撤回成绩发布") {
		t.Fatalf("expected 409 on published offline link-paper, got %d %s", rrPub.Code, rrPub.Body.String())
	}

	// 2. Online assignment with returned submission blocks link-paper even when batch.published=false.
	clsID := uuid.NewString()
	asgnID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'换卷班','881001',now())`, clsID, teacherID)
	bOnline := env.seedBatch(teacherID, "已发还在线作业", &paper5)
	subOnline := env.seedSubmission(bOnline, "在线卷", "done", 1, &stuID)
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'在线作业','open',now(),now())`, asgnID, teacherID, clsID, bOnline)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'returned','',now(),now(),now())`, uuid.NewString(), asgnID, stuID, subOnline)
	rrRet := env.doJSON(http.MethodPost, "/api/batches/"+bOnline+"/link-paper", cookie, map[string]any{"paperId": paper3})
	if rrRet.Code != http.StatusConflict || !strings.Contains(rrRet.Body.String(), "已发还答卷") {
		t.Fatalf("expected 409 on returned online link-paper, got %d %s", rrRet.Code, rrRet.Body.String())
	}

	// 3. Unpublished batch switching 5 -> 3 resets scored rows, rolls back teacher mistake, recomputes submission, and clears/deletes stale export PDFs.
	bSwitch := env.seedBatch(teacherID, "换卷分值变更批次", &paper5)
	subOk := env.seedSubmission(bSwitch, "满分卷", "done", 1, nil)
	subWrong := env.seedSubmission(bSwitch, "错题卷", "done", 1, nil)
	expKey1, expDet1 := "exports/"+subOk+"/compact.pdf", "exports/"+subOk+"/detailed.pdf"
	expKey2 := "exports/" + subWrong + "/compact.pdf"
	for _, k := range []string{expKey1, expDet1, expKey2} {
		_ = env.store.Put(ctx, k, samplePDFBytes)
	}
	mustExec(`UPDATE submissions SET export_key=$2, export_detailed_key=$3, total_score=5, max_score=5, needs_review_count=0 WHERE id=$1`, subOk, expKey1, expDet1)
	mustExec(`UPDATE submissions SET export_key=$2, total_score=0, max_score=5, needs_review_count=0 WHERE id=$1`, subWrong, expKey2)
	rOk := env.seedResult(subOk, "1", 0, ptrF(5), 5, "correct", "ok")
	rWrong := env.seedResult(subWrong, "1", 0, ptrF(0), 5, "wrong", "ok")
	mustExec(`UPDATE question_results SET error_tag='concept', teacher_overridden=true, step_scores='[{"stepId":"s1","step":"过程","score":5,"maxScore":5,"note":""}]'::jsonb, recheck='{"status":"pending"}'::jsonb WHERE id=$1`, rOk)
	tMisID := uuid.NewString()
	mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, title, stem_latex, student_wrong_latex, created_at, updated_at)
		VALUES ($1,$2,$3,'第1题','原题','错答',now(),now())`, tMisID, teacherID, rWrong)

	rrSwitch := env.doJSON(http.MethodPost, "/api/batches/"+bSwitch+"/link-paper", cookie, map[string]any{"paperId": paper3})
	if rrSwitch.Code != http.StatusOK {
		t.Fatalf("link-paper 5->3: %d %s", rrSwitch.Code, rrSwitch.Body.String())
	}
	var st, vd, pq string
	var sc *float64
	var ms float64
	var ov bool
	var stepsRaw []byte
	var errTag, recheck *string
	if err := env.pool.QueryRow(ctx, `SELECT status, verdict, score, max_score, coalesce(paper_question_id,''), teacher_overridden, step_scores, error_tag, recheck::text FROM question_results WHERE id=$1`, rOk).
		Scan(&st, &vd, &sc, &ms, &pq, &ov, &stepsRaw, &errTag, &recheck); err != nil {
		t.Fatal(err)
	}
	if st != "needs_review" || vd != "review" || sc != nil || ms != 3 || pq != pi3 || ov || string(stepsRaw) != "[]" || errTag != nil || recheck != nil {
		t.Fatalf("unexpected reset row after 5->3 relink: st=%q vd=%q sc=%v ms=%v pq=%q ov=%v steps=%s errTag=%v recheck=%v", st, vd, sc, ms, pq, ov, stepsRaw, errTag, recheck)
	}
	var tMisCnt int
	_ = env.pool.QueryRow(ctx, `SELECT count(*) FROM mistakes WHERE id=$1`, tMisID).Scan(&tMisCnt)
	if tMisCnt != 0 {
		t.Fatalf("expected teacher mistake rolled back when max_score change resets row, got %d", tMisCnt)
	}
	var subTotal, subMax float64
	var subRev int
	var gotExp, gotDet *string
	_ = env.pool.QueryRow(ctx, `SELECT total_score, max_score, needs_review_count, export_key, export_detailed_key FROM submissions WHERE id=$1`, subOk).Scan(&subTotal, &subMax, &subRev, &gotExp, &gotDet)
	if subTotal != 0 || subMax != 3 || subRev != 1 || gotExp != nil || gotDet != nil {
		t.Fatalf("unexpected recomputed subOk: total=%v max=%v rev=%d exp=%v det=%v", subTotal, subMax, subRev, gotExp, gotDet)
	}
	for _, k := range []string{expKey1, expDet1, expKey2} {
		if _, err := env.store.Get(ctx, k, 1024); err == nil {
			t.Fatalf("expected stale export PDF %q deleted from storage", k)
		}
	}

	// 4. Switching to a paper with zero matching question numbers also clears stale export PDFs.
	expKey3 := "exports/" + subOk + "/stale-nomatch.pdf"
	_ = env.store.Put(ctx, expKey3, samplePDFBytes)
	mustExec(`UPDATE submissions SET export_key=$2 WHERE id=$1`, subOk, expKey3)
	if rr := env.doJSON(http.MethodPost, "/api/batches/"+bSwitch+"/link-paper", cookie, map[string]any{"paperId": paperNoMatch}); rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"matched":0`) {
		t.Fatalf("link-paper nomatch: %d %s", rr.Code, rr.Body.String())
	}
	_ = env.pool.QueryRow(ctx, `SELECT export_key FROM submissions WHERE id=$1`, subOk).Scan(&gotExp)
	if _, err := env.store.Get(ctx, expKey3, 1024); gotExp != nil || err == nil {
		t.Fatalf("expected export_key cleared and deleted on nomatch relink, got %v err=%v", gotExp, err)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_RunAndCreateTerminalGuards_And_OfflineUniqueStudentClaimPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, cookie := env.createUserSession("t_w3_run", "teacher")
	stu1, _ := env.createUserSession("s_w3_r1", "student")
	stu2, _ := env.createUserSession("s_w3_r2", "student")
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'终端门禁班','881002',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now()), ($4,$2,$5,now())`,
		uuid.NewString(), clsID, stu1, uuid.NewString(), stu2)

	// 1. Offline published batch blocks single run, batch retry, and creating new submissions.
	bOff := env.seedBatch(teacherID, "已发布离线重跑拦截", nil)
	mustExec(`UPDATE batches SET class_id=$2, published=true WHERE id=$1`, bOff, clsID)
	subDone := env.seedSubmission(bOff, "已完成卷", "done", 1, &stu1)
	subFail := env.seedSubmission(bOff, "失败卷", "failed", 0, nil)
	for _, tc := range []struct {
		rr   *httptest.ResponseRecorder
		want string
	}{
		{env.doJSON(http.MethodPost, "/api/submissions/"+subDone+"/run", cookie, nil), "撤回发布"},
		{env.doMultipart("/api/submissions/"+subFail+"/run", cookie, nil, "files", "retry.pdf", "application/pdf", samplePDFBytes), "撤回发布"},
		{env.doJSON(http.MethodPost, "/api/batches/"+bOff+"/run", cookie, nil), "撤回发布"},
		{env.doMultipart("/api/batches/"+bOff+"/submissions", cookie, map[string]any{"label": "补传卷"}, "files", "new.pdf", "application/pdf", samplePDFBytes), "撤回成绩发布"},
	} {
		if tc.rr.Code != http.StatusConflict || !strings.Contains(tc.rr.Body.String(), tc.want) {
			t.Fatalf("expected 409 (%s), got %d %s", tc.want, tc.rr.Code, tc.rr.Body.String())
		}
	}

	// 2. Unpublish offline batch -> unique student_id claim check across PATCH claim and POST create.
	mustExec(`UPDATE batches SET published=false WHERE id=$1`, bOff)
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subFail, cookie, map[string]any{"studentId": stu1}); rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "已关联另一份答卷") {
		t.Fatalf("expected 409 duplicate offline student claim, got %d %s", rr.Code, rr.Body.String())
	}
	// Self-idempotent label edit keeps stu1 allowed.
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subDone, cookie, map[string]any{"studentId": stu1, "label": "已核对卷"}); rr.Code != http.StatusOK {
		t.Fatalf("expected 200 idempotent self claim update, got %d %s", rr.Code, rr.Body.String())
	}
	// POST create with duplicate stu1 rejected 409.
	if rr := env.doMultipart("/api/batches/"+bOff+"/submissions", cookie, map[string]any{"label": "重复学生卷", "studentId": stu1}, "files", "dup.pdf", "application/pdf", samplePDFBytes); rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "已关联另一份答卷") {
		t.Fatalf("expected 409 duplicate offline student create, got %d %s", rr.Code, rr.Body.String())
	}
	// Unbind subDone -> claiming subFail to stu1 succeeds!
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subDone, cookie, map[string]any{"studentId": nil}); rr.Code != http.StatusOK {
		t.Fatalf("unbind subDone: %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subFail, cookie, map[string]any{"studentId": stu1}); rr.Code != http.StatusOK {
		t.Fatalf("claim subFail after unbind: %d %s", rr.Code, rr.Body.String())
	}

	// 3. Online published batch blocks returned submission run while allowing unreturned submission run & skipping returned in batch retry.
	bOn := env.seedBatch(teacherID, "在线已发布批次", nil)
	mustExec(`UPDATE batches SET class_id=$2, published=true WHERE id=$1`, bOn, clsID)
	asgnOn := uuid.NewString()
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'开放作业','open',now(),now())`, asgnOn, teacherID, clsID, bOn)
	subRet := env.seedSubmission(bOn, "已发还生", "failed", 0, &stu1)
	subOpen := env.seedSubmission(bOn, "待批改生", "failed", 0, &stu2)
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at)
		VALUES ($1,$3,$4,$6,'[]'::jsonb,'',1,'returned','',now(),now(),now()),
		       ($2,$3,$5,$7,'[]'::jsonb,'',1,'submitted','',now(),NULL,now())`,
		uuid.NewString(), uuid.NewString(), asgnOn, stu1, stu2, subRet, subOpen)
	if rr := env.doJSON(http.MethodPost, "/api/submissions/"+subRet+"/run", cookie, nil); rr.Code != http.StatusConflict || !strings.Contains(rr.Body.String(), "已发还给学生") {
		t.Fatalf("expected 409 run on returned online submission, got %d %s", rr.Code, rr.Body.String())
	}
	rrBatchOn := env.doJSON(http.MethodPost, "/api/batches/"+bOn+"/run", cookie, nil)
	if rrBatchOn.Code != http.StatusOK || !strings.Contains(rrBatchOn.Body.String(), `"queued":1`) {
		t.Fatalf("expected batch run on online batch to skip returned and queue 1, got %d %s", rrBatchOn.Code, rrBatchOn.Body.String())
	}
	var stRet, stOpen string
	_ = env.pool.QueryRow(ctx, `SELECT status FROM submissions WHERE id=$1`, subRet).Scan(&stRet)
	_ = env.pool.QueryRow(ctx, `SELECT status FROM submissions WHERE id=$1`, subOpen).Scan(&stOpen)
	if stRet != "failed" || stOpen != "queued" {
		t.Fatalf("unexpected online batch retry states: ret=%q open=%q", stRet, stOpen)
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_PatchBatchDraftInvalidationPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, cookie := env.createUserSession("t_w3_draft", "teacher")
	provID := uuid.NewString()
	_, err := env.pool.Exec(ctx, `INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, shared, encrypted_key, input_cost, output_cost, created_at)
		VALUES ($1,$2,'TestProv','openai-completions','https://api.example.com/v1','gpt-4o','off',false,'enc',0,0,now())`, provID, teacherID)
	if err != nil {
		t.Fatal(err)
	}
	builtinTpl := prompts.BuiltinTemplates(prompts.ScopeGrade)[0].ID
	seedAutoDraft := func(batchID, subID string) {
		t.Helper()
		ts := "2027-01-01T00:00:00.000Z"
		ds, _ := json.Marshal(map[string]any{
			"status": "ready", "sourceSubmissionId": subID,
			"generatedAt": ts, "updatedAt": ts,
			"questions": []map[string]any{{"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "S", "answerLatex": "A", "analysisLatex": "", "rubric": []any{}}},
		})
		if _, err := env.pool.Exec(ctx, `UPDATE batches SET solve_before_grade=true, draft_standard=$2::jsonb WHERE id=$1`, batchID, ds); err != nil {
			t.Fatal(err)
		}
	}
	hasDraft := func(batchID string) bool {
		t.Helper()
		var raw []byte
		if err := env.pool.QueryRow(ctx, `SELECT draft_standard FROM batches WHERE id=$1`, batchID).Scan(&raw); err != nil {
			t.Fatal(err)
		}
		return len(raw) > 0 && string(raw) != "null"
	}

	bID := env.seedBatch(teacherID, "草稿失效测试", nil)
	subID := env.seedSubmission(bID, "首卷", "done", 1, nil)

	// 1. solveBeforeGrade true -> false clears unedited AI draft.
	seedAutoDraft(bID, subID)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID, cookie, map[string]any{"solveBeforeGrade": false}); rr.Code != http.StatusOK || hasDraft(bID) {
		t.Fatalf("expected AI draft cleared when turning solveBeforeGrade=false: %d %s hasDraft=%v", rr.Code, rr.Body.String(), hasDraft(bID))
	}

	// 2. While solveBeforeGrade stays true, changing instructions/providerId/promptTemplateId clears AI draft when idle.
	for _, patch := range []map[string]any{{"instructions": "新评分口径"}, {"providerId": provID}, {"promptTemplateId": builtinTpl}} {
		seedAutoDraft(bID, subID)
		if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID, cookie, patch); rr.Code != http.StatusOK || hasDraft(bID) {
			t.Fatalf("expected AI draft cleared on policy change %v: %d %s hasDraft=%v", patch, rr.Code, rr.Body.String(), hasDraft(bID))
		}
	}

	// 3. No-op instructions PATCH preserves AI draft; active grading task preserves AI draft.
	seedAutoDraft(bID, subID)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID, cookie, map[string]any{"instructions": "新评分口径"}); rr.Code != http.StatusOK || !hasDraft(bID) {
		t.Fatalf("expected no-op policy PATCH to preserve AI draft: %d %s hasDraft=%v", rr.Code, rr.Body.String(), hasDraft(bID))
	}
	_, _ = env.pool.Exec(ctx, `UPDATE submissions SET status='grading' WHERE id=$1`, subID)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID, cookie, map[string]any{"instructions": "运行中变更"}); rr.Code != http.StatusOK || !hasDraft(bID) {
		t.Fatalf("expected active grading task to preserve AI draft: %d %s hasDraft=%v", rr.Code, rr.Body.String(), hasDraft(bID))
	}
	_, _ = env.pool.Exec(ctx, `UPDATE submissions SET status='done' WHERE id=$1`, subID)

	// 4. Teacher-edited AI draft (updatedAt > generatedAt) is preserved across solveBeforeGrade=false & instructions change.
	seedAutoDraft(bID, subID)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID+"/draft-standard", cookie, map[string]any{
		"questions": []map[string]any{{"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "教师修订", "answerLatex": "2", "analysisLatex": "", "rubric": []any{}}},
	}); rr.Code != http.StatusOK {
		t.Fatalf("patch draft-standard: %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID, cookie, map[string]any{"solveBeforeGrade": false, "instructions": "修订后口径"}); rr.Code != http.StatusOK || !hasDraft(bID) {
		t.Fatalf("expected teacher-edited draft preserved: %d %s hasDraft=%v", rr.Code, rr.Body.String(), hasDraft(bID))
	}

	// 5. Formal-paper batch leaves draft untouched; active solving lease is cancelled when turning solveBeforeGrade=false.
	paperID, _, _ := seedWave3FormalPaper(t, env, teacherID, "1", 10)
	bFormal := env.seedBatch(teacherID, "正式卷批次", &paperID)
	seedAutoDraft(bFormal, subID)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bFormal, cookie, map[string]any{"solveBeforeGrade": false}); rr.Code != http.StatusOK || !hasDraft(bFormal) {
		t.Fatalf("expected formal-paper batch draft untouched: %d %s hasDraft=%v", rr.Code, rr.Body.String(), hasDraft(bFormal))
	}
	solvingDS, _ := json.Marshal(map[string]any{
		"status": "solving", "solvingToken": "tok-1", "solvingOwner": "job",
		"solvingStartedAt": time.Now().UTC().Format(time.RFC3339Nano),
		"updatedAt":        time.Now().UTC().Format(time.RFC3339Nano),
		"questions":        []any{},
	})
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET solve_before_grade=true, draft_standard=$2::jsonb WHERE id=$1`, bID, solvingDS)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID, cookie, map[string]any{"solveBeforeGrade": false}); rr.Code != http.StatusOK || hasDraft(bID) {
		t.Fatalf("expected active solving draft cleared on solveBeforeGrade=false: %d %s hasDraft=%v", rr.Code, rr.Body.String(), hasDraft(bID))
	}

	// 6. Teacher saving over a failed AI draft leaves generatedAt=nil so it is treated as teacher-authored and preserved.
	failedDS, _ := json.Marshal(map[string]any{
		"status": "failed", "sourceSubmissionId": subID,
		"updatedAt": "2027-01-01T00:00:00.000Z", "error": "timeout", "questions": []any{},
	})
	_, _ = env.pool.Exec(ctx, `UPDATE batches SET solve_before_grade=true, draft_standard=$2::jsonb WHERE id=$1`, bID, failedDS)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID+"/draft-standard", cookie, map[string]any{
		"questions": []map[string]any{{"no": "1", "kind": "written", "maxScore": 10, "stemLatex": "手工补录", "answerLatex": "3", "analysisLatex": "", "rubric": []any{}}},
	}); rr.Code != http.StatusOK {
		t.Fatalf("save manual draft over failed: %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bID, cookie, map[string]any{"solveBeforeGrade": false}); rr.Code != http.StatusOK || !hasDraft(bID) {
		t.Fatalf("expected manual draft saved over failed AI attempt to be preserved: %d %s hasDraft=%v", rr.Code, rr.Body.String(), hasDraft(bID))
	}
}

// @regression HB-REG-CARBON-WAVE3-20270101
func TestWave3_DeleteSubmissionAndBatch_ScrubHiddenAiReviewPG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_w3_scrub", "teacher")
	stuID, sCookie := env.createUserSession("s_w3_scrub", "student")
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'脱敏删卷班','881003',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now())`, uuid.NewString(), clsID, stuID)

	seedCorrectedMistake := func(batchID string, showAnswers bool, label string) (subID, misID, imgKey string) {
		t.Helper()
		mustExec(`UPDATE batches SET class_id=$2, published=true, show_answers=$3 WHERE id=$1`, batchID, clsID, showAnswers)
		subID = env.seedSubmission(batchID, label, "done", 1, &stuID)
		resID := env.seedResult(subID, "1", 0, ptrF(0), 10, "wrong", "ok")
		misID = uuid.NewString()
		imgKey = "mistakes/" + misID + "/corrections/hand.jpg"
		if err := env.store.Put(ctx, imgKey, sampleJPEGBytes); err != nil {
			t.Fatal(err)
		}
		corrs, _ := json.Marshal([]map[string]any{{
			"createdAt": "2027-01-01T01:00:00.000Z", "answer": "我的订正文字",
			"imageKey": imgKey, "imageMime": "image/jpeg",
			"aiReview": map[string]any{
				"verdict": "correct", "summary": "SECRET_REVIEW_SUMMARY",
				"missingPoints": []string{"SECRET_MISSING_POINT"}, "suggestMastered": true,
				"model": "gpt-4o", "checkedAt": "2027-01-01T01:01:00.000Z",
			},
		}})
		mustExec(`INSERT INTO mistakes (id, owner_id, question_result_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, corrections, created_at, updated_at)
			VALUES ($1,$2,$3,$4::jsonb,'第1题','原题','错答','SECRET_ANALYSIS_TEXT',$5::jsonb,now(),now())`,
			misID, stuID, resID, `["`+resID+`"]`, corrs)
		return subID, misID, imgKey
	}

	// 1. DELETE /api/submissions/{id} on published batch is blocked by 409; after unpublish, show_answers=false scrubs aiReview & analysis_latex while keeping student correction text and image.
	bHiddenSub := env.seedBatch(teacherID, "隐藏答案删卷批次", nil)
	subHid, misHid, imgHid := seedCorrectedMistake(bHiddenSub, false, "隐藏卷")
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subHid, tCookie, nil); rr.Code != http.StatusConflict {
		t.Fatalf("DELETE published hidden submission expected 409: %d %s", rr.Code, rr.Body.String())
	}
	mustExec(`UPDATE batches SET published=false WHERE id=$1`, bHiddenSub)
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subHid, tCookie, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("DELETE hidden submission: %d %s", rr.Code, rr.Body.String())
	}
	// Verify DB state & GET /api/student/mistakes leak nothing.
	var anal string
	var qrPtr *string
	var corrRaw []byte
	if err := env.pool.QueryRow(ctx, `SELECT analysis_latex, question_result_id, corrections FROM mistakes WHERE id=$1`, misHid).Scan(&anal, &qrPtr, &corrRaw); err != nil {
		t.Fatal(err)
	}
	if anal != "" || qrPtr != nil {
		t.Fatalf("expected analysis_latex='' and question_result_id=NULL, got anal=%q qr=%v", anal, qrPtr)
	}
	if _, err := env.store.Get(ctx, imgHid, 1024); err != nil {
		t.Fatalf("expected student correction image preserved, got err=%v", err)
	}
	rrList := env.doJSON(http.MethodGet, "/api/student/mistakes", sCookie, nil)
	if rrList.Code != http.StatusOK {
		t.Fatalf("GET /api/student/mistakes: %d %s", rrList.Code, rrList.Body.String())
	}
	body := rrList.Body.String()
	for _, secret := range []string{"SECRET_REVIEW_SUMMARY", "SECRET_MISSING_POINT", "SECRET_ANALYSIS_TEXT"} {
		if strings.Contains(body, secret) {
			t.Fatalf("student mistakes leaked %q after deleting hidden submission: %s", secret, body)
		}
	}
	if !strings.Contains(body, "我的订正文字") || !strings.Contains(body, `"verdict":"partial"`) || !strings.Contains(body, `"suggestMastered":false`) {
		t.Fatalf("expected scrubbed partial review with preserved student text, got: %s", body)
	}

	// 2. DELETE /api/batches/{id} on show_answers=false scrubs aiReview & analysis_latex too.
	bHiddenDel := env.seedBatch(teacherID, "隐藏答案删批批次", nil)
	_, misBatchHid, imgBatchHid := seedCorrectedMistake(bHiddenDel, false, "隐藏批卷")
	if rr := env.doJSON(http.MethodDelete, "/api/batches/"+bHiddenDel, tCookie, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("DELETE hidden batch: %d %s", rr.Code, rr.Body.String())
	}
	_ = env.pool.QueryRow(ctx, `SELECT analysis_latex, corrections FROM mistakes WHERE id=$1`, misBatchHid).Scan(&anal, &corrRaw)
	type corrItem struct {
		Answer   string `json:"answer"`
		AIReview struct {
			Verdict         string   `json:"verdict"`
			Summary         string   `json:"summary"`
			MissingPoints   []string `json:"missingPoints"`
			SuggestMastered bool     `json:"suggestMastered"`
		} `json:"aiReview"`
	}
	var hidCorrs []corrItem
	if err := json.Unmarshal(corrRaw, &hidCorrs); err != nil || len(hidCorrs) != 1 || anal != "" || hidCorrs[0].Answer != "我的订正文字" || hidCorrs[0].AIReview.Verdict != "partial" || hidCorrs[0].AIReview.Summary != "" || len(hidCorrs[0].AIReview.MissingPoints) != 0 || hidCorrs[0].AIReview.SuggestMastered {
		t.Fatalf("expected scrubbed batch-deleted mistake, err=%v anal=%q corr=%s", err, anal, string(corrRaw))
	}
	if _, err := env.store.Get(ctx, imgBatchHid, 1024); err != nil {
		t.Fatalf("expected correction image preserved on batch delete, got err=%v", err)
	}

	// 3. Control: DELETE /api/submissions/{id} after unpublishing show_answers=true preserves already-disclosed aiReview.
	bOpen := env.seedBatch(teacherID, "公开答案删卷批次", nil)
	subOpen, misOpen, _ := seedCorrectedMistake(bOpen, true, "公开卷")
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subOpen, tCookie, nil); rr.Code != http.StatusConflict {
		t.Fatalf("DELETE published open submission expected 409: %d %s", rr.Code, rr.Body.String())
	}
	mustExec(`UPDATE batches SET published=false WHERE id=$1`, bOpen)
	if rr := env.doJSON(http.MethodDelete, "/api/submissions/"+subOpen, tCookie, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("DELETE open submission: %d %s", rr.Code, rr.Body.String())
	}
	_ = env.pool.QueryRow(ctx, `SELECT corrections FROM mistakes WHERE id=$1`, misOpen).Scan(&corrRaw)
	var openCorrs []corrItem
	if err := json.Unmarshal(corrRaw, &openCorrs); err != nil || len(openCorrs) != 1 || openCorrs[0].AIReview.Summary != "SECRET_REVIEW_SUMMARY" || openCorrs[0].AIReview.Verdict != "correct" || !openCorrs[0].AIReview.SuggestMastered {
		t.Fatalf("expected disclosed aiReview preserved when show_answers=true, err=%v got %s", err, string(corrRaw))
	}
}
