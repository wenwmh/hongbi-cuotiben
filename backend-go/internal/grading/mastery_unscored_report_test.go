package grading_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

func TestMasteryCreateResultPG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("mastery_create", "teacher")
	sub := e.seedSubmission(e.seedBatch(owner, "手动补录", nil), "作业", "done", 1, nil)
	for _, tc := range []struct {
		body    map[string]any
		verdict string
	}{
		{map[string]any{"questionNo": "1", "maxScore": 0}, "review"},
		{map[string]any{"questionNo": "2", "maxScore": 0, "score": 0}, "review"},
		{map[string]any{"questionNo": "3", "maxScore": 0, "verdict": "partial"}, "partial"},
		{map[string]any{"questionNo": "4", "maxScore": 0, "score": 0, "verdict": "wrong"}, "wrong"},
		{map[string]any{"questionNo": "5", "maxScore": 5, "score": 5}, "correct"},
	} {
		rr := e.doJSON("POST", "/api/submissions/"+sub+"/results", cookie, tc.body)
		var row grading.QuestionResultView
		if rr.Code != 201 || json.Unmarshal(rr.Body.Bytes(), &row) != nil || row.Verdict != tc.verdict {
			t.Fatalf("create %+v: %d %s", tc.body, rr.Code, rr.Body)
		}
		if tc.verdict == "review" {
			if row.Status != "needs_review" || row.Score != nil || row.MaxScore != 0 {
				t.Errorf("unconfirmed creation %+v", row)
			}
		} else if row.Status != "ok" || row.Score == nil || *row.Score != row.MaxScore {
			t.Errorf("unexpected settled grade %+v", row)
		}
	}
}

func TestReviewProjectionEqualTotalDetailsPG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("projection_detail", "teacher")
	batch := e.seedBatch(owner, "同总分复核", nil)
	s1 := grading.StepScoreItem{StepID: "s1", Step: "列式", Score: 5, MaxScore: 5}
	s2 := grading.StepScoreItem{StepID: "s2", Step: "计算", MaxScore: 5}
	p1 := grader.GradedPartResult{PartNo: "(1)", Score: ptrF(5), MaxScore: 5, Verdict: "correct"}
	p2 := grader.GradedPartResult{PartNo: "(2)", Score: ptrF(0), MaxScore: 5, Verdict: "wrong"}
	steps := []grading.StepScoreItem{s1, s2}
	parts := []grader.GradedPartResult{p1, p2}
	s1.Score, s2.Score = 0, 5
	p1.Score, p2.Score = p2.Score, p1.Score
	p1.Verdict, p2.Verdict = p2.Verdict, p1.Verdict
	for _, tc := range []struct {
		name                         string
		primarySteps, alternateSteps []grading.StepScoreItem
		primaryParts, alternateParts []grader.GradedPartResult
		want                         int
	}{
		{"步骤调分", steps, []grading.StepScoreItem{s1, s2}, nil, nil, 2},
		{"小问调分", nil, nil, parts, []grader.GradedPartResult{p1, p2}, 2},
		{"仅步骤顺序改变", steps, []grading.StepScoreItem{steps[1], steps[0]}, nil, nil, 1},
		{"仅小问顺序改变", nil, nil, parts, []grader.GradedPartResult{parts[1], parts[0]}, 1},
	} {
		sub := e.seedSubmission(batch, tc.name, "done", 1, nil)
		id := e.seedResult(sub, "1", 0, ptrF(5), 10, "partial", "needs_review")
		rc := grading.QuestionRecheck{Status: "pending", Verdict: "partial", Score: ptrF(5), MaxScore: 10, StepScores: tc.alternateSteps}
		_, err := e.pool.Exec(context.Background(), `UPDATE question_results SET
			step_scores=coalesce($2::jsonb,'[]'),part_results=coalesce($3::jsonb,'[]'),recheck=$4::jsonb,
			recheck_part_results=$5::jsonb WHERE id=$1`, id, tc.primarySteps, tc.primaryParts, rc, tc.alternateParts)
		if err != nil {
			t.Fatal(err)
		}
		rr := e.doJSON("GET", "/api/submissions/"+sub, cookie, nil)
		var detail struct{ Results []grading.QuestionResultView }
		if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &detail) != nil || len(detail.Results) != 1 {
			t.Fatal(rr.Code, rr.Body)
		}
		row := detail.Results[0]
		if len(row.ReviewCandidates) != tc.want || row.ReviewCandidates[0].Key != "primary" ||
			(tc.want == 2 && row.ReviewCandidates[1].Key != "alternate") {
			t.Fatalf("%s: %+v", tc.name, row)
		}
		if tc.want == 1 {
			continue
		}
		rr = e.doJSON("POST", "/api/results/"+id+"/resolve-recheck", cookie, map[string]any{
			"candidateKey": "alternate", "expectedUpdatedAt": row.UpdatedAt,
		})
		var saved grading.QuestionResultView
		if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &saved) != nil || saved.Status != "ok" {
			t.Fatal(rr.Code, rr.Body)
		}
		if len(tc.alternateSteps) > 0 && (len(saved.StepScores) != 2 || saved.StepScores[0].Score != 0 || saved.StepScores[1].Score != 5) {
			t.Fatalf("alternate steps lost %+v", saved.StepScores)
		}
		if len(tc.alternateParts) > 0 {
			var adopted []grader.GradedPartResult
			if json.Unmarshal(saved.PartResults, &adopted) != nil || len(adopted) != 2 || adopted[0].Verdict != "wrong" || adopted[1].Verdict != "correct" {
				t.Fatalf("alternate parts lost %s", saved.PartResults)
			}
		}
	}
}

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
	if view.ReviewState != "pending" || view.PrimaryReading != "x=1" || view.RecheckReading != "x=-1" || len(view.ReviewCandidates) != 4 {
		t.Fatalf("reading evidence or decisions %+v", view)
	}
	for i, want := range []struct{ key, reading string }{
		{"primary", "x=1"}, {"alternate", "x=-1"}, {"alternate_2", "x=2"}, {"alternate_3", "x=3"},
	} {
		if got := view.ReviewCandidates[i]; got.Key != want.key || got.Reading != want.reading {
			t.Fatalf("candidate %d: %+v", i, got)
		}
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
