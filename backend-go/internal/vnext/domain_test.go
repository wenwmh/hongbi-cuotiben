package vnext_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/httpapi"
	v "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

var teacher = v.Actor{Tenant: "t", User: "owner"}
var student = v.Actor{Tenant: "t", User: "s"}

func request() v.Request  { return v.Request{RequestID: uuid.NewString()} }
func value[T any](x T) *T { return &x }

func picture(t *testing.T, x byte) []byte {
	t.Helper()
	var b bytes.Buffer
	img := image.NewGray(image.Rect(0, 0, 12, 10))
	img.Pix[0] = x
	must(t, png.Encode(&b, img))
	return b.Bytes()
}

type course struct {
	database
	*v.Service
	id string
}

func courseDB(t *testing.T) course {
	t.Helper()
	d := setup(t)
	return course{d, v.New(d.Pool), "exam"}
}
func (b course) workspace(t *testing.T) v.Workspace {
	t.Helper()
	w, err := b.Workspace(t.Context(), teacher, b.id)
	must(t, err)
	return w
}
func (b course) api(t *testing.T, actor v.Actor, method, path string, payload any, status int) []byte {
	t.Helper()
	raw, err := json.Marshal(payload)
	must(t, err)
	r := httptest.NewRequestWithContext(t.Context(), method, "/api/vnext/"+path, bytes.NewReader(raw))
	r.Header.Set("If-None-Match", "*")
	r.Header.Set("Range", "bytes=0-9")
	recorder := httptest.NewRecorder()
	handler := httpapi.New(b.Service, func(*http.Request) (v.Actor, bool) { return actor, actor.User != "" })
	handler.ServeHTTP(recorder, r)
	if recorder.Code != status || recorder.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("%s %s expected %d got %d %s", method, path, status, recorder.Code, recorder.Body.String())
	}
	return recorder.Body.Bytes()
}
func (b course) post(t *testing.T, path string, in any) v.Receipt {
	t.Helper()
	var out v.Receipt
	must(t, json.Unmarshal(b.api(t, teacher, "POST", path, in, 200), &out))
	return out
}

func (b course) add(t *testing.T, id string, who *string, images ...byte) v.Receipt {
	t.Helper()
	_, err := b.AddParticipant(t.Context(), teacher, b.id, v.Participant{Request: request(), ID: id, Student: who, Label: "同名"})
	must(t, err)
	if len(images) == 0 {
		return v.Receipt{}
	}
	in := v.Submission{Request: request(), Participant: id}
	for _, x := range images {
		in.Pages = append(in.Pages, picture(t, x))
	}
	out, err := b.Submit(t.Context(), teacher, b.id, in)
	must(t, err)
	replay, err := b.Submit(t.Context(), teacher, b.id, in)
	must(t, err)
	if replay != out {
		t.Fatal("duplicate upload changed receipt")
	}
	return out
}

func (b course) collect(t *testing.T, state string) v.Receipt {
	t.Helper()
	out, err := b.Collect(t.Context(), teacher, b.id, v.Collection{Request: request(), Revision: b.workspace(t).Revision, State: state})
	must(t, err)
	return out
}

func mark(attempt v.Receipt, leaf string, version int32, outcome string, units *int32) v.Score {
	return v.Score{Target: v.Target{Request: request(), Attempt: attempt.ID, Run: attempt.RunID, Leaf: leaf,
		Expected: version, Reason: "PRIVATE_COMMENT"}, Outcome: outcome, Earned: units}
}

func (b course) grade(t *testing.T, in v.Score) v.Receipt {
	t.Helper()
	result, err := b.Grade(t.Context(), teacher, b.id, in)
	must(t, err)
	return result
}

