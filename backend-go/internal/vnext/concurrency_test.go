package vnext_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	v "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

func free(t *testing.T, delivery string) course {
	t.Helper()
	b := courseDB(t)
	_, err := b.CreateAssessment(t.Context(), teacher, v.Assessment{ID: b.id, Scope: "c", Term: "term",
		Category: "exit_ticket", Delivery: delivery, Binding: "free", Mode: "mastery_only",
		Items: []v.Item{{ID: "one", Stem: "题面", Leaves: []v.Leaf{{ID: "a", Standard: "PRIVATE_RUBRIC"}, {ID: "b", Standard: "PRIVATE_RUBRIC"}}}}})
	must(t, err)
	return b
}

type result struct {
	receipt v.Receipt
	err     error
}

// Hold the root until both independent backends are waiting on the command
// lock. The winner is arbitrary. The assertions concern only committed effects.
func raceCommands(t *testing.T, b course, fn func(*v.Service, int) (v.Receipt, error)) [2]result {
	t.Helper()
	ctx := t.Context()
	other, err := pgxpool.New(ctx, b.dsn)
	must(t, err)
	defer other.Close()
	tx, err := b.Begin(ctx)
	must(t, err)
	defer tx.Rollback(context.Background())
	_, err = tx.Exec(ctx, "SELECT assessment_id FROM assessments WHERE tenant_id='t' FOR UPDATE")
	must(t, err)
	done := make(chan result, 2)
	for i, s := range []*v.Service{b.Service, v.New(other)} {
		go func() {
			receipt, err := fn(s, i)
			done <- result{receipt, err}
		}()
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		var waiting int
		err = b.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
            AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%assessments%'`).Scan(&waiting)
		if err != nil || time.Now().After(deadline) {
			_ = tx.Rollback(ctx)
			t.Fatalf("expected two concurrent PG connections: %v, waiting=%d, results=%+v %+v", err, waiting, <-done, <-done)
		}
		if waiting == 2 {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	must(t, tx.Commit(ctx))
	return [2]result{<-done, <-done}
}

func winner(t *testing.T, results [2]result) v.Receipt {
	t.Helper()
	if results[0].err != nil {
		results[0], results[1] = results[1], results[0]
	}
	must(t, results[0].err)
	assertConflict(t, results[1].err)
	return results[0].receipt
}

func TestConcurrentCommands(t *testing.T) {
	b := free(t, "online_submit")
	b.add(t, "p", value("s"))
	ctx := t.Context()
	image := picture(t, 1)
	uploaded := winner(t, raceCommands(t, b, func(s *v.Service, i int) (v.Receipt, error) {
		return s.Submit(ctx, []v.Actor{teacher, student}[i], b.id, v.Submission{Request: request(), Participant: "p", Pages: [][]byte{image}})
	}))
	b.count(t, "SELECT count(*) FROM submissions", 1)
	var run string
	must(t, b.QueryRow(ctx, "SELECT run_id FROM submissions").Scan(&run))
	uploaded.RunID = run
	b.collect(t, "sealed")
	review, err := b.Propose(ctx, teacher, b.id, mark(uploaded, "a", 0, "wrong", nil))
	must(t, err)
	decision := v.Decision{Request: request(), Card: review.CardID, Expected: 1, Option: "confirm"}
	both := raceCommands(t, b, func(s *v.Service, _ int) (v.Receipt, error) { return s.Decide(ctx, teacher, b.id, decision) })
	for _, r := range both {
		must(t, r.err)
	}
	if both[0].receipt != both[1].receipt {
		t.Fatal("double click wrote multiple commands")
	}
	decision.Option = "manual_review"
	_, err = b.Decide(ctx, teacher, b.id, decision)
	assertConflict(t, err)
	b.count(t, "SELECT count(*) FROM result_events WHERE version=2 AND teacher_locked", 1)
	winner(t, raceCommands(t, b, func(s *v.Service, i int) (v.Receipt, error) {
		return s.Grade(ctx, teacher, b.id, mark(uploaded, "a", 2, []string{"correct", "wrong"}[i], nil))
	}))
	b.count(t, "SELECT count(*) FROM result_events WHERE version=3", 1)
	_, err = b.WorkerScore(ctx, teacher, b.id, mark(uploaded, "a", 3, "wrong", nil))
	assertConflict(t, err)
	review, err = b.Propose(ctx, teacher, b.id, mark(uploaded, "b", 0, "wrong", nil))
	must(t, err)
	winner(t, raceCommands(t, b, func(s *v.Service, i int) (v.Receipt, error) {
		return s.Decide(ctx, teacher, b.id, v.Decision{Request: request(), Card: review.CardID, Expected: 1,
			Option: []string{"confirm", "manual_review"}[i]})
	}))
	final := b.grade(t, mark(uploaded, "b", 2, "wrong", nil))
	release := v.Release{Request: request(), Participant: "p", Attempt: uploaded.ID, Revision: final.Revision}
	both = raceCommands(t, b, func(s *v.Service, _ int) (v.Receipt, error) { return s.Return(ctx, teacher, b.id, release) })
	for _, r := range both {
		must(t, r.err)
	}
	b.count(t, "SELECT count(*) FROM participant_returns", 1)
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 1)
	b.count(t, "SELECT count(*) FROM question_results WHERE max_units IS NOT NULL OR earned_units IS NOT NULL", 0)
	both = raceCommands(t, b, func(s *v.Service, _ int) (v.Receipt, error) {
		_, err := s.BuildReport(ctx, teacher, b.id, v.ReportInput{Revision: final.Revision})
		return v.Receipt{}, err
	})
	for _, r := range both {
		must(t, r.err)
	}
	b.count(t, "SELECT count(*) FROM report_snapshots WHERE body->>'average_units' IS NULL AND (body->>'correct_rate')::numeric=0", 1)
	release.Expected = 1
	release.Request = request()
	_, err = b.Withdraw(ctx, teacher, b.id, release)
	must(t, err)
	b.api(t, student, "GET", "assessments/exam/feedback", nil, 403)
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 0)
}

