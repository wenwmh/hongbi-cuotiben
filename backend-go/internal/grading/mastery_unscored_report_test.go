package grading_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

func TestMasteryStatsAndReportPG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("mastery_stats", "teacher")
	batch := e.seedBatch(owner, "掌握度", nil)
	path := "/api/batches/" + batch
	for _, verdict := range []string{"correct", "partial", "wrong", "blank"} {
		sub := e.seedSubmission(batch, verdict, "done", 1, nil)
		id := e.seedResult(sub, "1", 0, ptrF(0), 0, verdict, "ok")
		if _, err := e.pool.Exec(context.Background(), `UPDATE question_results SET assessed_topics='["几何","几何"]',error_tag='reading' WHERE id=$1`, id); err != nil {
			t.Fatal(err)
		}
	}
	type stats struct {
		ApplicableCount, AffectedStudents, WrongCount, ErrorCount int
		FullScoreRate, ErrorRate                                  float64
		ErrorTagCounts                                            map[string]int
	}
	rr := e.doJSON("GET", path+"/stats", cookie, nil)
	var summary []stats
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &summary) != nil || len(summary) != 1 || summary[0].ApplicableCount != 4 ||
		summary[0].WrongCount != 3 || summary[0].AffectedStudents != 3 || summary[0].FullScoreRate != 0.25 || summary[0].ErrorRate != 0.75 || summary[0].ErrorTagCounts["reading"] != 3 {
		t.Fatalf("stats %d %s", rr.Code, rr.Body)
	}
	rr = e.doJSON("GET", path+"/report", cookie, nil)
	var report struct{ Questions, Topics []stats }
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &report) != nil || len(report.Questions) != 1 || len(report.Topics) != 1 {
		t.Fatalf("report %d %s", rr.Code, rr.Body)
	}
	for _, row := range []stats{report.Questions[0], report.Topics[0]} {
		if row.ApplicableCount != 4 || row.ErrorCount != 3 || row.FullScoreRate != 0.25 || row.ErrorRate != 0.75 || row.AffectedStudents != 3 {
			t.Errorf("mastery %+v", row)
		}
	}
	sub := e.seedSubmission(batch, "缺页", "done", 1, nil)
	e.seedResult(sub, "1", 0, nil, 0, "review", "needs_review")
	if gate := e.doJSON("GET", path+"/report", cookie, nil); gate.Code != 409 {
		t.Errorf("unresolved report %d %s", gate.Code, gate.Body)
	}
}

func TestMasteryReportReviewCandidatesPG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("mastery_review", "teacher")
	batch := e.seedBatch(owner, "复核", nil)
	sub := e.seedSubmission(batch, "同分", "done", 1, nil)
	id := e.seedResult(sub, "1", 0, ptrF(0), 0, "wrong", "needs_review")
	_, err := e.pool.Exec(context.Background(), `UPDATE question_results SET
		recheck='{"status":"pending","verdict":"wrong","score":0,"maxScore":0,"stepScores":[]}',
		review_evidence='{"primary":"x=1","reading":"x=-1","reason":"reading_diff","alternatives":[
			{"reading":"x=2","earnedScore":0,"outcome":"wrong"},
			{"reading":"x=3","earnedScore":0,"outcome":"partial"}]}' WHERE id=$1`, id)
	if err != nil {
		t.Fatal(err)
	}
	rr := e.doJSON("GET", "/api/submissions/"+sub, cookie, nil)
	var detail struct{ Results []grading.QuestionResultView }
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &detail) != nil || len(detail.Results) != 1 {
		t.Fatal(rr.Code, rr.Body)
	}
	view := detail.Results[0]
	if view.ReviewState != "pending" || view.PrimaryReading != "x=1" || view.RecheckReading != "x=-1" || len(view.ReviewCandidates) != 2 ||
		view.ReviewCandidates[0].Key != "primary" || view.ReviewCandidates[1].Outcome != "partial" || view.ReviewCandidates[1].Key != "alternate_3" {
		t.Fatalf("reading evidence or decisions %+v", view)
	}
}

func TestMasteryReportMissingPageVsMissedReadingPG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("mastery_page", "teacher")
	batch := e.seedBatch(owner, "漏判", nil)
	sub := e.seedSubmission(batch, "作业", "done", 1, nil)
	id := e.seedResult(sub, "1", 0, nil, 0, "review", "needs_review")
	for _, tc := range []struct{ evidence, code, prompt string }{
		{"{}", "reading_diff", "AI 漏判本题，请对照答卷核对作答。"},
		{`{"reason":"missing_page"}`, "missing_page", "这道题的作答页齐全吗？"},
	} {
		_, err := e.pool.Exec(context.Background(), `UPDATE question_results SET recheck_status='skipped',
			recheck_reason='unlocated_missed',review_evidence=$2::jsonb WHERE id=$1`, id, tc.evidence)
		if err != nil {
			t.Fatal(err)
		}
		rr := e.doJSON("GET", "/api/submissions/"+sub, cookie, nil)
		var detail struct{ Results []grading.QuestionResultView }
		if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &detail) != nil || len(detail.Results) != 1 {
			t.Fatal(rr.Code, rr.Body)
		}
		view := detail.Results[0]
		if view.ReviewState != "pending" || view.ReviewReasonCode != tc.code || view.ReviewPrompt != tc.prompt || len(view.ReviewCandidates) != 0 {
			t.Fatalf("wrong review prompt: %+v", view)
		}
	}
}
