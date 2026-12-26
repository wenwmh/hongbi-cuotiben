package vnext_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/aiengine"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/httpapi"
	v "github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

func TestPaperOrderAndQuarter(t *testing.T) {
	b := courseDB(t)
	revision := b.paper(t)
	leaf := func(id string) v.Leaf { return v.Leaf{ID: id, Standard: "PRIVATE_STANDARD"} }
	b.post(t, "assessments", v.Assessment{ID: b.id, Scope: "c", Term: "term", Category: "homework", Delivery: "teacher_upload",
		Mode: "mastery_only", Binding: "bound_paper", Paper: &revision, Items: []v.Item{
			{ID: "0", Leaves: []v.Leaf{leaf("z-leaf"), leaf("b-leaf")}},
			{ID: "1", Leaves: []v.Leaf{leaf("a-leaf")}},
			{ID: "2", Leaves: []v.Leaf{leaf("end")}},
		}})
	attempt := b.add(t, "p", value("s"), 11)
	b.collect(t, "sealed")
	for _, id := range []string{"a-leaf", "end", "b-leaf", "z-leaf"} {
		b.grade(t, mark(attempt, id, 0, "wrong", nil))
	}
	w := b.workspace(t)
	check := func(raw []byte) {
		t.Helper()
		for _, id := range []string{"z-leaf", "b-leaf", "a-leaf", "end"} {
			_, rest, ok := strings.Cut(string(raw), `"`+id+`"`)
			if !ok {
				t.Fatalf("missing or unordered %s in %s", id, raw)
			}
			raw = []byte(rest)
		}
	}
	check(w.Leaves)
	check(w.Participants)
	if bytes.Count(w.Leaves, []byte(`"1."`)) != 3 || !bytes.Contains(w.Leaves, []byte("第 2 小问")) {
		t.Fatal(string(w.Leaves))
	}
	rename := func(name string) {
		b.exec(t, "UPDATE taxonomy_nodes SET name=$1 WHERE tenant_id='t' AND node_id='topic'", name)
	}
	rename("新名称")
	report := b.api(t, teacher, "POST", "assessments/exam/report", v.ReportInput{Revision: w.Revision}, 200)
	rename("再改名")
	cached := b.api(t, teacher, "GET", "assessments/exam/report", nil, 200)
	for _, data := range [][]byte{report, cached} {
		if !bytes.Contains(data, []byte("相似")) || bytes.Contains(data, []byte("新名称")) || bytes.Contains(data, []byte("再改名")) {
			t.Fatal(string(data))
		}
	}
	release := v.Release{Request: request(), Revision: w.Revision, Participant: "p", Attempt: attempt.ID}
	b.post(t, "assessments/exam/return", release)
	feedback, err := b.Feedback(t.Context(), student, b.id)
	must(t, err)
	check(feedback.Results)
	hub := b.api(t, teacher, "GET", "mistakes/hub?source=homework", nil, 200)
	if !bytes.Contains(hub, []byte("old-stem")) {
		t.Fatal(string(hub))
	}
	ledger := b.api(t, teacher, "GET", "mistakes/students/s?term_id=term", nil, 200)
	if !bytes.Contains(ledger, []byte("old-stem")) {
		t.Fatal(string(ledger))
	}
	feed := func() []byte { return b.api(t, student, "GET", "student/mistakes?term_id=term", nil, 200) }
	hidden := feed()
	for _, token := range []string{"PRIVATE", "answer\"", "analysis", "teacher_comment", "rubric", "evidence", "carrier"} {
		if bytes.Contains(hidden, []byte(token)) {
			t.Fatal(string(hidden))
		}
	}
	var result struct {
		Items []struct {
			ID      string `json:"mistake_id"`
			Wrong   int    `json:"wrong_count"`
			Figures []any  `json:"figures"`
		} `json:"items"`
	}
	must(t, json.Unmarshal(hidden, &result))
	if len(result.Items) != 1 || result.Items[0].Wrong != 3 || len(result.Items[0].Figures) != 3 {
		t.Fatal(string(hidden))
	}
	id := result.Items[0].ID
	path := "student/mistakes/" + id + "/mastery"
	b.api(t, v.Actor{Tenant: "t", User: "s2"}, "POST", path, v.Mastery{State: "mastered"}, 403)
	b.api(t, student, "POST", path, v.Mastery{State: "mastered"}, 200)
	b.post(t, "assessments/exam/visibility", v.Visibility{Request: request(), Show: value(true)})
	if raw := feed(); !bytes.Contains(raw, []byte("PRIVATE_ANSWER")) || !bytes.Contains(raw, []byte("mastered")) {
		t.Fatal(string(raw))
	}
	b.post(t, "assessments/exam/visibility", v.Visibility{Request: request(), Show: value(false)})
	if bytes.Contains(feed(), []byte("PRIVATE")) {
		t.Fatal("visibility stale")
	}
	var key string
	must(t, b.QueryRow(t.Context(), "SELECT revision_id FROM paper_items WHERE paper_revision_id=$1 LIMIT 1", revision).Scan(&key))
	filter := v.MistakeFilter{Term: "term", Source: "homework"}
	review := v.Review{MistakeFilter: filter, Questions: []string{key}}
	personal := v.Personal{MistakeFilter: filter, Student: "s", Mistakes: []string{id}}
	b.api(t, teacher, "POST", "mistakes/review-papers", review, 200)
	b.api(t, teacher, "POST", "mistakes/personal-drills", personal, 200)
	b.count(t, "SELECT count(*) FROM assessments WHERE category='drill'", 1)
	review.Source = "exit_ticket"
	personal.Term = "wrong"
	b.api(t, teacher, "POST", "mistakes/review-papers", review, 404)
	b.api(t, teacher, "POST", "mistakes/personal-drills", personal, 404)
	b.exec(t, "UPDATE memberships SET valid_until=clock_timestamp() WHERE user_id='s'")
	if bytes.Contains(feed(), []byte("old-stem")) {
		t.Fatal("retired student retained access")
	}
	b.api(t, student, "POST", path, v.Mastery{State: "pending"}, 403)
}