func TestLateConflictClaimAndSupersede(t *testing.T) {
	b := free(t, "teacher_upload")
	ctx := t.Context()
	p := b.add(t, "p", value("s"), 1)
	a := b.add(t, "anonymous", nil, 2)
	b.collect(t, "sealed")
	claim := v.Claim{Request: request(), Participant: "anonymous", Attempt: a.ID, Student: "s"}
	c, err := b.Claim(ctx, teacher, b.id, claim)
	must(t, err)
	if c.CardID == "" {
		t.Fatal("missing collision card")
	}
	d := v.Decision{Request: request(), Card: c.CardID, Expected: c.Version, Option: "bind"}
	_, err = b.Decide(ctx, teacher, b.id, d)
	assertConflict(t, err)
	d.Option = "keep_anonymous"
	_, err = b.Decide(ctx, teacher, b.id, d)
	must(t, err)
	b.exec(t, "INSERT INTO memberships(tenant_id,class_id,user_id,role) VALUES ('t','c','s2','student')")
	claim.Student = "s2"
	claim.Request = request()
	_, err = b.Claim(ctx, teacher, b.id, claim)
	must(t, err)
	b.grade(t, mark(p, "a", 0, "wrong", nil))
	graded := b.grade(t, mark(p, "b", 0, "wrong", nil))
	_, err = b.Return(ctx, teacher, b.id, v.Release{Request: request(), Revision: graded.Revision, Participant: "p", Attempt: p.ID})
	must(t, err)
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences", 1)
	b.collect(t, "reopened")
	candidate, err := b.Propose(ctx, teacher, b.id, mark(a, "a", 0, "wrong", nil))
	must(t, err)
	replacement, err := b.Submit(ctx, teacher, b.id, v.Submission{Request: request(), Previous: &a.ID,
		Participant: "anonymous", Pages: [][]byte{picture(t, 1)}})
	must(t, err)
	b.count(t, "SELECT count(*) FROM submissions WHERE lifecycle_state='blocked'", 2)
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 0)
	b.api(t, student, "HEAD", "assessments/exam/feedback", nil, 403)
	old := v.Decision{Request: request(), Card: candidate.CardID, Expected: 1, Option: "confirm"}
	b.api(t, teacher, "POST", "assessments/exam/decisions", old, 409)
	_, err = b.WorkerScore(ctx, teacher, b.id, mark(a, "b", 0, "wrong", nil))
	assertConflict(t, err)
	w := b.workspace(t)
	if len(w.Cards) != 1 || w.Cards[0].Kind != "whole" {
		t.Fatal(w.Cards)
	}
	_, err = b.Grade(ctx, teacher, b.id, mark(replacement, "a", 0, "correct", nil))
	assertConflict(t, err)
	b.collect(t, "sealed")
	d = v.Decision{Request: request(), Card: w.Cards[0].ID, Expected: w.Cards[0].Version, Option: "defer"}
	_, err = b.Decide(ctx, teacher, b.id, d)
	must(t, err)
	b.count(t, "SELECT count(*) FROM submissions WHERE lifecycle_state='blocked'", 2)
	d.Request = request()
	d.Option = "resume"
	resumed, err := b.Decide(ctx, teacher, b.id, d)
	must(t, err)
	d.Request = request()
	d.Option = "confirm_shared"
	_, err = b.Decide(ctx, teacher, b.id, d)
	assertConflict(t, err)
	d.Card = resumed.CardID
	_, err = b.Decide(ctx, teacher, b.id, d)
	must(t, err)
	_, err = b.Grade(ctx, teacher, b.id, mark(p, "a", 1, "correct", nil))
	assertConflict(t, err)
	b.count(t, "SELECT count(*) FROM decision_cards WHERE state='superseded'", 2)
	b.count(t, "SELECT count(*) FROM submissions WHERE lifecycle_state='graded'", 1)
}

