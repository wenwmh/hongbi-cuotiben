package classroom_test

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
)

func TestBulkStudentActivationAndRefreshCode_PG16(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()
	baseNow := time.Date(2026, 12, 25, 8, 0, 0, 0, time.UTC)
	f.setClock(baseNow)

	f.seedUser("t-owner", "teacher_owner", "teacher", "TeacherOwner!2026", false)
	f.seedUser("t-other", "teacher_other", "teacher", "TeacherOther!2026", false)
	f.seedUser("stu-exist", "stu_existing", "student", "ExistingPass!2026", false)
	f.seedUser("stu-joiner", "stu_joiner", "student", "JoinerPass!!2026", false)

	cT1 := f.loginAs("teacher_owner", "TeacherOwner!2026")
	cT2 := f.loginAs("teacher_other", "TeacherOther!2026")
	cExist := f.loginAs("stu_existing", "ExistingPass!2026")
	cJoiner := f.loginAs("stu_joiner", "JoinerPass!!2026")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "高三冲刺1班"}, cT1, nil))
	oldCode := cls.Code

	// 1. Bulk import: existing student + 2 brand-new students + teacher username + invalid username.
	bulk1Rec := f.doJSON(http.MethodPost, "/api/classes/"+cls.ID+"/students/bulk", map[string]any{
		"students": []any{
			map[string]any{"username": "stu_existing"},
			map[string]any{"username": "stu_new_one"},
			map[string]any{"username": "stu_new_exp"},
			map[string]any{"username": "teacher_other"},
			"bad!name",
		},
	}, cT1, nil)
	if bulk1Rec.Code != http.StatusOK {
		t.Fatalf("bulk import 1 failed: %d %s", bulk1Rec.Code, bulk1Rec.Body.String())
	}
	bulk1 := decodeRec[classroom.BulkImportStudentsResponse](t, bulk1Rec)
	if len(bulk1.AddedExisting) != 1 || bulk1.AddedExisting[0] != "stu_existing" || len(bulk1.AlreadyInClass) != 0 {
		t.Fatalf("expected addedExisting=[stu_existing] alreadyInClass=[], got %+v", bulk1)
	}
	if len(bulk1.Activations) != 2 || len(bulk1.Failed) != 2 || len(bulk1.Students) != 3 {
		t.Fatalf("unexpected bulk1 counts: %+v", bulk1)
	}

	// Re-importing existing members reports alreadyInClass and keeps existing student's password + live session untouched!
	bulk2 := decodeRec[classroom.BulkImportStudentsResponse](t, f.doJSON(http.MethodPost, "/api/classes/"+cls.ID+"/students/bulk", map[string]any{
		"usernames": []string{"stu_existing"},
	}, cT1, nil))
	if len(bulk2.AlreadyInClass) != 1 || bulk2.AlreadyInClass[0] != "stu_existing" || len(bulk2.Activations) != 0 {
		t.Fatalf("expected alreadyInClass=[stu_existing] and 0 activations on re-import, got %+v", bulk2)
	}
	if meRec := f.doJSON(http.MethodGet, "/api/me", nil, cExist, nil); meRec.Code != http.StatusOK {
		t.Fatalf("existing student session broken by bulk import: %d", meRec.Code)
	}
	_ = f.loginAs("stu_existing", "ExistingPass!2026")

	// Verify DB stores ONLY SHA-256 hash, never plaintext activation code, and new user cannot login before activation.
	act1 := bulk1.Activations[0]
	actExp := bulk1.Activations[1]
	if !strings.HasPrefix(act1.ActivateURLPath, "/login?mode=activate&username=stu_new_one&code=") {
		t.Fatalf("unexpected activateUrlPath: %s", act1.ActivateURLPath)
	}
	var storedHash string
	if err := f.pg.Pool.QueryRow(ctx, `SELECT token_hash FROM student_activation_tokens sat JOIN users u ON u.id = sat.user_id WHERE u.username = 'stu_new_one'`).Scan(&storedHash); err != nil {
		t.Fatalf("query token_hash: %v", err)
	}
	if storedHash == act1.ActivationCode || len(storedHash) != 64 {
		t.Fatalf("expected 64-hex SHA-256 token_hash, got %q", storedHash)
	}
	if badLogin := f.doJSON(http.MethodPost, "/api/auth/login", map[string]any{
		"username": "stu_new_one", "password": act1.ActivationCode,
	}, nil, nil); badLogin.Code != http.StatusUnauthorized {
		t.Fatalf("unactivated user must not log in with activation code as password: %d", badLogin.Code)
	}

	// Weak password (<12 chars) rejected without burning the activation token.
	if weak := f.doJSON(http.MethodPost, "/api/auth/activate-student", map[string]any{
		"username": "stu_new_one", "activationCode": act1.ActivationCode, "password": "short",
	}, nil, nil); weak.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on weak activation password, got %d", weak.Code)
	}
	// Cross-user token misuse rejected without burning stu_new_one's token.
	if wrongUser := f.doJSON(http.MethodPost, "/api/auth/activate-student", map[string]any{
		"username": "stu_new_exp", "activationCode": act1.ActivationCode, "password": "ActivatedPass!2026",
	}, nil, nil); wrongUser.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on wrong username for token, got %d", wrongUser.Code)
	}

	// Valid activation issues hongbi_session cookie, bumps auth_version, and burns token immediately.
	actRec := f.doJSON(http.MethodPost, "/api/auth/activate-student", map[string]any{
		"username":       "stu_new_one",
		"activationCode": act1.ActivationCode,
		"password":       "ActivatedPass!2026",
	}, nil, nil)
	if actRec.Code != http.StatusOK {
		t.Fatalf("activate-student failed: %d %s", actRec.Code, actRec.Body.String())
	}
	actBody := decodeRec[httpx.ActivateStudentResponse](t, actRec)
	if actBody.User.Username != "stu_new_one" || actBody.Username != "stu_new_one" || actBody.JoinedClass == nil || actBody.JoinedClass.ID != cls.ID {
		t.Fatalf("unexpected activate response: %+v", actBody)
	}
	var cNewStu *http.Cookie
	for _, c := range actRec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			cNewStu = c
		}
	}
	if cNewStu == nil {
		t.Fatal("expected hongbi_session cookie on student activation")
	}
	if myCls := decodeRec[[]classroom.StudentClassView](t, f.doJSON(http.MethodGet, "/api/student/classes", nil, cNewStu, nil)); len(myCls) != 1 || myCls[0].ID != cls.ID {
		t.Fatalf("activated student should see class membership immediately: %+v", myCls)
	}

	// Replay of consumed activation code MUST fail 400!
	if replay := f.doJSON(http.MethodPost, "/api/auth/activate-student", map[string]any{
		"username": "stu_new_one", "activationCode": act1.ActivationCode, "password": "AnotherPass!!2026",
	}, nil, nil); replay.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on replaying consumed activation code, got %d", replay.Code)
	}

	// Expired token (>7 days) MUST fail 400!
	f.setClock(baseNow.Add(7*24*time.Hour + time.Minute))
	if expRec := f.doJSON(http.MethodPost, "/api/auth/activate-student", map[string]any{
		"username": "stu_new_exp", "activationCode": actExp.ActivationCode, "password": "ExpiredPass!!2026",
	}, nil, nil); expRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on expired 7-day activation code, got %d", expRec.Code)
	}
	f.setClock(baseNow)

	// 2. Issue #121: POST /api/classes/{id}/refresh-code RBAC + old code invalidation + member preservation.
	if r := f.doJSON(http.MethodPost, "/api/classes/"+cls.ID+"/refresh-code", nil, cT2, nil); r.Code != http.StatusForbidden {
		t.Fatalf("other teacher refresh-code expected 403, got %d", r.Code)
	}
	if r := f.doJSON(http.MethodPost, "/api/classes/"+cls.ID+"/refresh-code", nil, cNewStu, nil); r.Code != http.StatusForbidden {
		t.Fatalf("student refresh-code expected 403, got %d", r.Code)
	}
	refRec := f.doJSON(http.MethodPost, "/api/classes/"+cls.ID+"/refresh-code", nil, cT1, nil)
	if refRec.Code != http.StatusOK {
		t.Fatalf("owner refresh-code failed: %d %s", refRec.Code, refRec.Body.String())
	}
	refOut := decodeRec[classroom.RefreshClassCodeResponse](t, refRec)
	if refOut.JoinCode == "" || refOut.JoinCode == oldCode || refOut.Class.Code != refOut.JoinCode {
		t.Fatalf("expected fresh 6-digit joinCode != %s, got %+v", oldCode, refOut)
	}
	if oldJoin := f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": oldCode}, cJoiner, nil); oldJoin.Code != http.StatusBadRequest {
		t.Fatalf("old joinCode %s must fail after refresh, got %d", oldCode, oldJoin.Code)
	}
	if newJoin := f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": refOut.JoinCode}, cJoiner, nil); newJoin.Code != http.StatusOK {
		t.Fatalf("new joinCode %s failed: %d %s", refOut.JoinCode, newJoin.Code, newJoin.Body.String())
	}
	roster := decodeRec[[]classroom.UserView](t, f.doJSON(http.MethodGet, "/api/classes/"+cls.ID+"/students", nil, cT1, nil))
	if len(roster) != 4 {
		t.Fatalf("expected 4 class members preserved + newly joined, got %d", len(roster))
	}
}

