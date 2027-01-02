package grading_test

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// @regression HB-REG-CARBON-WAVE3-20270101
func TestCarbon_PlaceholderGuards_TerminalWriteGates_CSVUnsettled_And_DefaultSolvePG(t *testing.T) {
	env := newTestEnv(t)
	ctx := context.Background()
	teacherID, tCookie := env.createUserSession("t_carbon_3", "teacher")
	stuID, _ := env.createUserSession("s_carbon_3", "student")
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := env.pool.Exec(ctx, q, args...); err != nil {
			t.Fatalf("SQL failed: %v\n%s", err, q)
		}
	}
	clsID := uuid.NewString()
	mustExec(`INSERT INTO classes (id, owner_id, name, code, created_at) VALUES ($1,$2,'终态门禁3班','993311',now())`, clsID, teacherID)
	mustExec(`INSERT INTO memberships (id, class_id, student_id, joined_at) VALUES ($1,$2,$3,now())`, uuid.NewString(), clsID, stuID)

	// --- Fix 6 (0423-P2-1a): Placeholder questionNo blocked on create, counted in needs_review_count, blocked from ok until fixed ---
	paperID, qID, piID := seedWave3FormalPaper(t, env, teacherID, "1", 10)
	bPh := env.seedBatch(teacherID, "占位题号拦截批次", &paperID)
	subPh := env.seedSubmission(bPh, "占位卷", "done", 1, nil)
	if rr := env.doJSON(http.MethodPost, "/api/submissions/"+subPh+"/results", tCookie, map[string]any{
		"questionNo": "未识别题号", "maxScore": 5, "score": 5, "verdict": "correct",
	}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 creating placeholder questionNo, got %d %s", rr.Code, rr.Body.String())
	}
	rBound := env.seedResult(subPh, "1", 0, ptrF(10), 10, "correct", "ok")
	mustExec(`UPDATE question_results SET paper_item_id=$2, paper_question_id=$2, question_id=$3 WHERE id=$1`, rBound, piID, qID)
	// Formal-slot bound result rejects questionNo rename.
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+rBound, tCookie, map[string]any{"questionNo": "2"}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 renaming formal-slot result, got %d %s", rr.Code, rr.Body.String())
	}
	rPh := env.seedResult(subPh, "未识别题号", 1, nil, 5, "review", "needs_review")
	mustExec(`UPDATE question_results SET recheck='{"status":"pending","model":"m","agreed":false,"verdict":"correct","score":5,"maxScore":5,"stepScores":[],"errorTag":null,"issues":[],"comment":"ok","aiMeta":null,"checkedAt":"2027-01-01T00:00:00.000Z","resolvedAt":null}'::jsonb WHERE id=$1`, rPh)

	// Confirming placeholder via PATCH -> 409!
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+rPh, tCookie, map[string]any{"score": 5, "verdict": "correct"}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 settling placeholder via PATCH, got %d %s", rr.Code, rr.Body.String())
	}
	// Confirming placeholder via resolve-recheck -> 409!
	if rr := env.doJSON(http.MethodPost, "/api/results/"+rPh+"/resolve-recheck", tCookie, map[string]any{"choice": "recheck"}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 settling placeholder via resolve-recheck, got %d %s", rr.Code, rr.Body.String())
	}
	// Even if status='ok' & score!=nil, recomputeSubmissionTx counts placeholder in needs_review_count!
	mustExec(`UPDATE question_results SET status='ok', score=5, verdict='correct', recheck=NULL WHERE id=$1`, rPh)
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+rPh, tCookie, map[string]any{"comment": "备注"}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 leaving placeholder ok on PATCH, got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+rBound, tCookie, map[string]any{"comment": "触发重算"}); rr.Code != http.StatusOK {
		t.Fatalf("patch rBound: %d %s", rr.Code, rr.Body.String())
	}
	var revCnt int
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count FROM submissions WHERE id=$1`, subPh).Scan(&revCnt)
	if revCnt != 1 {
		t.Fatalf("expected placeholder counted in needs_review_count=1, got %d", revCnt)
	}
	// Duplicate rename -> 400; valid rename + confirm -> 200 and needs_review_count=0!
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+rPh, tCookie, map[string]any{"questionNo": "1"}); rr.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 renaming placeholder to duplicate '1', got %d %s", rr.Code, rr.Body.String())
	}
	if rr := env.doJSON(http.MethodPatch, "/api/results/"+rPh, tCookie, map[string]any{"questionNo": "2", "score": 5, "verdict": "correct"}); rr.Code != http.StatusOK {
		t.Fatalf("expected 200 fixing placeholder to '2' and settling, got %d %s", rr.Code, rr.Body.String())
	}
	_ = env.pool.QueryRow(ctx, `SELECT needs_review_count FROM submissions WHERE id=$1`, subPh).Scan(&revCnt)
	if revCnt != 0 {
		t.Fatalf("expected needs_review_count=0 after fixing placeholder, got %d", revCnt)
	}

	// --- Fix 7 (0822-P0-2a): Remaining 8 terminal 409 guards ---
	bTerm := env.seedBatch(teacherID, "终态8路拦截批次", nil)
	mustExec(`UPDATE batches SET class_id=$2 WHERE id=$1`, bTerm, clsID)
	// Empty batch publish -> 409!
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bTerm+"/publish", tCookie, map[string]any{"published": true}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 publishing empty batch, got %d %s", rr.Code, rr.Body.String())
	}
	subT := env.seedSubmission(bTerm, "终态卷", "done", 1, nil)
	rT1 := env.seedResult(subT, "1", 0, ptrF(6), 10, "partial", "ok")
	rT2 := env.seedResult(subT, "2", 1, ptrF(10), 10, "correct", "ok")
	// Patch before publish to obtain a valid undo token.
	rrPrePatch := env.doJSON(http.MethodPatch, "/api/results/"+rT1, tCookie, map[string]any{"score": 8, "verdict": "partial"})
	if rrPrePatch.Code != http.StatusOK {
		t.Fatalf("pre-publish patch: %d %s", rrPrePatch.Code, rrPrePatch.Body.String())
	}
	undoTok := rrPrePatch.Header().Get("X-Undo-Token")
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bTerm+"/publish", tCookie, map[string]any{"published": true}); rr.Code != http.StatusOK {
		t.Fatalf("publish bTerm: %d %s", rr.Code, rr.Body.String())
	}
	// While published: undo, patch->needs_review, split, merge, create, delete all 409!
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{"undo", http.MethodPost, "/api/results/" + rT1 + "/undo", map[string]any{"token": undoTok}},
		{"patch_review", http.MethodPatch, "/api/results/" + rT1, map[string]any{"status": "needs_review", "verdict": "review"}},
		{"split", http.MethodPost, "/api/results/" + rT1 + "/split", map[string]any{"parts": []map[string]any{{"questionNo": "1a", "maxScore": 5, "score": 5, "verdict": "correct"}, {"questionNo": "1b", "maxScore": 5, "score": 3, "verdict": "partial"}}}},
		{"merge", http.MethodPost, "/api/submissions/" + subT + "/results/merge", map[string]any{"resultIds": []string{rT1, rT2}}},
		{"create", http.MethodPost, "/api/submissions/" + subT + "/results", map[string]any{"questionNo": "3", "maxScore": 5, "score": 5, "verdict": "correct"}},
		{"delete", http.MethodDelete, "/api/results/" + rT2, nil},
	} {
		if rr := env.doJSON(tc.method, tc.path, tCookie, tc.body); rr.Code != http.StatusConflict {
			t.Fatalf("offline published %s expected 409, got %d %s", tc.name, rr.Code, rr.Body.String())
		}
	}
	// Claiming an unsettled submission on a published offline batch -> 409!
	subUnset := env.seedSubmission(bTerm, "未核清卷", "done", 1, nil)
	_ = env.seedResult(subUnset, "1", 0, nil, 10, "review", "needs_review")
	mustExec(`UPDATE submissions SET needs_review_count=1 WHERE id=$1`, subUnset)
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subUnset, tCookie, map[string]any{"studentId": stuID}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 claiming unsettled submission on published batch, got %d %s", rr.Code, rr.Body.String())
	}
	// Anomaly submission with needs_review_count=0 still blocked on claim!
	subAnomClaim := env.seedSubmission(bTerm, "异常认领卷", "done", 1, nil)
	_ = env.seedResult(subAnomClaim, "1", 0, ptrF(10), 10, "correct", "ok")
	mustExec(`UPDATE submissions SET needs_review_count=0, grading_anomalies='[{"kind":"unknown_question_no","questionNo":"9"}]'::jsonb WHERE id=$1`, subAnomClaim)
	if rr := env.doJSON(http.MethodPatch, "/api/submissions/"+subAnomClaim, tCookie, map[string]any{"studentId": stuID}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 claiming anomalous submission on published batch, got %d %s", rr.Code, rr.Body.String())
	}
	// Online batch blocks PATCH /publish!
	bOn := env.seedBatch(teacherID, "在线禁止publish", nil)
	mustExec(`UPDATE batches SET class_id=$2, published=true WHERE id=$1`, bOn, clsID)
	asgnOn := uuid.NewString()
	mustExec(`INSERT INTO assignments (id, owner_id, class_id, batch_id, title, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'禁止切publish','open',now(),now())`, asgnOn, teacherID, clsID, bOn)
	subRet := env.seedSubmission(bOn, "发还卷", "done", 1, &stuID)
	rRet1 := env.seedResult(subRet, "1", 0, ptrF(5), 10, "partial", "ok")
	rRet2 := env.seedResult(subRet, "2", 1, ptrF(10), 10, "correct", "ok")
	mustExec(`INSERT INTO assignment_submissions (id, assignment_id, student_id, submission_id, files, note, revision, state, teacher_note, submitted_at, returned_at, updated_at)
		VALUES ($1,$2,$3,$4,'[]'::jsonb,'',1,'submitted','',now(),NULL,now())`, uuid.NewString(), asgnOn, stuID, subRet)
	rrPreRetPatch := env.doJSON(http.MethodPatch, "/api/results/"+rRet1, tCookie, map[string]any{"score": 6, "verdict": "partial"})
	if rrPreRetPatch.Code != http.StatusOK {
		t.Fatalf("pre-return patch: %d %s", rrPreRetPatch.Code, rrPreRetPatch.Body.String())
	}
	retUndoTok := rrPreRetPatch.Header().Get("X-Undo-Token")
	mustExec(`UPDATE assignment_submissions SET state='returned', returned_at=now() WHERE submission_id=$1`, subRet)
	if rr := env.doJSON(http.MethodPatch, "/api/batches/"+bOn+"/publish", tCookie, map[string]any{"published": false}); rr.Code != http.StatusConflict {
		t.Fatalf("expected 409 toggling publish on online batch, got %d %s", rr.Code, rr.Body.String())
	}
	for _, tc := range []struct {
		name, method, path string
		body               any
	}{
		{"undo", http.MethodPost, "/api/results/" + rRet1 + "/undo", map[string]any{"token": retUndoTok}},
		{"patch_review", http.MethodPatch, "/api/results/" + rRet1, map[string]any{"status": "needs_review", "verdict": "review"}},
		{"split", http.MethodPost, "/api/results/" + rRet1 + "/split", map[string]any{"parts": []map[string]any{{"questionNo": "1a", "maxScore": 5, "score": 5, "verdict": "correct"}, {"questionNo": "1b", "maxScore": 5, "score": 1, "verdict": "partial"}}}},
		{"merge", http.MethodPost, "/api/submissions/" + subRet + "/results/merge", map[string]any{"resultIds": []string{rRet1, rRet2}}},
		{"create", http.MethodPost, "/api/submissions/" + subRet + "/results", map[string]any{"questionNo": "3", "maxScore": 5, "score": 5, "verdict": "correct"}},
		{"delete", http.MethodDelete, "/api/results/" + rRet2, nil},
	} {
		if rr := env.doJSON(tc.method, tc.path, tCookie, tc.body); rr.Code != http.StatusConflict {
			t.Fatalf("online returned %s expected 409, got %d %s", tc.name, rr.Code, rr.Body.String())
		}
	}

	// --- Fix 8 (0822-P1-1b): grades.csv outputs "待核" total and "" rate on unsettled / anomalous submissions ---
	rrCSV := env.doJSON(http.MethodGet, "/api/batches/"+bTerm+"/export/csv", tCookie, nil)
	if rrCSV.Code != http.StatusOK {
		t.Fatalf("csv export: %d %s", rrCSV.Code, rrCSV.Body.String())
	}
	csvRows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(rrCSV.Body.String(), "\uFEFF"))).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	rowByLabel := map[string][]string{}
	for _, row := range csvRows[1:] {
		rowByLabel[row[0]] = row
	}
	if rowByLabel["终态卷"][2] != "18" || rowByLabel["终态卷"][4] != "90.0%" {
		t.Fatalf("expected settled CSV row 18 / 90.0%%, got %v", rowByLabel["终态卷"])
	}
	if rowByLabel["未核清卷"][2] != "待核" || rowByLabel["未核清卷"][4] != "" {
		t.Fatalf("expected unsettled CSV row 待核 / '', got %v", rowByLabel["未核清卷"])
	}
	if rowByLabel["异常认领卷"][2] != "待核" || rowByLabel["异常认领卷"][4] != "" {
		t.Fatalf("expected anomalous CSV row 待核 / '', got %v", rowByLabel["异常认领卷"])
	}

	// --- Fix 9 (0822-P2-1a): Formal paper with missing ground truth defaults solveBeforeGrade=true ---
	pNoAns, qNoAns, piNoAns := uuid.NewString(), uuid.NewString(), uuid.NewString()
	mustExec(`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, page_count, status, source_kind, created_at, updated_at)
		VALUES ($1,$2,'无答案正式卷','数学','[{"key":"na.pdf","name":"na.pdf","mime":"application/pdf","bytes":10}]'::jsonb,'[]'::jsonb,1,'done','library',now(),now())`, pNoAns, teacherID)
	mustExec(`INSERT INTO questions (id, owner_id, pool_status, subject, kind, default_max_score, stem_latex, answer_latex, analysis_latex, answer_source, rubric, content_fingerprint, created_at, updated_at)
		VALUES ($1,$2,'candidate','数学','written',10,'求 x','','','none','[]'::jsonb,'fp-noans',now(),now())`, qNoAns, teacherID)
	mustExec(`INSERT INTO paper_items (id, paper_id, question_id, owner_id, order_index, no, max_score, created_at, updated_at)
		VALUES ($1,$2,$3,$4,0,'1',10,now(),now())`, piNoAns, pNoAns, qNoAns, teacherID)

	checkSBG := func(body map[string]any, want bool) {
		t.Helper()
		rr := env.doJSON(http.MethodPost, "/api/batches", tCookie, body)
		if rr.Code != http.StatusCreated {
			t.Fatalf("create batch %v: %d %s", body, rr.Code, rr.Body.String())
		}
		var out struct {
			SolveBeforeGrade bool `json:"solveBeforeGrade"`
		}
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
		if out.SolveBeforeGrade != want {
			t.Fatalf("create batch %v: solveBeforeGrade=%v, want %v", body, out.SolveBeforeGrade, want)
		}
	}
	// Missing-truth paper with solveBeforeGrade omitted -> true!
	checkSBG(map[string]any{"title": "无答案默认先解", "paperId": pNoAns}, true)
	// Explicit solveBeforeGrade=false overrides default -> false!
	checkSBG(map[string]any{"title": "无答案显式关", "paperId": pNoAns, "solveBeforeGrade": false}, false)
	// Paper with official answer -> false!
	checkSBG(map[string]any{"title": "有答案默认关", "paperId": paperID}, false)
	// Missing-truth paper with referenceText -> false!
	checkSBG(map[string]any{"title": "无答案补文本", "paperId": pNoAns, "referenceText": "1. x=2"}, false)
}
