package classroom_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/classroom"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B3_OnboardingInPlaceUpgradeAndDuplicateMergePG(t *testing.T) {
	f := newClassroomFixture(t, false)
	f.seedUser("t-a", "teacher_w2b3_a", "teacher", "TeacherPass!2026", false)
	f.seedUser("t-b", "teacher_w2b3_b", "teacher", "TeacherPass!2026", false)
	cTA := f.loginAs("teacher_w2b3_a", "TeacherPass!2026")

	f.mustExec(`INSERT INTO classes(id,owner_id,name,code,created_at) VALUES
		('cls-a','t-a','高二(1)班','112233',now()),
		('cls-b','t-b','外校班','445566',now())`)

	// 1. Other teacher's internal roster_% student with display_name="林知夏" MUST NOT cause a global conflict for Teacher A!
	otherRosterID := "roster-other-" + uuid.NewString()
	f.mustExec(`INSERT INTO users(id,username,display_name,role,password_hash,auth_version,disabled,prefs,created_at)
		VALUES($1,$2,'林知夏','student','unusable',1,false,'{}'::jsonb,now())`, otherRosterID, "roster_"+uuid.NewString())
	f.mustExec(`INSERT INTO memberships(id,class_id,student_id,joined_at,allow_password_reset)
		VALUES($1,'cls-b',$2,now(),false)`, uuid.NewString(), otherRosterID)

	// 2. Teacher A's own class cls-a already has an internal roster_% student "丁晨曦" with a submission and a mistake!
	rosterDingID := "roster-ding-" + uuid.NewString()
	f.mustExec(`INSERT INTO users(id,username,display_name,role,password_hash,auth_version,disabled,prefs,created_at)
		VALUES($1,$2,'丁晨曦','student','unusable',1,false,'{}'::jsonb,now())`, rosterDingID, "roster_"+uuid.NewString())
	f.mustExec(`INSERT INTO memberships(id,class_id,student_id,joined_at,allow_password_reset)
		VALUES($1,'cls-a',$2,now(),false)`, uuid.NewString(), rosterDingID)
	f.mustExec(`INSERT INTO batches(id,owner_id,class_id,title,published,show_answers,created_at)
		VALUES('b-pre','t-a','cls-a','开学摸底',true,true,now())`)
	f.mustExec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,status,created_at,updated_at)
		VALUES('sub-pre','b-pre',$1,'丁晨曦','[]','done',now(),now())`, rosterDingID)
	f.mustExec(`INSERT INTO question_results(id,submission_id,order_index,question_no,verdict,score,max_score,status,student_answer_latex,updated_at)
		VALUES('qr-pre','sub-pre',0,'1','wrong',0,5,'ok','x=9',now())`)
	f.mustExec(`INSERT INTO mistakes(id,owner_id,question_result_id,history_result_ids,attempt_count,title,stem_latex,student_wrong_latex,created_at,updated_at)
		VALUES('m-pre',$1,'qr-pre','["qr-pre"]',1,'第 1 题','x+1=2','x=9',now(),now())`, rosterDingID)

	// Preview onboarding both "林知夏" (no conflict from cls-b's roster_%) and "丁晨曦" (in-place upgrade in cls-a).
	rrPrev := f.doJSON(http.MethodPost, "/api/classes/cls-a/students/onboard", map[string]any{
		"internal": false,
		"preview":  true,
		"students": []map[string]any{
			{"displayName": "林知夏", "username": "linzhixia"},
			{"displayName": "丁晨曦", "username": "dingchenxi2027"},
		},
	}, cTA, nil)
	if rrPrev.Code != http.StatusOK {
		t.Fatalf("onboard preview: %d %s", rrPrev.Code, rrPrev.Body.String())
	}
	var prevRows []struct {
		Username          string `json:"username"`
		Status            string `json:"status"`
		Reason            string `json:"reason"`
		TemporaryPassword string `json:"temporaryPassword"`
	}
	_ = json.Unmarshal(rrPrev.Body.Bytes(), &prevRows)
	if len(prevRows) != 2 || prevRows[0].Status != "new" || prevRows[0].Reason != "" {
		t.Fatalf("expected 林知夏 clean new without cross-teacher roster conflict, got %+v", prevRows)
	}
	if prevRows[1].Status != "new" || prevRows[1].Reason != "将为本班已有档案开通登录账号" {
		t.Fatalf("expected 丁晨曦 marked for in-place upgrade, got %+v", prevRows[1])
	}

	// Execute onboarding (preview: false) -> upgrades rosterDingID in-place!
	rrCommit := f.doJSON(http.MethodPost, "/api/classes/cls-a/students/onboard", map[string]any{
		"internal": false,
		"preview":  false,
		"students": []map[string]any{
			{"displayName": "林知夏", "username": "linzhixia"},
			{"displayName": "丁晨曦", "username": "dingchenxi2027"},
		},
	}, cTA, nil)
	if rrCommit.Code != http.StatusOK {
		t.Fatalf("onboard commit: %d %s", rrCommit.Code, rrCommit.Body.String())
	}
	_ = json.Unmarshal(rrCommit.Body.Bytes(), &prevRows)
	if prevRows[1].Status != "created" || prevRows[1].TemporaryPassword == "" {
		t.Fatalf("expected created with temporaryPassword on in-place upgrade, got %+v", prevRows[1])
	}
	var liveUser string
	var allowReset bool
	var dingCount int
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT username FROM users WHERE id=$1`, rosterDingID).Scan(&liveUser)
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT allow_password_reset FROM memberships WHERE class_id='cls-a' AND student_id=$1`, rosterDingID).Scan(&allowReset)
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT count(*) FROM memberships m JOIN users u ON u.id=m.student_id WHERE m.class_id='cls-a' AND u.display_name='丁晨曦'`).Scan(&dingCount)
	if liveUser != "dingchenxi2027" || !allowReset || dingCount != 1 {
		t.Fatalf("expected same user.id upgraded in-place without duplicate student, got username=%q allowReset=%v count=%d", liveUser, allowReset, dingCount)
	}
	// Upgraded student can immediately log in with temporaryPassword, clear temporary flag, and still owns m-pre!
	cDing := f.loginAs("dingchenxi2027", prevRows[1].TemporaryPassword)
	f.mustExec(`UPDATE users SET temporary_password_expires_at=NULL WHERE id=$1`, rosterDingID)
	rrStuM := f.doJSON(http.MethodGet, "/api/student/mistakes", nil, cDing, nil)
	if rrStuM.Code != http.StatusOK || !strings.Contains(rrStuM.Body.String(), "m-pre") {
		t.Fatalf("upgraded student lost prior mistake m-pre: %d %s", rrStuM.Code, rrStuM.Body.String())
	}

	// 3. Same-class duplicate merge: POST /api/classes/{id}/students/{sourceId}/merge
	f.mustExec(`INSERT INTO questions(id,owner_id,pool_status,stem_latex,answer_source,created_at,updated_at)
		VALUES('q-shared','t-a','verified','Shared Q','teacher',now(),now())`)
	dupRosterID := "roster-dup-" + uuid.NewString()
	f.mustExec(`INSERT INTO users(id,username,display_name,role,password_hash,auth_version,disabled,prefs,created_at)
		VALUES($1,$2,'丁晨曦(扫描分身)','student','unusable',1,false,'{}'::jsonb,now())`, dupRosterID, "roster_"+uuid.NewString())
	f.mustExec(`INSERT INTO memberships(id,class_id,student_id,joined_at,allow_password_reset)
		VALUES($1,'cls-a',$2,now(),false)`, uuid.NewString(), dupRosterID)

	// Same-batch collision -> 409
	f.mustExec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,status,created_at,updated_at)
		VALUES('sub-collide','b-pre',$1,'丁晨曦','[]','done',now(),now())`, dupRosterID)
	rrCollide := f.doJSON(http.MethodPost, "/api/classes/cls-a/students/"+dupRosterID+"/merge", map[string]any{
		"targetStudentId": rosterDingID,
	}, cTA, nil)
	if rrCollide.Code != http.StatusConflict {
		t.Fatalf("expected 409 on same-batch submission collision, got %d %s", rrCollide.Code, rrCollide.Body.String())
	}

	// Move sub-collide to a separate batch b-second + seed overlapping question_id mistake on both students -> merge deduplicates!
	f.mustExec(`INSERT INTO batches(id,owner_id,class_id,title,published,show_answers,created_at)
		VALUES('b-second','t-a','cls-a','周测二',true,true,now())`)
	f.mustExec(`UPDATE submissions SET batch_id='b-second' WHERE id='sub-collide'`)
	f.mustExec(`INSERT INTO question_results(id,submission_id,question_id,order_index,question_no,verdict,score,max_score,status,student_answer_latex,updated_at)
		VALUES('qr-second','sub-collide','q-shared',0,'2','wrong',0,5,'ok','x=7',now())`)
	f.mustExec(`UPDATE mistakes SET question_id='q-shared' WHERE id='m-pre'`)
	f.mustExec(`INSERT INTO mistakes(id,owner_id,question_id,question_result_id,history_result_ids,attempt_count,title,stem_latex,student_wrong_latex,corrections,created_at,updated_at)
		VALUES('m-dup',$1,'q-shared','qr-second','["qr-second"]',1,'第 2 题','Shared Q','x=7','[{"createdAt":"2027-01-01T00:00:00.000Z","answer":"订正A"}]'::jsonb,now(),now())`, dupRosterID)

	// Merging active login account as source -> 409
	rrActiveSrc := f.doJSON(http.MethodPost, "/api/classes/cls-a/students/"+rosterDingID+"/merge", map[string]any{
		"targetStudentId": dupRosterID,
	}, cTA, nil)
	if rrActiveSrc.Code != http.StatusConflict {
		t.Fatalf("expected 409 when source has active login account, got %d %s", rrActiveSrc.Code, rrActiveSrc.Body.String())
	}

	rrMerge := f.doJSON(http.MethodPost, "/api/classes/cls-a/students/"+dupRosterID+"/merge", map[string]any{
		"targetStudentId": rosterDingID,
	}, cTA, nil)
	if rrMerge.Code != http.StatusOK {
		t.Fatalf("merge duplicate student failed: %d %s", rrMerge.Code, rrMerge.Body.String())
	}
	var mergeResp classroom.MergeClassStudentResponse
	_ = json.Unmarshal(rrMerge.Body.Bytes(), &mergeResp)
	if mergeResp.MergedSubmissions != 1 || mergeResp.MergedMistakes != 1 {
		t.Fatalf("expected mergedSubmissions=1 mergedMistakes=1, got %+v", mergeResp)
	}
	var subOwner string
	var dupExists bool
	var targetMistakeCnt int
	var mergedAttemptCnt int
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT student_id FROM submissions WHERE id='sub-collide'`).Scan(&subOwner)
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT EXISTS(SELECT 1 FROM users WHERE id=$1)`, dupRosterID).Scan(&dupExists)
	_ = f.pg.Pool.QueryRow(context.Background(), `SELECT count(*), coalesce(max(attempt_count),0) FROM mistakes WHERE owner_id=$1`, rosterDingID).Scan(&targetMistakeCnt, &mergedAttemptCnt)
	if subOwner != rosterDingID || dupExists || targetMistakeCnt != 1 || mergedAttemptCnt != 2 {
		t.Fatalf("unexpected post-merge state: subOwner=%q dupExists=%v mistakes=%d attempts=%d", subOwner, dupExists, targetMistakeCnt, mergedAttemptCnt)
	}
}

// @invariant HB-INV-SHIFTLEFT-CONTRACTS
func TestWave2B3_MultiSourceFilterDiagnosticsAndZeroAILeakPG(t *testing.T) {
	var mu sync.Mutex
	var lastPDFAnnotations string
	annotateCalls := 0
	pyUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/pdf/annotate" {
			_ = r.ParseMultipartForm(16 << 20)
			mu.Lock()
			annotateCalls++
			lastPDFAnnotations = r.FormValue("annotations")
			mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write([]byte("%PDF-1.4\n%%EOF\n"))
	}))
	t.Cleanup(pyUpstream.Close)

	f := newClassroomFixture(t, false)
	pyCli, err := pytools.NewClient(pytools.Config{BaseURL: pyUpstream.URL})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pyCli.Close)
	cfg := *f.srv.Config()
	cfg.PyToolsURL = pyUpstream.URL
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: &cfg, Pool: f.pg.Pool, Box: f.srv.SecretBox(), Storage: f.store, PyTools: pyCli,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { httpx.CloseM3BHubs(srv); httpx.CloseM2CHubs(srv) })
	f.srv = srv

	f.seedUser("t-leak", "teacher_w2b3_leak", "teacher", "TeacherPass!2026", false)
	f.seedUser("s-leak", "student_w2b3_leak", "student", "StudentPass!2026", false)
	f.seedUser("s-empty", "student_w2b3_empty", "student", "StudentPass!2026", false)
	cT := f.loginAs("teacher_w2b3_leak", "TeacherPass!2026")
	cS := f.loginAs("student_w2b3_leak", "StudentPass!2026")

	f.mustExec(`INSERT INTO classes(id,owner_id,name,code,created_at) VALUES('cls-ms','t-leak','多源诊断班','998877',now())`)
	f.mustExec(`INSERT INTO memberships(id,class_id,student_id,joined_at) VALUES('m1','cls-ms','s-leak',now()),('m2','cls-ms','s-empty',now())`)

	// 1. Multi-select source filtering (homework, exit_ticket, exam) + Class Diagnostics even when s-empty has 0 bound submissions!
	f.mustExec(`INSERT INTO questions(id,owner_id,pool_status,stem_latex,answer_source,created_at,updated_at) VALUES
		('q-hw','t-leak','verified','HW-STEM','teacher',now(),now()),
		('q-et','t-leak','verified','ET-STEM','teacher',now(),now()),
		('q-ex','t-leak','verified','EX-STEM','teacher',now(),now())`)
	for _, tc := range []struct{ id, date, src, qid string }{
		{"hw", "2026-03-01", "homework", "q-hw"},
		{"et", "2026-03-02", "exit_ticket", "q-et"},
		{"ex", "2026-03-03", "exam", "q-ex"},
	} {
		f.mustExec(`INSERT INTO batches(id,owner_id,class_id,title,published,show_answers,assessment_date,assessment_source,created_at)
			VALUES($1,'t-leak','cls-ms',$2,true,true,$3::text::date,$4,now())`, "b-"+tc.id, "批次-"+tc.id, tc.date, tc.src)
		f.mustExec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,status,created_at,updated_at)
			VALUES($1,$2,'s-leak','生','[]','done',now(),now())`, "sub-"+tc.id, "b-"+tc.id)
		f.mustExec(`INSERT INTO question_results(id,submission_id,question_id,order_index,question_no,verdict,score,max_score,status,student_answer_latex,updated_at)
			VALUES($1,$2,$3,0,'1','wrong',0,5,'ok','err',now())`, "qr-"+tc.id, "sub-"+tc.id, tc.qid)
		f.mustExec(`INSERT INTO mistakes(id,owner_id,question_id,question_result_id,history_result_ids,attempt_count,title,stem_latex,student_wrong_latex,created_at,updated_at)
			VALUES($1,'s-leak',$2,$3,jsonb_build_array($3::text),1,'错题',$4,'err',now(),now())`, "mk-"+tc.id, tc.qid, "qr-"+tc.id, strings.ToUpper(tc.id)+"-STEM")
	}
	// Seed one batch with 1 pending-review submission and 2 unbound submissions to verify Diagnostics on s-empty (0 bound submissions)!
	f.mustExec(`INSERT INTO batches(id,owner_id,class_id,title,published,created_at)
		VALUES('b-pend','t-leak','cls-ms','待复核批次',false,now() + interval '1 minute')`)
	f.mustExec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,status,needs_review_count,created_at,updated_at) VALUES
		('sub-pend-1','b-pend',NULL,'S01','[]','done',1,now(),now()),
		('sub-unbound-2','b-pend',NULL,'S02','[]','done',0,now(),now())`)

	emptyView := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON(http.MethodGet, "/api/classes/cls-ms/students/s-empty/mistakes", nil, cT, nil))
	if len(emptyView.Items) != 0 || emptyView.Diagnostics == nil ||
		emptyView.Diagnostics.PendingReviewSubmissions != 1 ||
		emptyView.Diagnostics.PendingReviewBatches != 1 ||
		emptyView.Diagnostics.FirstPendingBatchID != "b-pend" ||
		emptyView.Diagnostics.UnboundSubmissions != 2 {
		t.Fatalf("unexpected Diagnostics on empty student mistakes view: %+v (diag=%+v)", emptyView, emptyView.Diagnostics)
	}

	for _, tc := range []struct {
		query string
		want  int
	}{
		{"?source=homework,exit_ticket", 2},
		{"?source=homework,exam", 2},
		{"?source=exit_ticket,exam", 2},
		{"?source=homework,exit_ticket,exam", 3},
	} {
		clsView := decodeRec[classroom.ClassStudentMistakesResponse](t, f.doJSON(http.MethodGet, "/api/classes/cls-ms/students/s-leak/mistakes"+tc.query, nil, cT, nil))
		if len(clsView.Items) != tc.want {
			t.Fatalf("class mistakes %s: want %d items, got %d", tc.query, tc.want, len(clsView.Items))
		}
		stuItems := decodeRec[[]classroom.StudentMistakeView](t, f.doJSON(http.MethodGet, "/api/student/mistakes"+tc.query, nil, cS, nil))
		if len(stuItems) != tc.want {
			t.Fatalf("student mistakes %s: want %d items, got %d", tc.query, tc.want, len(stuItems))
		}
	}
	if rr := f.doJSON(http.MethodGet, "/api/student/mistakes?source=homework,bogus", nil, cS, nil); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid multi-source, got %d", rr.Code)
	}

	// 2. Zero AI Derived Field Leakage on GET /api/student/assignments/{id} & export.pdf + auto cache invalidation when question verified!
	if err := f.store.Put(context.Background(), "src/ans.jpg", []byte("fake-jpg")); err != nil {
		t.Fatal(err)
	}
	f.mustExec(`INSERT INTO papers(id,owner_id,title,subject,source_files,answer_files,status,source_kind,created_at,updated_at)
		VALUES('p-unv','t-leak','未审AI卷','数学','[]'::jsonb,'[]'::jsonb,'done','upload',now(),now())`)
	f.mustExec(`INSERT INTO questions(id,owner_id,pool_status,subject,kind,default_max_score,has_answer_conflict,stem_latex,answer_latex,analysis_latex,answer_source,rubric,created_at,updated_at)
		VALUES('q-unv','t-leak','candidate','数学','written',10,true,'求极限','SECRET_ANS','SECRET_ANAL','ai_generated','[{"id":"r1","step":"SECRET_RUBRIC","points":10}]'::jsonb,now(),now())`)
	f.mustExec(`INSERT INTO paper_items(id,paper_id,question_id,owner_id,order_index,no,max_score,created_at,updated_at)
		VALUES('pi-unv','p-unv','q-unv','t-leak',0,'1',10,now(),now())`)
	f.mustExec(`INSERT INTO batches(id,owner_id,class_id,paper_id,title,published,show_answers,created_at)
		VALUES('b-unv','t-leak','cls-ms','p-unv','未审发还作业',true,true,now())`)
	f.mustExec(`INSERT INTO assignments(id,owner_id,class_id,batch_id,title,status,created_at,updated_at)
		VALUES('asgn-unv','t-leak','cls-ms','b-unv','未审发还作业','open',now(),now())`)
	f.mustExec(`INSERT INTO submissions(id,batch_id,student_id,label,source_files,page_count,status,total_score,max_score,created_at,updated_at)
		VALUES('sub-unv','b-unv','s-leak','生','[{"key":"src/ans.jpg","name":"ans.jpg","mime":"image/jpeg","bytes":8}]'::jsonb,1,'done',4,10,now(),now())`)
	f.mustExec(`INSERT INTO assignment_submissions(id,assignment_id,student_id,submission_id,state,files,submitted_at,returned_at,updated_at)
		VALUES('as-unv','asgn-unv','s-leak','sub-unv','returned','[{"key":"src/ans.jpg","name":"ans.jpg","mime":"image/jpeg","bytes":8}]'::jsonb,now(),now(),now())`)
	f.mustExec(`INSERT INTO question_results(id,submission_id,paper_item_id,paper_question_id,question_id,order_index,question_no,page,pages,verdict,score,max_score,status,student_answer_latex,comment,step_scores,part_results,updated_at)
		VALUES('qr-unv','sub-unv','pi-unv','pi-unv','q-unv',0,'1',1,'[1]'::jsonb,'partial',4,10,'ok','x=1','SECRET_AI_COMMENT','[{"step":"SECRET_STEP_NAME","score":4,"maxScore":10,"note":"SECRET_STEP_NOTE"}]'::jsonb,'[{"partNo":"1","score":4,"maxScore":10,"verdict":"partial","comment":"SECRET_PART_COMMENT"}]'::jsonb,now())`)

	// Check student assignment detail leaks ZERO unverified AI derived fields!
	rrAsgn := f.doJSON(http.MethodGet, "/api/student/assignments/asgn-unv", nil, cS, nil)
	if rrAsgn.Code != http.StatusOK {
		t.Fatalf("GET student assignment: %d %s", rrAsgn.Code, rrAsgn.Body.String())
	}
	asgnBody := rrAsgn.Body.String()
	for _, secret := range []string{"SECRET_ANS", "SECRET_ANAL", "SECRET_RUBRIC", "SECRET_AI_COMMENT", "SECRET_STEP_NAME", "SECRET_STEP_NOTE", "SECRET_PART_COMMENT"} {
		if strings.Contains(asgnBody, secret) {
			t.Fatalf("student assignment feedback leaked %q on unverified AI question: %s", secret, asgnBody)
		}
	}

	// Check student export.pdf?mode=detailed suppresses StepScores, Comment, and PartResults comment!
	rrPDF1 := f.doJSON(http.MethodGet, "/api/student/assignments/asgn-unv/export.pdf?mode=detailed", nil, cS, nil)
	if rrPDF1.Code != http.StatusOK {
		t.Fatalf("student export.pdf (unverified): %d %s", rrPDF1.Code, rrPDF1.Body.String())
	}
	mu.Lock()
	annUnv := lastPDFAnnotations
	callsAfter1 := annotateCalls
	mu.Unlock()
	for _, secret := range []string{"SECRET_AI_COMMENT", "SECRET_STEP_NAME", "SECRET_STEP_NOTE", "SECRET_PART_COMMENT"} {
		if strings.Contains(annUnv, secret) {
			t.Fatalf("student export.pdf leaked %q on unverified AI question: %s", secret, annUnv)
		}
	}
	// Second student PDF request while still unverified hits cache (annotateCalls stays 1).
	rrPDFHit := f.doJSON(http.MethodGet, "/api/student/assignments/asgn-unv/export.pdf?mode=detailed", nil, cS, nil)
	if rrPDFHit.Code != http.StatusOK {
		t.Fatalf("student export.pdf cached: %d", rrPDFHit.Code)
	}
	mu.Lock()
	callsAfterHit := annotateCalls
	mu.Unlock()
	if callsAfterHit != callsAfter1 {
		t.Fatalf("expected student PDF cache hit before question verification, calls=%d -> %d", callsAfter1, callsAfterHit)
	}

	// Now teacher verifies the source question in DB -> trustDigest MUST change, automatically invalidating old PDF cache!
	f.mustExec(`UPDATE questions SET pool_status='verified', answer_source='teacher', has_answer_conflict=false, updated_at=now() + interval '5 seconds' WHERE id='q-unv'`)
	rrPDFVerified := f.doJSON(http.MethodGet, "/api/student/assignments/asgn-unv/export.pdf?mode=detailed", nil, cS, nil)
	if rrPDFVerified.Code != http.StatusOK {
		t.Fatalf("student export.pdf after verify: %d %s", rrPDFVerified.Code, rrPDFVerified.Body.String())
	}
	mu.Lock()
	annVer := lastPDFAnnotations
	callsAfterVer := annotateCalls
	mu.Unlock()
	if callsAfterVer != callsAfterHit+1 || !strings.Contains(annVer, "SECRET_STEP_NAME") {
		t.Fatalf("expected PDF cache auto-invalidated after verifying question and detailed step printed, calls=%d ann=%s", callsAfterVer, annVer)
	}
}