func TestCoverageAndPrivacy(t *testing.T) {
	b := free(t, "online_submit")
	ctx := t.Context()
	b.add(t, "p", value("s"))
	path := "assessments/exam/"
	for _, name := range []string{"report", "feedback", "workspace"} {
		b.api(t, student, "GET", path+name, nil, 403)
	}
	body := b.api(t, student, "GET", path+"assignment", nil, 200)
	if bytes.Contains(body, []byte("PRIVATE")) {
		t.Fatal(string(body))
	}
	b.api(t, v.Actor{Tenant: "t", User: "s2"}, "GET", path+"assignment", nil, 403)
	b.api(t, v.Actor{}, "GET", path+"assignment", nil, 401)
	b.api(t, teacher, "POST", path+"collection", v.Collection{Request: request(), Revision: b.workspace(t).Revision, State: "sealed"}, 409)
	p, err := b.Submit(ctx, student, b.id, v.Submission{Request: request(), Participant: "p", Pages: [][]byte{picture(t, 5)}})
	must(t, err)
	if p.RunID != "" {
		t.Fatal("worker run leaked")
	}
	must(t, b.QueryRow(ctx, "SELECT run_id FROM submissions").Scan(&p.RunID))
	b.collect(t, "sealed")
	_, err = b.Grade(ctx, teacher, b.id, mark(p, "a", 0, "wrong", value(int32(0))))
	if !errors.Is(err, v.ErrInvalid) {
		t.Fatal(err)
	}
	b.grade(t, mark(p, "a", 0, "correct", nil))
	card, err := b.Propose(ctx, teacher, b.id, mark(p, "b", 0, "unreadable", nil))
	must(t, err)
	d := v.Decision{Request: request(), Card: card.CardID, Expected: 1, Option: "confirm"}
	_, err = b.Decide(ctx, teacher, b.id, d)
	if !errors.Is(err, v.ErrInvalid) {
		t.Fatal(err)
	}
	d.Option = "request_evidence"
	r, err := b.Decide(ctx, teacher, b.id, d)
	must(t, err)
	_, err = b.BuildReport(ctx, teacher, b.id, v.ReportInput{Revision: r.Revision})
	assertConflict(t, err)
	b.count(t, "SELECT count(*) FROM question_results WHERE outcome='unreadable' AND earned_units IS NULL", 1)
	done := b.grade(t, mark(p, "b", 2, "correct", nil))
	b.post(t, path+"return", v.Release{Request: request(), Revision: done.Revision, Participant: "p", Attempt: p.ID})
	b.api(t, student, "GET", path+"feedback", nil, 200)
	b.exec(t, "UPDATE users SET disabled_at=now() WHERE user_id='s'")
	for _, name := range []string{"assignment", "feedback"} {
		b.api(t, student, "GET", path+name, nil, 403)
	}
}

func TestEmptyAndExemptReport(t *testing.T) {
	b := free(t, "teacher_upload")
	for i := range 2 {
		if i == 1 {
			b.collect(t, "reopened")
			b.post(t, "assessments/exam/participants", v.Participant{Request: request(), ID: "p", Label: "缺席", Exemption: "请假"})
		}
		rev := b.collect(t, "sealed")
		raw, err := b.BuildReport(t.Context(), teacher, b.id, v.ReportInput{Revision: rev.Revision})
		must(t, err)
		var body map[string]any
		must(t, json.Unmarshal(raw, &body))
		if body["average_units"] != nil || body["correct_rate"] != nil || body["applicable"] != float64(0) {
			t.Fatal(body)
		}
	}
}