func (b course) paper(t *testing.T) string {
	t.Helper()
	b.post(t, "taxonomy", v.Node{ID: "topic", Subject: "math", Dimension: "knowledge_point", Name: "相似"})
	q := v.Question{ID: "q", Subject: "math", Type: "choice", Stem: "old-stem", Answer: "PRIVATE_ANSWER",
		Analysis: "PRIVATE_ANALYSIS", Tags: []string{"topic", "n"}, Media: "shared_stem_diagram",
		Options: []v.Option{{Key: "A", Text: "one"}, {Key: "B", Text: "two"}},
		Parts:   []v.Part{{ID: "part", Stem: "nested-stem"}}}
	for i, label := range []string{"图1", "图2", "备用图"} {
		q.Figures = append(q.Figures, v.Figure{Scope: "stem", Index: int16(i + 1), Label: label, Kind: "geometry", Carrier: "svg",
			SVG: `<svg viewBox="0 0 10 10"><title>PRIVATE_TITLE</title><desc>PRIVATE_DESC</desc><path d="M1 1 L8 8"/></svg>`, Source: value("PRIVATE_PYTHON"),
			Approved: true, Evidence: picture(t, byte(i)), Unit: label, Region: label, Bounds: []int32{0, 0, 10, 10}})
	}
	q.Figures[0].Carrier = "raster"
	b.api(t, teacher, "POST", "questions", q, 400)
	q.Figures[0].Carrier = "svg"
	rev, err := b.SaveQuestion(t.Context(), teacher, q)
	must(t, err)
	q.Expected = 1
	q.Figures = nil
	q.Options = nil
	q.Parts = nil
	q.Tags = nil
	q.Stem = "new-stem"
	q.Answer = "new-answer"
	b.post(t, "questions", q)
	b.api(t, teacher, "POST", "questions", q, 409)
	b.count(t, "SELECT count(*) FROM question_figures", 6)
	paper := v.Paper{ID: "paper", Title: "试卷"}
	for i, n := range []string{"1.", "1.", ""} {
		paper.Slots = append(paper.Slots, v.Slot{ID: fmt.Sprint(i), Section: fmt.Sprint(i), Number: n,
			Revision: rev.ID, Max: value(int32(150 + i)), Source: "printed"})
	}
	version := b.post(t, "papers", paper)
	paper.Expected = 1
	paper.Slots = paper.Slots[:1]
	b.post(t, "papers", paper)
	b.api(t, teacher, "POST", "papers", paper, 409)
	return version.ID
}

func assertConflict(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, v.ErrConflict) {
		t.Fatalf("expected conflict: %v", err)
	}
}

func TestManualTeachingLoop(t *testing.T) {
	b := courseDB(t)
	ctx := t.Context()
	revision := b.paper(t)
	b.post(t, "assessments", v.Assessment{ID: b.id, Scope: "c", Term: "term", Category: "homework",
		Delivery: "teacher_upload", Mode: "points", Binding: "bound_paper", Paper: &revision})
	p := b.add(t, "p", value("s"), 11)
	b.add(t, "a", nil, 12, 13)
	b.add(t, "b", nil, 13, 12)
	b.add(t, "c", nil, 14, 15)
	b.add(t, "d", nil, 14, 16)
	b.count(t, "SELECT count(*) FROM submissions WHERE lifecycle_state='staged'", 5)
	b.collect(t, "sealed")
	b.count(t, "SELECT count(*) FROM submissions WHERE lifecycle_state='blocked'", 4)
	b.count(t, "SELECT count(DISTINCT original_sha256) FROM document_pages JOIN duplicate_pages USING(tenant_id,assessment_id,page_id)", 3)
	w := b.workspace(t)
	if len(w.Cards) != 2 {
		t.Fatalf("groups %+v", w.Cards)
	}
	for _, card := range w.Cards {
		if len(card.Pages) != map[string]int{"whole": 4, "partial": 2}[card.Kind] {
			t.Fatal(card)
		}
		path := "assessments/exam/pages/" + card.Pages[0]
		b.api(t, teacher, "GET", path, nil, 200)
		b.api(t, student, "GET", path, nil, 403)
	}
	prefix := "assessments/exam/"
	propose := mark(p, "0", 0, "wrong", value(int32(0)))
	pending := b.post(t, prefix+"proposals", propose)
	in := v.Decision{Request: request(), Card: pending.CardID, Expected: pending.Version, Option: "confirm"}
	b.api(t, teacher, "POST", prefix+"decisions", map[string]any{"card_id": in.Card, "patch": "forged"}, 400)
	b.api(t, student, "POST", prefix+"decisions", in, 403)
	replay := b.post(t, prefix+"decisions", in)
	if b.post(t, prefix+"decisions", in) != replay {
		t.Fatal("replay")
	}
	in.Request = request()
	b.api(t, teacher, "POST", prefix+"decisions", in, 409)
	_, err := b.WorkerScore(ctx, teacher, b.id, mark(p, "0", 2, "correct", value(int32(150))))
	assertConflict(t, err)
	b.grade(t, mark(p, "1", 0, "partial", value(int32(77))))
	final := b.grade(t, mark(p, "2", 0, "correct", value(int32(152))))
	_, err = b.BuildReport(ctx, teacher, b.id, v.ReportInput{Revision: final.Revision})
	assertConflict(t, err)
	release := v.Release{Request: request(), Participant: "p", Attempt: p.ID, Revision: final.Revision}
	b.post(t, prefix+"return", release)
	b.post(t, prefix+"return", release)
	b.count(t, "SELECT count(*) FROM student_mistakes", 1)
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 2)
	b.privacy(t, prefix)
	for _, card := range w.Cards {
		b.post(t, prefix+"decisions", v.Decision{Request: request(), Expected: card.Version, Card: card.ID, Option: "confirm_shared"})
	}
	var people []struct {
		ID  string `json:"attempt_id"`
		Run string `json:"run_id"`
	}
	must(t, json.Unmarshal(b.workspace(t).Participants, &people))
	for _, a := range people {
		if a.ID == p.ID {
			continue
		}
		for i := range 3 {
			b.grade(t, mark(v.Receipt{ID: a.ID, RunID: a.Run}, fmt.Sprint(i), 0, "correct", value(int32(150+i))))
		}
	}
	rev := b.workspace(t).Revision
	start := time.Now()
	report, err := b.BuildReport(ctx, teacher, b.id, v.ReportInput{Revision: rev})
	must(t, err)
	if elapsed := time.Since(start); elapsed >= time.Second {
		t.Fatalf("report took %s", elapsed)
	} else {
		t.Log("report", elapsed)
	}
	var result struct {
		Applicable int
		Average    float64 `json:"average_units"`
		Items      []any
		Correct    float64 `json:"correct_rate"`
	}
	must(t, json.Unmarshal(report, &result))
	if result.Applicable != 5 || result.Average != 408.2 || len(result.Items) != 3 || result.Correct != 13.0/15.0 {
		t.Fatal(string(report))
	}
	b.api(t, teacher, "GET", prefix+"report", nil, 200)
	b.api(t, student, "GET", prefix+"report", nil, 403)
	b.checkLedger(t, p, rev)
}

