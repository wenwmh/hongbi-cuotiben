package classroom_test

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestRemediation_P0_1_AiReviewAndPartsAntiLeak_PG16(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	now := time.Date(2026, 12, 25, 9, 0, 0, 0, time.UTC)
	f.setClock(now)

	f.seedUser("t-rem1", "t_rem1", "teacher", "TeacherRem1!2026", false)
	f.seedUser("s-rem1", "s_rem1", "student", "StudentRem1!2026", false)
	cT := f.loginAs("t_rem1", "TeacherRem1!2026")
	cS := f.loginAs("s_rem1", "StudentRem1!2026")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "脱敏回归班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS, nil)

	f.mustExec(`INSERT INTO questions (
		id, owner_id, pool_status, subject, kind, default_max_score, stem_latex,
		parts, answer_latex, analysis_latex, answer_source, figure_mode, rubric, created_at, updated_at
	) VALUES (
		'q-rem1', 't-rem1', 'verified', '数学', 'written', 10, '求 $x+2=5$ 的解',
		'[{"id":"p1","partNo":"(1)","stemLatex":"移项","maxScore":5,"answerLatex":"x=3","analysisLatex":"5-2=3","comment":"PART_COMMENT_SECRET_31","aiComment":"PART_AICOMMENT_SECRET_32","feedback":"PART_FEEDBACK_SECRET_33"}]'::jsonb,
		'x=3', '移项得 x=3', 'official', 'auto', '[]'::jsonb, $1, $1
	)`, now)
	f.mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, status, source_kind, created_at, updated_at)
		VALUES ('p-rem1', 't-rem1', '脱敏测试卷', '数学', '[{"key":"p.pdf","name":"p.pdf","mime":"application/pdf","bytes":50}]'::jsonb, 'done', 'library', $1, $1)`, now)
	f.mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ('pi-rem1', 'p-rem1', 'q-rem1', 't-rem1', 0, '1', 10, $1, $1)`, now)

	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "P0-1脱敏作业", "paperId": "p-rem1", "showAnswers": false,
	}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/assignments/"+asgn.ID+"/submit", map[string]any{
		"files": []map[string]any{{"name": "a.png", "mime": "image/png", "data": base64.StdEncoding.EncodeToString(tinyPNG)}},
	}, cS, nil)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/grade", nil, cT, nil)

	var subID string
	_ = f.pg.Pool.QueryRow(ctx, `SELECT submission_id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = 's-rem1'`, asgn.ID).Scan(&subID)
	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 2, max_score = 10 WHERE id = $1`, subID)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1 AND student_id = 's-rem1'`, asgn.ID)
	f.mustExec(`INSERT INTO question_results (id, submission_id, paper_question_id, paper_item_id, question_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ('qr-rem1', $1, 'pi-rem1', 'pi-rem1', 'q-rem1', 0, '1', 1, '[1]'::jsonb, 'wrong', 2, 10, 'ok', 'x=7', 'MAIN_SECRET_30', $2)`, subID, now)
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/return", nil, cT, nil)

	f.mustExec(`UPDATE mistakes SET corrections = '[{"createdAt":"2026-12-25T09:05:00.000Z","answer":"x=4","aiReview":{"verdict":"partial","summary":"AIREVIEW_SUMMARY_SECRET_34","missingPoints":["MISSING_POINT_SECRET_35"],"suggestMastered":false,"model":"gpt-4o","checkedAt":"2026-12-25T09:05:02.000Z"}}]'::jsonb WHERE owner_id = 's-rem1'`)

	misRec := f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil)
	if misRec.Code != http.StatusOK {
		t.Fatalf("GET /api/student/mistakes: %d %s", misRec.Code, misRec.Body.String())
	}
	body := misRec.Body.String()
	for _, secret := range []string{
		"MAIN_SECRET_30", "PART_COMMENT_SECRET_31", "PART_AICOMMENT_SECRET_32",
		"PART_FEEDBACK_SECRET_33", "AIREVIEW_SUMMARY_SECRET_34", "MISSING_POINT_SECRET_35",
	} {
		if strings.Contains(body, secret) {
			t.Fatalf("showAnswers=false leaked %s in student mistakes: %s", secret, body)
		}
	}

	// Flip showAnswers=true -> aiReview.summary & missingPoints are immediately restored.
	f.doJSON(http.MethodPatch, "/api/assignments/"+asgn.ID, map[string]any{"showAnswers": true}, cT, nil)
	shownBody := f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil).Body.String()
	if !strings.Contains(shownBody, "AIREVIEW_SUMMARY_SECRET_34") || !strings.Contains(shownBody, "MISSING_POINT_SECRET_35") {
		t.Fatalf("expected showAnswers=true to restore aiReview summary & missingPoints: %s", shownBody)
	}
}

