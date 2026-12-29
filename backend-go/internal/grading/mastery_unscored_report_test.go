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

func TestMasteryManualEditsPG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("mastery_edits", "teacher")
	batch := e.seedBatch(owner, "手判", nil)
	sub := e.seedSubmission(batch, "作业", "done", 2, nil)
	id := e.seedResult(sub, "1", 0, nil, 0, "review", "needs_review")
	patch := func(body map[string]any, want string) {
		t.Helper()
		rr := e.doJSON("PATCH", "/api/results/"+id, cookie, body)
		var row grading.QuestionResultView
		if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &row) != nil || row.Verdict != want || row.Status != "ok" || row.Score == nil || *row.Score != 0 || row.MaxScore != 0 {
			t.Fatalf("patch %+v: %d %s", body, rr.Code, rr.Body)
		}
	}
	if rr := e.doJSON("PATCH", "/api/results/"+id, cookie, map[string]any{"score": 0}); rr.Code != 400 {
		t.Fatalf("zero alone settled a pending decision: %d %s", rr.Code, rr.Body)
	}
	patch(map[string]any{"verdict": "partial"}, "partial")
	for _, verdict := range []string{"wrong", "partial"} {
		patch(map[string]any{"score": 0, "verdict": verdict}, verdict)
		patch(map[string]any{"score": 0}, verdict)
	}
	parts := []map[string]any{
		{"partNo": "(1)", "score": 0, "maxScore": 0, "verdict": "correct"},
		{"partNo": "(2)", "score": 0, "maxScore": 0, "verdict": "wrong"},
	}
	raw, _ := json.Marshal(parts)
	if _, err := e.pool.Exec(context.Background(), `UPDATE question_results SET part_results=$2::jsonb WHERE id=$1`, id, raw); err != nil {
		t.Fatal(err)
	}
	patch(map[string]any{"partResults": parts}, "partial")
	parts[0]["verdict"] = "wrong"
	patch(map[string]any{"score": 0, "partResults": parts}, "wrong")
}

func TestMasteryMissingPageSplitMergePG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("mastery_split", "teacher")
	batch := e.seedBatch(owner, "拆合", nil)
	sub := e.seedSubmission(batch, "作业", "done", 2, nil)
	missing := e.seedResult(sub, "1", 0, nil, 0, "review", "needs_review")
	located := e.seedResult(sub, "2", 1, ptrF(0), 0, "correct", "ok")
	ctx := context.Background()
	markMissing := func(id string) {
		t.Helper()
		_, err := e.pool.Exec(ctx, `UPDATE question_results SET page=1,pages='[1]',anchor_y=NULL,ai_meta=NULL,teacher_overridden=false,
			comment='未检测到第 3 页答卷（疑似缺页未交），请核对或要求补拍' WHERE id=$1`, id)
		if err != nil {
			t.Fatal(err)
		}
	}
	markMissing(missing)
	if _, err := e.pool.Exec(ctx, `UPDATE question_results SET page=2,pages='[2]',answer_regions='[]' WHERE id=$1`, located); err != nil {
		t.Fatal(err)
	}
	merge := func(a, b string) grading.QuestionResultView {
		t.Helper()
		rr := e.doJSON("POST", "/api/submissions/"+sub+"/results/merge", cookie, map[string]any{"resultIds": []string{a, b}, "questionNo": "1"})
		var row grading.QuestionResultView
		if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &row) != nil {
			t.Fatal(rr.Code, rr.Body)
		}
		return row
	}
	row := merge(missing, located)
	if row.Status != "needs_review" || row.Score != nil || len(row.Pages) != 1 || row.Pages[0] != 2 || len(row.AnswerRegions) != 0 {
		t.Fatalf("missing page contributed coordinates: %+v", row)
	}
	markMissing(row.ID)
	rr := e.doJSON("POST", "/api/results/"+row.ID+"/split", cookie, map[string]any{"parts": []map[string]any{
		{"questionNo": "1(1)", "maxScore": 0, "score": 0},
		{"questionNo": "1(2)", "maxScore": 0, "verdict": "correct", "page": 2},
	}})
	var parts []grading.QuestionResultView
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &parts) != nil || len(parts) != 2 || len(parts[0].Pages) != 0 ||
		parts[0].Status != "needs_review" || parts[0].Score != nil || parts[1].Verdict != "correct" {
		t.Fatal(rr.Code, rr.Body)
	}
	rr = e.doJSON("PATCH", "/api/results/"+parts[0].ID, cookie, map[string]any{"verdict": "wrong", "score": 0})
	if rr.Code != 200 {
		t.Fatal(rr.Code, rr.Body)
	}
	row = merge(parts[0].ID, parts[1].ID)
	if row.Verdict != "partial" || row.Status != "ok" || row.Score == nil || *row.Score != 0 {
		t.Fatalf("mixed mastery merge: %+v", row)
	}
}