func (b course) privacy(t *testing.T, prefix string) {
	t.Helper()
	for _, show := range []bool{false, true, false} {
		b.post(t, prefix+"visibility", v.Visibility{Request: request(), Show: &show})
		body := string(b.api(t, student, "GET", prefix+"feedback", nil, 200))
		for _, marker := range []string{"PRIVATE_ANSWER", "PRIVATE_ANALYSIS", `"answer"`, `"analysis"`} {
			if strings.Contains(body, marker) != show {
				t.Fatal(body)
			}
		}
		for _, marker := range []string{"PRIVATE_TITLE", "PRIVATE_DESC", "PRIVATE_PYTHON", "PRIVATE_COMMENT", "new-stem", "new-answer", "rubric", "asset_key", "evidence"} {
			if strings.Contains(body, marker) {
				t.Fatal(body)
			}
		}
		for _, marker := range []string{"old-stem", "nested-stem", "备用图"} {
			if !strings.Contains(body, marker) {
				t.Fatal(body)
			}
		}
	}
}

func (b course) checkLedger(t *testing.T, p v.Receipt, revision int64) {
	t.Helper()
	ctx := t.Context()
	var event string
	must(t, b.QueryRow(ctx, "SELECT event_id FROM student_mistake_occurrences WHERE assessment_item_id='0' AND reversed_at IS NULL").Scan(&event))
	for _, i := range []int32{2, 1} {
		b.post(t, "assessments/exam/drills", v.Drill{Request: request(), Event: event, Attempt: i, Mastered: value(i == 2)})
	}
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 2)
	b.grade(t, mark(p, "0", 2, "correct", value(int32(150))))
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 1)
	_, err := b.BuildReport(ctx, teacher, b.id, v.ReportInput{Revision: revision})
	assertConflict(t, err)
	b.api(t, teacher, "GET", "assessments/exam/report", nil, 404)
	b.Service = v.New(b.Pool)
	undo := mark(p, "0", 3, "", nil).Target
	b.post(t, "assessments/exam/undo", undo)
	b.post(t, "assessments/exam/undo", undo)
	undo.Request = request()
	b.api(t, teacher, "POST", "assessments/exam/undo", undo, 409)
	b.count(t, "SELECT count(*) FROM result_events WHERE action='undo' AND undo_version=3", 1)
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 2)
	b.count(t, "SELECT count(*) FROM drill_attempts", 2)
	path := "assessments/exam/feedback"
	b.api(t, student, "HEAD", path, nil, 200)
	var view struct {
		Mistakes []struct {
			Wrong    int  `json:"wrong_count"`
			Mastered bool `json:"mastered"`
		}
	}
	must(t, json.Unmarshal(b.api(t, student, "GET", path, nil, 200), &view))
	if len(view.Mistakes) != 2 || !view.Mistakes[0].Mastered || view.Mistakes[0].Wrong != 2 {
		t.Fatal(view)
	}
	b.exec(t, "UPDATE memberships SET member_version=member_version+1 WHERE user_id='s'")
	b.api(t, student, "GET", path, nil, 403)
	b.exec(t, "UPDATE memberships SET valid_until=clock_timestamp() WHERE user_id='s'")
	for _, method := range []string{"HEAD", "GET"} {
		b.api(t, student, method, path, nil, 403)
	}
	b.exec(t, "INSERT INTO memberships(tenant_id,class_id,user_id,role) VALUES ('t','c','s','student')")
	b.api(t, student, "GET", path, nil, 403)
	b.post(t, "assessments/exam/withdraw", v.Release{Request: request(), Participant: "p", Attempt: p.ID, Expected: 3})
	b.count(t, "SELECT count(*) FROM student_mistake_occurrences WHERE reversed_at IS NULL", 0)
}