func TestBankVersionAndRedraw(t *testing.T) {
	b := courseDB(t)
	b.paper(t)
	bank, err := b.Library(t.Context(), teacher, "")
	must(t, err)
	if len(bank.Questions) != 1 {
		t.Fatal(bank)
	}
	change := v.TagChange{Expected: 2, Primary: "n", Secondary: []string{"topic"}}
	b.api(t, teacher, "POST", "questions/q/tags", change, 200)
	b.api(t, teacher, "POST", "questions/q/tags", change, 409)
	b.api(t, student, "GET", "library", nil, 403)
	var figure, page string
	must(t, b.QueryRow(t.Context(), `SELECT figure_id,page_id FROM bank_heads JOIN face_panels USING(tenant_id,revision_id)
 WHERE question_id='q' AND panel_index=1`).Scan(&figure, &page))
	b.api(t, student, "GET", "pages/"+page, nil, 403)
	if !bytes.Equal(b.api(t, teacher, "GET", "pages/"+page, nil, 200), picture(t, 0)) {
		t.Fatal("page mismatch")
	}
	engine, err := aiengine.Open(t.Context(), b.Pool, aiengine.Config{ReviewKey: bytes.Repeat([]byte("k"), 32)})
	must(t, err)
	h := httpapi.NewWithEngine(b.Service, func(*http.Request) (v.Actor, bool) { return teacher, true }, engine)
	post := func(path string, input any, status int) v.BankQuestion {
		t.Helper()
		body, err := json.Marshal(input)
		must(t, err)
		r := httptest.NewRequestWithContext(t.Context(), "POST", "/api/vnext/questions/q/"+path, bytes.NewReader(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != status {
			t.Fatalf("got %d: %s", rec.Code, rec.Body.String())
		}
		var q v.BankQuestion
		if status == 200 {
			must(t, json.Unmarshal(rec.Body.Bytes(), &q))
		}
		return q
	}
	target := aiengine.RedrawTarget{ID: figure, Index: 2, Scope: "stem", Expected: 3, Instruction: "加粗线条"}
	post("figure-redraw", target, 409)
	target.Index = 1
	q := post("figure-redraw", target, 200)
	if q.Version != 4 || len(q.Cards) != 1 || bytes.Count(q.Figures, []byte("pending")) != 1 {
		t.Fatal(q)
	}
	post("figure-redraw", target, 409)
	d := v.Decision{Request: request(), Card: q.Cards[0].ID, Expected: q.Cards[0].Version + 1, Option: "defer"}
	post("figure-decisions", d, 409)
	d.Expected = q.Cards[0].Version
	d.Option = "approve_svg"
	post("figure-decisions", d, 409)
	d.Option = "defer"
	paused := post("figure-decisions", d, 200)
	if len(paused.Cards) != 1 || !paused.Cards[0].Deferred || paused.Cards[0].Options[0]["key"] != "resume" {
		t.Fatal(paused.Cards)
	}
	post("figure-decisions", d, 409)
	change.Expected = paused.Version
	change.Primary = "topic"
	change.Secondary = nil
	tagged := post("tags", change, 200)
	if tagged.Version != 5 || !tagged.Cards[0].Deferred {
		t.Fatal(tagged)
	}
	post("tags", change, 409)
	d.Request = request()
	d.Option = "resume"
	resumed := post("figure-decisions", d, 200)
	if len(resumed.Cards) != 1 || resumed.Cards[0].Deferred || resumed.Cards[0].ID == d.Card {
		t.Fatal(resumed.Cards)
	}
	post("figure-decisions", d, 409)
	d.Request = request()
	d.Card = resumed.Cards[0].ID
	d.Option = "defer"
	post("figure-decisions", d, 200)
	target.ID = ""
	target.Expected = 5
	redrawn := post("figure-redraw", target, 200)
	if len(redrawn.Cards) != 1 || redrawn.Cards[0].Deferred || redrawn.Cards[0].Version <= d.Expected {
		t.Fatal(redrawn.Cards)
	}
	b.count(t, "SELECT count(*) FROM decision_cards WHERE state='superseded'", 2)
}

func TestAssemblyRejectsIncompletePart(t *testing.T) {
	b := courseDB(t)
	part := "part"
	q := v.Question{ID: "incomplete", Subject: "math", Type: "choice", Stem: "题干", Answer: "A", Tags: []string{"n"},
		Parts:   []v.Part{{ID: part, Stem: "小问", Media: "per_option_figures"}},
		Options: []v.Option{{PartID: &part, Key: "A", Text: "一"}, {PartID: &part, Key: "B", Text: "二"}},
		Figures: []v.Figure{{Scope: "option", Part: &part, Key: value("A"), Index: 1, Kind: "geometry", Carrier: "svg",
			SVG: `<svg viewBox="0 0 10 10"><path d="M1 1 L8 8"/></svg>`, Approved: true,
			Evidence: picture(t, 1), Unit: "u", Region: "r", Bounds: []int32{0, 0, 10, 10}}}}
	rev := b.post(t, "questions", q)
	paper := b.post(t, "papers", v.Paper{ID: "paper", Title: "test", Slots: []v.Slot{{ID: "slot", Revision: rev.ID}}})
	b.post(t, "assessments", v.Assessment{ID: b.id, Scope: "c", Term: "term", Category: "exit_ticket", Delivery: "teacher_upload",
		Mode: "mastery_only", Binding: "bound_paper", Paper: &paper.ID})
	attempt := b.add(t, "p", value("s"), 22)
	b.collect(t, "sealed")
	b.grade(t, mark(attempt, "slot", 0, "wrong", nil))
	b.post(t, "assessments/exam/return", v.Release{Request: request(), Revision: b.workspace(t).Revision, Participant: "p", Attempt: attempt.ID})
	var id string
	must(t, b.QueryRow(t.Context(), "SELECT mistake_id FROM student_mistakes").Scan(&id))
	f := v.MistakeFilter{Term: "term", Source: "exit_ticket"}
	b.api(t, teacher, "POST", "mistakes/review-papers", v.Review{MistakeFilter: f, Questions: []string{rev.ID}}, 404)
	b.api(t, teacher, "POST", "mistakes/personal-drills", v.Personal{MistakeFilter: f, Student: "s", Mistakes: []string{id}}, 404)
	b.count(t, "SELECT count(*) FROM papers", 1)
}

func TestQuarterListSurvivesSourceFilter(t *testing.T) {
	b := courseDB(t)
	b.exec(t, `INSERT INTO academic_terms(tenant_id,term_id,calendar_id,granularity,code,starts_on,ends_on)
 VALUES ('t','second','school','quarter','q2','2026-04-01','2026-07-01')`)
	empty := func() {
		raw := b.api(t, teacher, "GET", "mistakes/students/s?term_id=term&source=exit_ticket", nil, 200)
		if !bytes.Contains(raw, []byte(`"mistakes":[]`)) || !bytes.Contains(raw, []byte(`"student_name":"same"`)) {
			t.Fatal(string(raw))
		}
	}
	empty()
	b.api(t, teacher, "GET", "mistakes/students/s2?term_id=term", nil, 404)
	for term, category := range map[string]string{"term": "homework", "second": "exit_ticket"} {
		b.id = term
		b.post(t, "assessments", v.Assessment{ID: b.id, Scope: "c", Term: term, Category: category, Delivery: "teacher_upload",
			Mode: "mastery_only", Binding: "free", Items: []v.Item{{ID: "i", Stem: term, Leaves: []v.Leaf{{ID: "l", Standard: "A"}}}}})
		attempt := b.add(t, "p", value("s"), 23)
		b.collect(t, "sealed")
		b.grade(t, mark(attempt, "l", 0, "wrong", nil))
		b.post(t, "assessments/"+term+"/return", v.Release{Request: request(), Revision: b.workspace(t).Revision, Participant: "p", Attempt: attempt.ID})
	}
	empty()
	for _, source := range []string{"homework", "exit_ticket"} {
		for path, actor := range map[string]v.Actor{"mistakes/hub": teacher, "student/mistakes": student} {
			raw := b.api(t, actor, "GET", path+"?term_id=term&source="+source, nil, 200)
			var result struct{ Terms []struct{ ID string } }
			must(t, json.Unmarshal(raw, &result))
			if len(result.Terms) != 2 || result.Terms[0].ID != "second" || result.Terms[1].ID != "term" {
				t.Fatal(string(raw))
			}
		}
	}
}