func TestDueAtClockSemanticsAndCommentAntiLeak_PG16(t *testing.T) {
	f := newClassroomFixture(t, false)
	ctx := context.Background()

	dueTime := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	f.setClock(dueTime.Add(-1 * time.Hour))

	f.seedUser("t-due", "teacher_due", "teacher", "TeacherDue!!2026", false)
	f.seedUser("s-due", "student_due", "student", "StudentDue!!2026", false)
	cT := f.loginAs("teacher_due", "TeacherDue!!2026")
	cS := f.loginAs("student_due", "StudentDue!!2026")

	cls := decodeRec[classroom.ClassView](t, f.doJSON(http.MethodPost, "/api/classes", map[string]any{"name": "截止与防泄测试班"}, cT, nil))
	f.doJSON(http.MethodPost, "/api/student/classes/join", map[string]any{"classCode": cls.Code}, cS, nil)

	// A. Assignment without dueAt -> isLate=false even days later.
	asgnNoDue := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "无截止作业",
	}, cT, nil))
	f.setClock(dueTime.Add(48 * time.Hour))
	subNoDue := decodeRec[classroom.StudentSubmitResponse](t, f.doMultipart("/api/student/assignments/"+asgnNoDue.ID+"/submit", nil, []multipartFileSpec{
		{Field: "files", Filename: "a.jpg", Mime: "image/jpeg", Data: tinyJPG},
	}, cS))
	if subNoDue.IsLate || !subNoDue.AllowLate {
		t.Fatalf("no-dueAt submission must have isLate=false allowLate=true, got %+v", subNoDue)
	}

	// B. Assignment with dueAt & allowLate=true (default): before due -> exact due -> after due.
	f.setClock(dueTime.Add(-30 * time.Minute))
	asgnSoft := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "允许补交作业", "dueAt": dueTime.Format(time.RFC3339Nano),
		"allowResubmit": true, "showAnswers": false,
	}, cT, nil))

	// Exact dueAt boundary (now == dueAt) -> NOT late!
	f.setClock(dueTime)
	subExact := decodeRec[classroom.StudentSubmitResponse](t, f.doMultipart("/api/student/assignments/"+asgnSoft.ID+"/submit", nil, []multipartFileSpec{
		{Field: "files", Filename: "exact.jpg", Mime: "image/jpeg", Data: tinyJPG},
	}, cS))
	if subExact.IsLate {
		t.Fatalf("submission at exact dueAt timestamp must NOT be marked late, got %+v", subExact)
	}

	// 1 millisecond after dueAt -> allowed with isLate=true, reflected in detail, list, and submissions.is_late!
	f.setClock(dueTime.Add(time.Millisecond))
	subLate := decodeRec[classroom.StudentSubmitResponse](t, f.doMultipart("/api/student/assignments/"+asgnSoft.ID+"/submit", nil, []multipartFileSpec{
		{Field: "files", Filename: "late.jpg", Mime: "image/jpeg", Data: tinyJPG},
	}, cS))
	if !subLate.IsLate || !subLate.AllowLate {
		t.Fatalf("submission after dueAt with allowLate=true must have isLate=true, got %+v", subLate)
	}
	detLate := decodeRec[classroom.StudentAssignmentDetailView](t, f.doJSON(http.MethodGet, "/api/student/assignments/"+asgnSoft.ID, nil, cS, nil))
	if !detLate.IsLate || !detLate.AllowLate || detLate.Submission == nil || !detLate.Submission.IsLate || !detLate.CanSubmit {
		t.Fatalf("detail view inconsistent with late submission state: %+v", detLate)
	}

	// C. Assignment with dueAt & allowLate=false -> rejected with 409 after dueAt and canSubmit=false!
	f.setClock(dueTime.Add(-10 * time.Minute))
	asgnStrict := decodeRec[classroom.AssignmentDetailView](t, f.doJSON(http.MethodPost, "/api/assignments", map[string]any{
		"classId": cls.ID, "title": "严禁迟交作业", "dueAt": dueTime.Format(time.RFC3339Nano), "allowLate": false,
	}, cT, nil))
	f.setClock(dueTime.Add(time.Second))
	detStrict := decodeRec[classroom.StudentAssignmentDetailView](t, f.doJSON(http.MethodGet, "/api/student/assignments/"+asgnStrict.ID, nil, cS, nil))
	if detStrict.CanSubmit || detStrict.AllowLate {
		t.Fatalf("expected canSubmit=false allowLate=false past deadline, got %+v", detStrict)
	}
	rejRec := f.doMultipart("/api/student/assignments/"+asgnStrict.ID+"/submit", nil, []multipartFileSpec{
		{Field: "files", Filename: "late.jpg", Mime: "image/jpeg", Data: tinyJPG},
	}, cS)
	if rejRec.Code != http.StatusConflict || !strings.Contains(rejRec.Body.String(), "作业已截止") {
		t.Fatalf("expected 409 作业已截止 when allowLate=false past dueAt, got %d %s", rejRec.Code, rejRec.Body.String())
	}

	// D. Issue #110: Grade & return asgnSoft (freeform + subpart results) with showAnswers=false -> verify zero comment leak!
	if gRec := f.doJSON(http.MethodPost, "/api/assignments/"+asgnSoft.ID+"/grade", nil, cT, nil); gRec.Code != http.StatusOK {
		t.Fatalf("grade asgnSoft: %d %s", gRec.Code, gRec.Body.String())
	}
	var subID string
	var dbSubIsLate bool
	if err := f.pg.Pool.QueryRow(ctx, `SELECT s.id, s.is_late FROM submissions s JOIN assignment_submissions a ON a.submission_id = s.id WHERE a.assignment_id = $1 AND a.student_id = 's-due'`, asgnSoft.ID).Scan(&subID, &dbSubIsLate); err != nil {
		t.Fatalf("query graded submission: %v", err)
	}
	if !dbSubIsLate {
		t.Fatal("expected submissions.is_late = true propagated from late assignment_submission")
	}

	f.mustExec(`UPDATE submissions SET status = 'done', page_count = 1, total_score = 3, max_score = 20, needs_review_count = 0 WHERE id = $1`, subID)
	f.mustExec(`UPDATE assignment_submissions SET state = 'graded' WHERE assignment_id = $1 AND student_id = 's-due'`, asgnSoft.ID)
	// Seed 1 composite question with partResults[].comment/aiComment/feedback + 1 freeform direct-graded question with answer-leaking comment.
	f.mustExec(`INSERT INTO question_results (
		id, submission_id, order_index, question_no, page, pages, verdict, score, max_score, status,
		student_answer_latex, comment, part_results, updated_at
	) VALUES
	('qr-comp', $1, 0, '1', 1, '[1]'::jsonb, 'partial', 3, 10, 'ok', 'x=1',
	 '主评语泄密：正确答案应为 x=-4',
	 '[{"partId":"p1","no":"(1)","score":3,"maxScore":5,"verdict":"partial","comment":"小问泄密：导数为 2x+8","aiComment":"AI小问答案 x=-4","feedback":"采分点答案 x=-4","stepScores":[{"step":"求导","score":3,"maxScore":5,"note":"漏常数8"}]}]'::jsonb,
	 now()),
	('qr-free', $1, 1, '2', 1, '[1]'::jsonb, 'wrong', 0, 10, 'ok', '选A',
	 '自由直批泄密：本题正确选项是 C，解析为勾股定理 3-4-5',
	 '[]'::jsonb,
	 now())`, subID)

	if rRec := f.doJSON(http.MethodPost, "/api/assignments/"+asgnSoft.ID+"/return", nil, cT, nil); rRec.Code != http.StatusOK {
		t.Fatalf("return asgnSoft: %d %s", rRec.Code, rRec.Body.String())
	}

	hiddenRaw := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgnSoft.ID, nil, cS, nil)
	hiddenBody := hiddenRaw.Body.String()
	for _, secret := range []string{"x=-4", "2x+8", "正确选项是 C", "勾股定理 3-4-5", "漏常数8"} {
		if strings.Contains(hiddenBody, secret) {
			t.Fatalf("showAnswers=false leaked %q in student assignment detail: %s", secret, hiddenBody)
		}
	}
	hiddenView := decodeRec[classroom.StudentAssignmentDetailView](t, hiddenRaw)
	if len(hiddenView.Feedback.Results) != 2 || hiddenView.Feedback.Results[0].Score == nil || *hiddenView.Feedback.Results[0].Score != 3 || hiddenView.Feedback.Results[0].Verdict != "partial" {
		t.Fatalf("expected safe score/verdict summary preserved when showAnswers=false: %+v", hiddenView.Feedback.Results)
	}

	mistakesRaw := f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cS, nil).Body.String()
	for _, secret := range []string{"x=-4", "2x+8", "正确选项是 C", "勾股定理 3-4-5"} {
		if strings.Contains(mistakesRaw, secret) {
			t.Fatalf("showAnswers=false leaked %q in GET /api/student/mistakes: %s", secret, mistakesRaw)
		}
	}

	// Toggle showAnswers=true -> full comments and part comments immediately restore!
	f.doJSON(http.MethodPatch, "/api/assignments/"+asgnSoft.ID, map[string]any{"showAnswers": true}, cT, nil)
	shownBody := f.doJSON(http.MethodGet, "/api/student/assignments/"+asgnSoft.ID, nil, cS, nil).Body.String()
	for _, want := range []string{"正确答案应为 x=-4", "导数为 2x+8", "正确选项是 C"} {
		if !strings.Contains(shownBody, want) {
			t.Fatalf("showAnswers=true failed to restore %q: %s", want, shownBody)
		}
	}
}