func TestRemediation_P0_2_P1_5_P2_3_HintFailClosedOnMetaDraftStdAndImageSanitize_PG16(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	now := time.Date(2026, 12, 25, 11, 0, 0, 0, time.UTC)
	f.setClock(now)

	f.seedUser("t-rem2", "t_rem2", "teacher", "TeacherRem2!2026", false)
	f.seedUser("s-rem2", "s_rem2", "student", "StudentRem2!2026", false)
	cS := f.loginAs("s_rem2", "StudentRem2!2026")

	f.mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ('cls-rem2', 't-rem2', '提示守卫班', '889900', $1)`, now)
	f.mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ('mb-rem2', 'cls-rem2', 's-rem2', $1)`, now)
	encKey, _ := f.box.Seal("sk-shared-rem2", "prov-rem2")
	f.mustExec(`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, shared, encrypted_key, input_cost, output_cost, created_at)
		VALUES ('prov-rem2', 't-rem2', '共享辅导', 'openai-completions', 'https://api.example.com/v1', 'gpt-4o-mini', 'off', true, $1, 1.0, 2.0, $2)`, encKey, now)

	svc := httpx.ClassroomService(f.srv)
	if svc == nil {
		t.Fatal("ClassroomService not mounted")
	}
	svc.SetStudentHintHooks(f.box, nil, func(_ context.Context, _ agent.RunRequest) (*agent.RunResult, error) {
		return &agent.RunResult{Data: map[string]any{"hint": "先观察未知数系数"}}, nil
	}, nil)

	// 1. P0-2: Mistake with orphaned/missing question_result_id OR unreturned history_result_ids MUST fail closed with 403!
	f.mustExec(`INSERT INTO batches (id, owner_id, title, published, show_answers, draft_standard, created_at)
		VALUES ('b-unret2', 't-rem2', '未发还自由卷', false, false,
		'{"status":"ready","questions":[{"no":"1","stemLatex":"求 3x+17=0","answerLatex":"-17/3"}]}'::jsonb, $1)`, now)
	f.mustExec(`INSERT INTO submissions (id, batch_id, student_id, label, source_files, page_count, status, created_at, updated_at)
		VALUES ('sub-unret2', 'b-unret2', 's-rem2', 's_rem2', '[]'::jsonb, 1, 'done', $1, $1)`, now)
	f.mustExec(`INSERT INTO question_results (id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status, student_answer_latex, comment, updated_at)
		VALUES ('qr-unret2', 'sub-unret2', 0, '1', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', 'x=5', '', $1)`, now)

	// Case A: question_result_id is NULL, but history_result_ids references unreturned qr-unret2 -> must be 403!
	f.mustExec(`INSERT INTO mistakes (id, owner_id, history_result_ids, title, stem_latex, student_wrong_latex, analysis_latex, figure_mode, corrections, similar_items, attempt_count, normalized_text, created_at, updated_at)
		VALUES ('mis-hist-unret', 's-rem2', '["qr-unret2"]'::jsonb, '第1题', '求 3x+17=0', 'x=5', '', 'auto', '[]'::jsonb, '[]'::jsonb, 1, '3x+17=0', $1, $1)`, now)
	if r := f.doJSON(http.MethodPost, "/api/student/mistakes/mis-hist-unret/hint", map[string]any{"step": 1}, cS, nil); r.Code != http.StatusForbidden {
		t.Fatalf("expected 403 fail-closed when history_result_ids points to unreturned batch, got %d %s", r.Code, r.Body.String())
	}

	// Publish batch so mistake becomes visible with showAnswers=false and draft_standard secret "-17/3".
	f.mustExec(`UPDATE batches SET published = true WHERE id = 'b-unret2'`)
	f.mustExec(`UPDATE mistakes SET question_result_id = 'qr-unret2' WHERE id = 'mis-hist-unret'`)

	// 2. P2-3: Corrupt fake-PNG header & mismatched MIME must be rejected 400 BEFORE consuming daily quota!
	corruptPNG := base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\nCORRUPT_NOT_AN_IMAGE_PAYLOAD"))
	if r := f.doJSON(http.MethodPost, "/api/student/mistakes/mis-hist-unret/hint", map[string]any{
		"step":             1,
		"draftImageBase64": corruptPNG,
	}, cS, nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for corrupt fake-PNG header, got %d %s", r.Code, r.Body.String())
	}
	if r := f.doJSON(http.MethodPost, "/api/student/mistakes/mis-hist-unret/hint", map[string]any{
		"step":             1,
		"draftImageMime":   "image/png",
		"draftImageBase64": base64.StdEncoding.EncodeToString(tinyJPG),
	}, cS, nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for mismatched declared MIME vs magic bytes, got %d %s", r.Code, r.Body.String())
	}
	var usedBefore int
	_ = f.pg.Pool.QueryRow(ctx, `SELECT COALESCE((SELECT request_count FROM ai_usage_quotas WHERE scope_key = 'user:s-rem2'), 0)`).Scan(&usedBefore)
	if usedBefore != 0 {
		t.Fatalf("corrupt/mismatched draft image must not consume student daily quota, used=%d", usedBefore)
	}

	// 3. P1-5a: Multi-turn partial failure calling req.OnMeta on turn 1 then failing turn 2 MUST record tokens & USD!
	svc.SetStudentHintHooks(f.box, nil, func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		if req.OnMeta != nil {
			req.OnMeta(agent.AIMeta{CallID: "turn-1", InputTokens: 400, OutputTokens: 100, CostUsd: 0.35})
		}
		return nil, errors.New("turn 2 validation failed")
	}, nil)
	failRec := f.doJSON(http.MethodPost, "/api/student/mistakes/mis-hist-unret/hint", map[string]any{"step": 1}, cS, nil)
	if failRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on multi-turn failure, got %d %s", failRec.Code, failRec.Body.String())
	}
	var tokSum int64
	var costSum float64
	if err := f.pg.Pool.QueryRow(ctx, `SELECT total_tokens, estimated_cost_usd FROM ai_usage_quotas WHERE scope_key = 'user:s-rem2'`).Scan(&tokSum, &costSum); err != nil {
		t.Fatalf("scan ai_usage_quotas: %v", err)
	}
	if tokSum != 500 || costSum < 0.34 {
		t.Fatalf("expected OnMeta turn-1 usage (500 tokens, $0.35) recorded despite turn-2 error, got tokens=%d cost=%f", tokSum, costSum)
	}

	// 4. P1-5b: Freeform batches.draft_standard secret "-17/3" MUST be scrubbed if leaked by model!
	svc.SetStudentHintHooks(f.box, nil, func(_ context.Context, req agent.RunRequest) (*agent.RunResult, error) {
		if len(req.Pages) != 1 || req.Pages[0].MimeType != "image/jpeg" {
			t.Errorf("expected normalized JPEG draft image, got %+v", req.Pages)
		}
		return &agent.RunResult{
			Data: map[string]any{"hint": "把 17 移到右边除以 3 可得 -17/3", "nextStepHint": "核对 -17/3"},
			Meta: agent.AIMeta{CallID: "turn-ok", InputTokens: 50, OutputTokens: 20, CostUsd: 0.01},
		}, nil
	}, nil)
	okRec := f.doJSON(http.MethodPost, "/api/student/mistakes/mis-hist-unret/hint", map[string]any{
		"step":             2,
		"draftImageMime":   "image/png",
		"draftImageBase64": base64.StdEncoding.EncodeToString(tinyPNG),
	}, cS, nil)
	if okRec.Code != http.StatusOK || strings.Contains(okRec.Body.String(), "-17/3") {
		t.Fatalf("expected 200 with draft_standard secret -17/3 scrubbed, got %d %s", okRec.Code, okRec.Body.String())
	}
}

