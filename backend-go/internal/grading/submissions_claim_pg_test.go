package grading_test

import (
	"github.com/google/uuid"
	"strings"
	"testing"
)

// @regression HB-REG-REAL-E2E-20261229
func TestClaimCompletedSubmissionHistoryPG(t *testing.T) {
	env := newTestEnv(t)
	teacher, cookie := env.createUserSession("claim-teacher", "teacher")
	other, otherCookie := env.createUserSession("claim-other", "teacher")
	batch, first, second := seedDuplicatePageBatch(t, env, teacher)
	sid := env.seedSubmission(batch, "S01", "done", 1, nil)
	rid := env.seedResult(sid, "1", 0, ptrF(0), 5, "wrong", "ok")
	var class string
	if err := env.pool.QueryRow(t.Context(), `SELECT class_id FROM batches WHERE id=$1`, batch).Scan(&class); err != nil {
		t.Fatal(err)
	}
	foreign, empty := uuid.NewString(), uuid.NewString()
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO classes(id,owner_id,name,code,created_at)
		VALUES ($1,$2,'外班','610003',now()),($3,$4,'空班','610004',now())`, foreign, other, empty, teacher); err != nil {
		t.Fatal(err)
	}
	bp, sp := "/api/batches/"+batch, "/api/submissions/"+sid
	type body = map[string]any
	patch := func(path string, data body, want int) {
		t.Helper()
		rr := env.doJSON("PATCH", path, cookie, data)
		if rr.Code != want {
			t.Fatalf("%s %d %s", path, rr.Code, rr.Body)
		}
	}
	history := func(student string, want bool) {
		t.Helper()
		rr := env.doJSON("GET", "/api/classes/"+class+"/students/"+student+"/mistakes", cookie, nil)
		if rr.Code != 200 || strings.Contains(rr.Body.String(), rid) != want {
			t.Fatalf("history: %d %s", rr.Code, rr.Body)
		}
	}
	patch(bp, body{"classId": nil}, 200)
	patch(sp, body{"studentId": first}, 409)
	patch(bp, body{"classId": foreign}, 403)
	patch(bp, body{"classId": class, "assessmentSource": "exit_ticket", "assessmentDate": "2026-11-01"}, 200)
	if rr := env.doJSON("PATCH", sp, otherCookie, body{"studentId": first}); rr.Code != 403 {
		t.Fatalf("foreign owner: %d", rr.Code)
	}
	patch(sp, body{"studentId": other}, 409)
	patch(sp, body{"studentId": first, "label": "第 1 份"}, 200)
	patch(bp, body{"classId": empty}, 409)
	history(first, true)
	patch(sp, body{"studentId": second}, 200)
	history(first, false)
	history(second, true)
	patch(sp, body{"studentId": nil}, 200)
	history(second, false)
	patch(bp, body{"classId": empty}, 200)
}
