package grading_test

import (
	"encoding/json"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
)

// @regression HB-REG-REAL-E2E-20261229
func TestRecheckRetryFailureAndRevisionGuardPG(t *testing.T) {
	e := newTestEnv(t)
	ctx := t.Context()
	owner, cookie := e.createUserSession("retry_review", "teacher")
	batch := e.seedBatch(owner, "独立复核", nil)
	sub := e.seedSubmission(batch, "答卷", "done", 1, nil)
	id := e.seedResult(sub, "1", 0, ptrF(0), 5, "wrong", "needs_review")
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := e.pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE batches SET recheck_mode='smart', ai_summary='{}', ai_summary_revision=input_revision WHERE id=$1`, batch)
	revision := func(hasSummary bool) int64 {
		t.Helper()
		var rev int64
		var cached bool
		err := e.pool.QueryRow(ctx, `SELECT input_revision, ai_summary IS NOT NULL AND ai_summary_revision=input_revision FROM batches WHERE id=$1`, batch).Scan(&rev, &cached)
		if err != nil || cached != hasSummary {
			t.Fatalf("revision=%d cached=%t: %v", rev, cached, err)
		}
		return rev
	}
	before := revision(true)
	exec(`UPDATE question_results SET status=status, score=score, recheck_status='skipped', recheck_reason='budget_exceeded' WHERE id=$1`, id)
	exec(`UPDATE submissions SET status=status, progress_text='进度' WHERE id=$1`, sub)
	if revision(true) != before {
		t.Fatal("unchanged report inputs advanced revision")
	}
	exec(`UPDATE question_results SET error_tag='reading' WHERE id=$1`, id)
	if revision(false) != before+1 {
		t.Fatal("error tag change did not invalidate the summary once")
	}

	retry := func(want int) {
		t.Helper()
		rr := e.doJSON("POST", "/api/submissions/"+sub+"/recheck", cookie, nil)
		var result struct{ Queued int }
		if rr.Code != 202 || json.Unmarshal(rr.Body.Bytes(), &result) != nil || result.Queued != want {
			t.Fatalf("retry want %d: %d %s", want, rr.Code, rr.Body)
		}
	}
	retry(1)
	// Empty retries must not exhaust the teacher's AI rate limit (12/minute).
	for range 13 {
		retry(0)
	}
	if e.countRiverJobs("regrade_question", "default") != 1 || revision(false) <= before+1 {
		t.Fatal("expected a single job and a new report revision")
	}
	var requestID string
	if err := e.pool.QueryRow(ctx, `SELECT regrade_options->>'requestId' FROM question_results WHERE id=$1`, id).Scan(&requestID); err != nil {
		t.Fatal(err)
	}
	if err := grader.FailRegradeTx(ctx, e.pool, e.store, id, requestID, "upstream timeout"); err != nil {
		t.Fatal(err)
	}
	var status, reason, comment string
	if err := e.pool.QueryRow(ctx, `SELECT recheck_status,recheck_reason,comment FROM question_results WHERE id=$1`, id).Scan(&status, &reason, &comment); err != nil || status != "failed" || reason != "timeout" || comment != "不错" {
		t.Fatalf("failed retry changed primary grade: %q %q %q: %v", status, reason, comment, err)
	}
	retry(1)
}