func TestRemediation_P1_2_DueAtRecalculatesIsLateAndActivationRotation_PG16(t *testing.T) {
	f := newClassroomFixture(t, true)
	ctx := context.Background()
	t0 := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	f.setClock(t0)

	f.seedUser("adm-r3", "adm_r3", "admin", "AdminRem3!2026", false)
	f.seedUser("t-r3", "t_r3", "teacher", "TeacherRem3!2026", false)
	cAdm := f.loginAs("adm_r3", "AdminRem3!2026")
	cT := f.loginAs("t_r3", "TeacherRem3!2026")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "重算与激活班"}, cT, nil))

	// 1. P2-1 + P1-4: Bulk-import bob -> re-import bob rotates code -> remove bob from class -> bob activates without resurrecting into class!
	b1 := decodeRec[classroom.BulkImportStudentsResponse](t, f.doJSON(http.MethodPost, "/api/classes/"+cls.ID+"/students/bulk", map[string]any{
		"usernames": []string{"bob_rot", "carol_adm"},
	}, cT, nil))
	if len(b1.Activations) != 2 {
		t.Fatalf("expected 2 initial activations, got %+v", b1)
	}
	bobOldCode := b1.Activations[0].ActivationCode
	carolCode := b1.Activations[1].ActivationCode
	var bobID, carolID string
	for _, st := range b1.Students {
		if st.Username == "bob_rot" {
			bobID = st.ID
		} else if st.Username == "carol_adm" {
			carolID = st.ID
		}
	}

	b2 := decodeRec[classroom.BulkImportStudentsResponse](t, f.doJSON(http.MethodPost, "/api/classes/"+cls.ID+"/students/bulk", map[string]any{
		"usernames": []string{"bob_rot"},
	}, cT, nil))
	if len(b2.Activations) != 1 || b2.Activations[0].ActivationCode == bobOldCode {
		t.Fatalf("expected re-import of unactivated bob_rot to rotate activation code, got %+v", b2)
	}
	bobNewCode := b2.Activations[0].ActivationCode
	if r := f.doJSON(http.MethodPost, "/api/auth/activate-student", map[string]any{
		"username": "bob_rot", "activationCode": bobOldCode, "password": "BobPassword2026!",
	}, nil, nil); r.Code != http.StatusBadRequest {
		t.Fatalf("rotated-out old code must fail 400, got %d", r.Code)
	}

	// Teacher removes bob_rot BEFORE bob activates -> activation succeeds with joinedClass=nil and does NOT resurrect membership!
	if r := f.doJSON(http.MethodDelete, "/api/classes/"+cls.ID+"/students/"+bobID, nil, cT, nil); r.Code != http.StatusNoContent {
		t.Fatalf("remove bob_rot: %d", r.Code)
	}
	actBob := f.doJSON(http.MethodPost, "/api/auth/activate-student", map[string]any{
		"username": "bob_rot", "activationCode": bobNewCode, "password": "BobPassword2026!",
	}, nil, nil)
	if actBob.Code != http.StatusOK || !strings.Contains(actBob.Body.String(), `"joinedClass":null`) {
		t.Fatalf("expected bob activation 200 with joinedClass:null, got %d %s", actBob.Code, actBob.Body.String())
	}
	rosterAfter := decodeRec[[]classroom.UserView](t, f.doJSON(http.MethodGet, "/api/classes/"+cls.ID+"/students", nil, cT, nil))
	for _, u := range rosterAfter {
		if u.ID == bobID {
			t.Fatal("removed student bob_rot resurrected into class upon activation!")
		}
	}

	// 2. P1-3: Admin sets carol_adm password -> revokes unused carolCode so third party cannot hijack carol_adm!
	if r := f.doJSON(http.MethodPatch, "/api/admin/users/"+carolID, map[string]any{"password": "AdminSetCarolPass2026!"}, cAdm, nil); r.Code != http.StatusOK {
		t.Fatalf("admin reset carol password: %d %s", r.Code, r.Body.String())
	}
	if r := f.doJSON(http.MethodPost, "/api/auth/activate-student", map[string]any{
		"username": "carol_adm", "activationCode": carolCode, "password": "AttackerHijackPass2026!",
	}, nil, nil); r.Code != http.StatusBadRequest {
		t.Fatalf("expected revoked activation token after admin password reset to fail 400, got %d", r.Code)
	}
	cCarol := f.loginAs("carol_adm", "AdminSetCarolPass2026!")

	// 3. Review 2 P1-2 (#109): PATCH dueAt recalculates is_late across both assignment_submissions and submissions!
	due10 := t0.Format(time.RFC3339)
	asgn := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "截止重算作业", "dueAt": due10, "allowLate": true,
	}, cT, nil))

	f.setClock(t0.Add(5 * time.Minute)) // 10:05 -> late!
	sub1 := decodeRec[classroom.StudentSubmitResponse](t, f.doJSON(http.MethodPost, "/api/student/assignments/"+asgn.ID+"/submit", map[string]any{
		"files": []map[string]any{{"name": "c.png", "mime": "image/png", "data": base64.StdEncoding.EncodeToString(tinyPNG)}},
	}, cCarol, nil))
	if !sub1.IsLate {
		t.Fatal("expected initial 10:05 submission against 10:00 dueAt to be isLate=true")
	}
	f.doJSON(http.MethodPost, "/api/assignments/"+asgn.ID+"/grade", nil, cT, nil)

	// Teacher extends dueAt to 12:00 -> existing 10:05 submission must become isLate=false in both tables & views!
	due12 := t0.Add(2 * time.Hour).Format(time.RFC3339)
	detExt := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPatch, "/api/assignments/"+asgn.ID, map[string]any{
		"dueAt": due12,
	}, cT, nil))
	if len(detExt.Roster) != 1 || detExt.Roster[0].IsLate {
		t.Fatalf("expected roster[0].IsLate=false after extending dueAt to 12:00, got %+v", detExt.Roster)
	}
	var asubLate, subLate bool
	_ = f.pg.Pool.QueryRow(ctx, `
		SELECT asub.is_late, s.is_late
		FROM assignment_submissions asub
		JOIN submissions s ON s.id = asub.submission_id
		WHERE asub.assignment_id = $1 AND asub.student_id = $2`, asgn.ID, carolID).Scan(&asubLate, &subLate)
	if asubLate || subLate {
		t.Fatalf("expected both assignment_submissions.is_late and submissions.is_late = false, got %v / %v", asubLate, subLate)
	}

	// Shorten dueAt to 10:01 -> flips back to true; clear dueAt to null -> flips to false!
	detShort := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPatch, "/api/assignments/"+asgn.ID, map[string]any{
		"dueAt": t0.Add(1 * time.Minute).Format(time.RFC3339),
	}, cT, nil))
	if !detShort.Roster[0].IsLate {
		t.Fatal("expected roster[0].IsLate=true after shortening dueAt to 10:01")
	}
	detClear := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPatch, "/api/assignments/"+asgn.ID, map[string]any{
		"dueAt": nil,
	}, cT, nil))
	if detClear.Roster[0].IsLate {
		t.Fatal("expected roster[0].IsLate=false after clearing dueAt to null")
	}
}
