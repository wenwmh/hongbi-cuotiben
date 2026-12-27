package grading_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grading"
)

func TestReportLegacyNumbersAndBatchFeedsPG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("legacy_report", "teacher")
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := e.pool.Exec(context.Background(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	paper := "paper-legacy"
	exec(`INSERT INTO papers(id,owner_id,title,status,source_files,created_at,updated_at) VALUES($1,$2,'卷','done','[]',now(),now())`, paper, owner)
	exec(`INSERT INTO questions(id,owner_id,stem_latex,created_at,updated_at) VALUES('q',$1,'题干',now(),now())`, owner)
	exec(`INSERT INTO paper_items(id,paper_id,question_id,owner_id,order_index,no,max_score,created_at,updated_at)
 VALUES('slot',$1,'q',$2,0,'18',5,now(),now())`, paper, owner)
	b := e.seedBatch(owner, "旧卷", &paper)
	exec(`UPDATE batches SET assessment_date='2026-12-01',assessment_source='exam' WHERE id=$1`, b)
	for _, path := range []string{"/api/batches", "/api/batches/summary"} {
		rr := e.doJSON("GET", path, cookie, nil)
		var rows []struct{ ID, AssessmentDate, AssessmentSource string }
		if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &rows) != nil || len(rows) != 1 || rows[0].ID != b || rows[0].AssessmentDate != "2026-12-01" || rows[0].AssessmentSource != "exam" {
			t.Errorf("%s: %d %s", path, rr.Code, rr.Body.String())
		}
	}
	for _, no := range []string{"第18题", "18.", " １ ８　", " 第 １８ 题。"} {
		s := e.seedSubmission(b, no, "done", 1, nil)
		e.seedResult(s, no, 0, ptrF(5), 5, "correct", "ok")
	}
	report := func(want int) {
		t.Helper()
		rr := e.doJSON("GET", "/api/batches/"+b+"/report", cookie, nil)
		var body struct {
			ReportGate struct {
				CanGenerate bool
				Blockers    []struct{ QuestionNo string }
			}
			Questions []struct{ ApplicableCount int }
		}
		if rr.Code != want || json.Unmarshal(rr.Body.Bytes(), &body) != nil || body.ReportGate.CanGenerate != (want == 200) {
			t.Errorf("gate %d: %s", rr.Code, rr.Body.String())
			return
		}
		detail := e.doJSON("GET", "/api/batches/"+b, cookie, nil)
		var batch grading.BatchDetailView
		if detail.Code != 200 || json.Unmarshal(detail.Body.Bytes(), &batch) != nil || batch.ReportGate.CanGenerate != body.ReportGate.CanGenerate || len(batch.ReportGate.Blockers) != len(body.ReportGate.Blockers) {
			t.Fatalf("mismatched gate: %s", detail.Body.String())
		}
		if want == 200 && (len(body.Questions) != 1 || body.Questions[0].ApplicableCount != 4) {
			t.Errorf("incorrect grouping %s", rr.Body.String())
		}
		if want == 409 && (len(body.ReportGate.Blockers) != 1 || body.ReportGate.Blockers[0].QuestionNo != "18") {
			t.Errorf("missing slot %s", rr.Body.String())
		}
	}
	report(200)
	other := e.seedSubmission(b, "乙", "done", 1, nil)
	e.seedResult(other, "18.1", 0, ptrF(5), 5, "correct", "ok")
	report(409)
}

func TestStatsExcludePendingAndPreserveReadingPG(t *testing.T) {
	e := newTestEnv(t)
	owner, cookie := e.createUserSession("stats_pending", "teacher")
	b := e.seedBatch(owner, "待复核", nil)
	for _, x := range []struct {
		label, verdict, status string
		score                  float64
	}{
		{"甲", "correct", "ok", 5}, {"乙", "partial", "ok", 2}, {"丙", "wrong", "needs_review", 0},
	} {
		s := e.seedSubmission(b, x.label, "done", 1, nil)
		e.seedResult(s, "1", 0, ptrF(x.score), 5, x.verdict, x.status)
	}
	sub := e.seedSubmission(b, "丁", "done", 1, nil)
	rid := e.seedResult(sub, "1", 0, ptrF(0), 5, "wrong", "ok")
	if _, err := e.pool.Exec(context.Background(), `UPDATE question_results SET recheck='{"status":"pending","score":5,"maxScore":5,"verdict":"correct"}',review_evidence='{"primary":"  ","reading":"x=-1"}' WHERE id=$1`, rid); err != nil {
		t.Fatal(err)
	}
	rr := e.doJSON("GET", "/api/batches/"+b+"/stats", cookie, nil)
	var stats []struct {
		ApplicableCount, AffectedStudents, WrongCount int
		ErrorRate, FullScoreRate, AverageScore        float64
	}
	if rr.Code != 200 || json.Unmarshal(rr.Body.Bytes(), &stats) != nil || len(stats) != 1 {
		t.Fatal(rr.Code, rr.Body.String())
	}
	row := stats[0]
	if row.ApplicableCount != 2 || row.AffectedStudents != 1 || row.WrongCount != 1 || row.ErrorRate != 0.5 || row.FullScoreRate != 0.5 || row.AverageScore != 3.5 {
		t.Errorf("settled stats: %+v", row)
	}
	rr = e.doJSON("GET", "/api/submissions/"+sub, cookie, nil)
	var detail struct{ Results []grading.QuestionResultView }
	if json.Unmarshal(rr.Body.Bytes(), &detail) != nil || len(detail.Results) != 1 || detail.Results[0].PrimaryReading != "x=1" {
		t.Errorf("primary fallback: %s", rr.Body.String())
	}
}
