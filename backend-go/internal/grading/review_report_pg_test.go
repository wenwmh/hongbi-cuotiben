package grading_test

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

func TestReviewDecisionAndReportPG(t *testing.T) {
	e := newTestEnv(t)
	teacher, cookie := e.createUserSession("review_t", "teacher")
	student, _ := e.createUserSession("review_s", "student")
	batch := e.seedBatch(teacher, "讲评", nil)
	sub := e.seedSubmission(batch, "学生甲", "done", 1, &student)
	rid := e.seedResult(sub, "18", 0, ptrF(3), 4, "partial", "needs_review")
	ctx := context.Background()
	if _, err := e.pool.Exec(ctx, `UPDATE question_results SET
 recheck='{"status":"pending","score":4,"maxScore":4,"verdict":"correct","comment":"读作负一","stepScores":[]}',
 review_evidence='{"primary":"x=1","reading":"x=-1","alternatives":[{"reading":"x=0","outcome":"wrong","earnedScore":0,"rationale":"有涂改"}]}',
 assessed_topics='["函数","函数"]' WHERE id=$1`, rid); err != nil {
		t.Fatal(err)
	}
	detail := func() grading.QuestionResultView {
		rr := e.doJSON("GET", "/api/submissions/"+sub, cookie, nil)
		var d struct{ Results []grading.QuestionResultView }
		if json.Unmarshal(rr.Body.Bytes(), &d) != nil || len(d.Results) != 1 {
			t.Fatal(rr.Body.String())
		}
		return d.Results[0]
	}
	checkGate := func(want string) {
		t.Helper()
		rr := e.doJSON("GET", "/api/batches/"+batch, cookie, nil)
		var d grading.BatchDetailView
		if err := json.Unmarshal(rr.Body.Bytes(), &d); err != nil {
			t.Fatal(err)
		}
		gate := d.ReportGate
		if gate.CanGenerate != (want == "") || want != "" && (len(gate.Blockers) != 1 || gate.Blockers[0].State != want || gate.Blockers[0].ResultID != rid || gate.Blockers[0].QuestionNo != "18") {
			t.Fatalf("gate %+v", gate)
		}
		report := e.doJSON("GET", "/api/batches/"+batch+"/report", cookie, nil)
		if want == "" && report.Code != 200 || want != "" && report.Code != 409 {
			t.Fatal(report.Code, report.Body.String())
		}
	}
	v := detail()
	if len(v.ReviewCandidates) != 3 || v.ReviewCandidates[1].Key != "alternate" || v.RecheckReading != "x=-1" {
		t.Fatalf("readings %+v", v)
	}
	checkGate("pending")
	path := "/api/results/" + rid
	for _, step := range []struct{ action, state string }{{"defer", "deferred"}, {"request-retake", "retake_requested"}, {"resume", "pending"}} {
		rr := e.doJSON("POST", path+"/resolve-recheck", cookie, map[string]string{"action": step.action, "expectedUpdatedAt": v.UpdatedAt})
		if rr.Code != 200 {
			t.Fatal(rr.Code, rr.Body.String())
		}
		checkGate(step.state)
		v = detail()
	}
	results := make(chan *httptest.ResponseRecorder, 2)
	for _, key := range []string{"alternate", "primary"} {
		go func() {
			results <- e.doJSON("POST", path+"/resolve-recheck", cookie, map[string]string{"candidateKey": key, "expectedUpdatedAt": v.UpdatedAt})
		}()
	}
	a, b := <-results, <-results
	if a.Code == 409 {
		a, b = b, a
	}
	if a.Code != 200 || b.Code != 409 {
		t.Fatalf("race %d %d %s %s", a.Code, b.Code, a.Body.String(), b.Body.String())
	}
	checkGate("")
	var restored string
	for range 2 {
		rr := e.doJSON("POST", path+"/undo", cookie, map[string]string{"token": a.Header().Get("X-Undo-Token")})
		if rr.Code != 200 {
			t.Fatal(rr.Code, rr.Body.String())
		}
		current := detail()
		if restored != "" && current.UpdatedAt != restored {
			t.Fatal("undo replay mutated the grade")
		}
		restored = current.UpdatedAt
	}
	checkGate("pending")
	rr := e.doJSON("POST", path+"/resolve-recheck", cookie, map[string]string{"candidateKey": "alternate", "expectedUpdatedAt": restored})
	if rr.Code != 200 || detail().StudentAnswerLatex != "x=-1" || *detail().Score != 4 {
		t.Fatal(rr.Code, rr.Body.String())
	}
	checkGate("")
	var published, answers bool
	if err := e.pool.QueryRow(ctx, `SELECT published,show_answers FROM batches WHERE id=$1`, batch).Scan(&published, &answers); err != nil || published || answers {
		t.Fatalf("report altered release flags %v", err)
	}
}

func TestPartStepAndTopicReportPG(t *testing.T) {
	e := newTestEnv(t)
	teacher, cookie := e.createUserSession("step_t", "teacher")
	batch := e.seedBatch(teacher, "讲评", nil)
	sub := e.seedSubmission(batch, "甲", "done", 1, nil)
	rid := e.seedResult(sub, "1", 0, ptrF(3), 5, "partial", "needs_review")
	ctx := context.Background()
	var updated time.Time
	if err := e.pool.QueryRow(ctx, `UPDATE question_results SET part_results='[{"partId":"a","partNo":"(1)","score":3,"maxScore":5,"verdict":"partial","stepScores":[{"stepId":"s","step":"列式","score":3,"maxScore":5}]}]',
 assessed_topics='["A","A","B"]' WHERE id=$1 RETURNING updated_at`, rid).Scan(&updated); err != nil {
		t.Fatal(err)
	}
	for _, points := range []float64{-1, 6, 3.25, 3.5} {
		rr := e.doJSON("PATCH", "/api/results/"+rid, cookie, map[string]any{"expectedUpdatedAt": updated.Format(time.RFC3339Nano), "partStepUpdate": map[string]any{"partId": "a", "stepId": "s", "score": points}})
		if points != 3.5 && rr.Code != 400 || points == 3.5 && rr.Code != 200 {
			t.Fatal(rr.Code, rr.Body.String())
		}
	}
	second := e.seedResult(sub, "2", 1, ptrF(5), 5, "correct", "ok")
	if _, err := e.pool.Exec(ctx, `UPDATE question_results SET assessed_topics='["A"]' WHERE id=$1`, second); err != nil {
		t.Fatal(err)
	}
	rr := e.doJSON("GET", "/api/batches/"+batch+"/report", cookie, nil)
	var report struct {
		Topics []struct {
			Topic                                         string
			ApplicableCount, AffectedStudents, ErrorCount int
			ErrorRate                                     float64
		}
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &report); err != nil || len(report.Topics) != 2 {
		t.Fatal(rr.Code, rr.Body.String())
	}
	a := report.Topics[1]
	if report.Topics[0].Topic != "B" || a.Topic != "A" || a.ApplicableCount != 2 || a.AffectedStudents != 1 || a.ErrorCount != 1 || a.ErrorRate != .5 {
		t.Fatal(rr.Body.String())
	}
	var score float64
	if err := e.pool.QueryRow(ctx, `SELECT score FROM question_results WHERE id=$1`, rid).Scan(&score); err != nil || score != 3.5 {
		t.Fatal(score, err)
	}
}
