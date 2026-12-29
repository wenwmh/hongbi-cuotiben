package aiengine

import (
	"errors"
	"fmt"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
	"strings"
	"testing"
	"time"
)

func TestIndependentCorrection(t *testing.T) {
	ctx := t.Context()
	calls := 0
	critic := model(func(in Turn) Reply {
		calls++
		if len(in.Images) != 2 || in.Role == blind && strings.ContainsAny(in.Prompt, "标准判") {
			t.Error("contaminated blind read")
		}
		for _, d := range in.Tools {
			if d.Name == draw || d.Name == initial {
				t.Error("critic tool leak")
			}
		}
		return pass(in)
	})
	// The first leaf uses three calls. Leave one for the next leaf after reopening.
	e := fixture(t, Config{Generator: model(pass), Critic: critic, Limits: Limits{Batch: 4, Question: 5, Task: 4}})
	g := exam(t, e, 2, "points")
	stale := g
	stale.StandardRevision++
	if _, err := e.Grade(ctx, owner, stale); !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	out, err := e.Grade(ctx, owner, g)
	must(t, err)
	if out.CardID != "" || out.ReviewReceipt == "" || calls != 2 {
		t.Fatal(out, calls)
	}
	replay, err := e.Grade(ctx, owner, g)
	must(t, err)
	if replay.ID != out.ID || calls != 2 {
		t.Fatal(replay)
	}
	count(t, e, "SELECT count(*) FROM question_results WHERE outcome='correct' AND earned_units=100", 1)
	count(t, e, "SELECT count(*) FROM ai_grades WHERE first_read->>'outcome'='wrong' AND second_read->>'answer'='B' AND audit IS NOT NULL", 1)

	e, err = Open(ctx, e.pool, e.cfg)
	must(t, err)
	g.Leaf = "1"
	blocked, err := e.Grade(ctx, owner, g)
	must(t, err)
	if blocked.Reason != blockedReason(ErrBudget) || blocked.CardID == "" || blocked.ReviewReceipt != "" {
		t.Fatal(blocked)
	}
	replay, err = e.Grade(ctx, owner, g)
	must(t, err)
	if replay.CardID != blocked.CardID {
		t.Fatal(replay)
	}
	count(t, e, "SELECT count(*) FROM ai_calls", 4)
	count(t, e, "SELECT count(*) FROM ai_grades WHERE audit IS NOT NULL", 2)
	count(t, e, "SELECT count(*) FROM decision_cards WHERE domain='review_result'", 1)
	count(t, e, "SELECT count(*) FROM question_results WHERE outcome='ungraded' AND earned_units IS NULL", 1)
}

// @invariant HB-INV-REVIEW-DECISION
func TestDisagreementHasTypedChoices(t *testing.T) {
	ctx := t.Context()
	gen := model(func(in Turn) Reply { return reply(in, proposal{reading{"A", true, true, 99}, mark{"wrong", 0}}) })
	e := fixture(t, Config{Generator: gen, Critic: model(pass)})
	g := exam(t, e, 1, "points")
	out, err := e.Grade(ctx, owner, g)
	must(t, err)
	if out.CardID == "" || len(out.Choices) != 4 || out.Choices[1].Key != "alternate" || out.ReviewReceipt != "" {
		t.Fatal(out)
	}
	count(t, e, "SELECT count(*) FROM question_results WHERE outcome='ungraded' AND earned_units IS NULL", 1)
	// Changing the returned candidate must not change the stored decision.
	out.Choices[1].Outcome = "wrong"
	zero := int32(0)
	out.Choices[1].Earned = &zero
	d := service.Decision{Request: req(), Card: out.CardID, Expected: out.Version, Option: "alternate"}
	selected, err := e.DecideReview(ctx, owner, g.Assessment, d)
	must(t, err)
	again, err := e.DecideReview(ctx, owner, g.Assessment, d)
	must(t, err)
	if again != selected {
		t.Fatal(again)
	}
	d.Request = req()
	if _, err = e.DecideReview(ctx, owner, g.Assessment, d); !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	count(t, e, "SELECT count(*) FROM question_results WHERE outcome='correct' AND earned_units=100 AND teacher_locked", 1)
}

func TestEvidenceAndChannelFailures(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{Generator: model(pass), Critic: model(pass)})
	g := exam(t, e, 6, "points")
	regions := g.Regions
	for i := range 6 {
		g.Leaf = fmt.Sprint(i)
		g.Regions = append([]Region(nil), regions...)
		e.cfg.Critic = model(pass)
		switch i {
		case 0:
			g.Regions = g.Regions[:1]
		case 1:
			g.Regions[0].Page = "other-attempt"
		case 2:
			e.cfg.Critic = model(func(in Turn) Reply { return reply(in, reading{"", false, false, 0}) })
		case 3:
			e.cfg.Critic = model(func(in Turn) Reply { r := pass(in); r.Delivered = 1; return r })
		case 4:
			e.cfg.Critic = model(func(in Turn) Reply { r := pass(in); r.Tool = "approve"; return r })
		case 5:
			e.cfg.Critic = model(func(in Turn) Reply {
				if in.Role == blind {
					return pass(in)
				}
				return reply(in, judgment{mark{"correct", 100}, true, false, true, "标准错误"})
			})
		}
		out, err := e.Grade(ctx, owner, g)
		must(t, err)
		if out.CardID == "" || out.ReviewReceipt != "" || len(out.Choices) < 2 || len(out.Choices) > 4 {
			t.Fatal(i, out)
		}
	}
	count(t, e, "SELECT count(*) FROM question_results WHERE outcome='ungraded' AND earned_units IS NULL", 6)
	count(t, e, "SELECT count(*) FROM ai_calls WHERE tool='score_candidate'", 4)
	count(t, e, "SELECT count(*) FROM decision_cards WHERE state='pending'", 6)
}

// @invariant HB-INV-MASTERY-EVIDENCE
func TestMasteryAndMultiRegionCoverage(t *testing.T) {
	ctx := t.Context()
	critic := model(func(in Turn) Reply {
		figure := strings.Index(in.Prompt, "annotated_figure")
		answer := strings.Index(in.Prompt, "answer")
		if len(in.Images) != 2 || figure < 0 || figure >= answer {
			t.Error("missing priority")
		}
		if in.Role == blind {
			return pass(in)
		}
		return reply(in, judgment{mark{"correct", 0}, true, true, true, "与标准一致"})
	})
	gen := model(func(in Turn) Reply { return reply(in, proposal{reading{"B", true, true, 100}, mark{"correct", 0}}) })
	e := fixture(t, Config{Generator: gen, Critic: critic})
	g := exam(t, e, 1, "mastery_only")
	g.Edited, g.MultiStep = true, true
	for i := range 6 {
		r := g.Regions[0]
		r.Bounds = [4]int{i, 0, 120, 120}
		g.Regions = append(g.Regions, r)
	}
	out, err := e.Grade(ctx, owner, g)
	must(t, err)
	if out.ReviewReceipt == "" {
		t.Fatal(out)
	}
	count(t, e, "SELECT count(*) FROM question_results WHERE outcome='correct' AND earned_units IS NULL", 1)
	count(t, e, "SELECT count(*) FROM ai_grades WHERE jsonb_array_length(evidence->'Coverage')=8 AND evidence->'Coverage'->0->>'kind'='annotated_figure'", 1)
}

func TestConcurrentLateReview(t *testing.T) {
	for _, scenario := range []string{"teacher", "run", "lease", "tamper"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			waiting := make(chan struct{})
			resume := make(chan struct{})
			critic := model(func(in Turn) Reply {
				if in.Role == recheck {
					close(waiting)
					select {
					case <-resume:
					case <-ctx.Done():
					}
				}
				return pass(in)
			})
			e := fixture(t, Config{Generator: model(pass), Critic: critic})
			g := exam(t, e, 1, "points")
			finished := make(chan error, 1)
			go func() { _, err := e.Grade(ctx, owner, g); finished <- err }()
			select {
			case <-waiting:
			case err := <-finished:
				t.Fatalf("early exit: %v", err)
			case <-time.After(10 * time.Second):
				t.Fatal("no critic")
			}
			count(t, e, "SELECT count(*) FROM question_results", 0)
			count(t, e, "SELECT count(*) FROM ai_grades WHERE first_read IS NOT NULL AND second_read IS NOT NULL", 1)
			if _, err := e.Grade(ctx, owner, g); !errors.Is(err, ErrStale) {
				t.Fatal(err)
			}
			var err error
			switch scenario {
			case "teacher":
				zero := int32(0)
				_, err = e.domain.Grade(ctx, owner, g.Assessment, service.Score{Target: service.Target{Request: req(), Attempt: g.Attempt, Run: g.Run, Leaf: g.Leaf, Reason: "教师终判"}, Outcome: "wrong", Earned: &zero})
			case "run":
				_, err = e.pool.Exec(ctx, "UPDATE submissions SET run_id='replacement'")
			case "lease":
				_, err = e.pool.Exec(ctx, "UPDATE ai_jobs SET expires=clock_timestamp()-interval '1 minute'")
			case "tamper":
				_, err = e.pool.Exec(ctx, "UPDATE ai_grades SET second_read='{}'")
			}
			close(resume)
			must(t, err)
			if err = <-finished; !errors.Is(err, ErrStale) {
				t.Fatal(err)
			}
			count(t, e, "SELECT count(*) FROM question_results WHERE NOT teacher_locked", 0)
			count(t, e, "SELECT count(*) FROM decision_cards", 0)
			if scenario == "teacher" {
				count(t, e, "SELECT count(*) FROM question_results WHERE teacher_locked AND outcome='wrong'", 1)
				g.Expected = 1
				if _, err = e.Grade(ctx, owner, g); !errors.Is(err, ErrStale) {
					t.Fatal(err)
				}
			}
			if scenario == "lease" {
				out, err := e.Grade(ctx, owner, g)
				must(t, err)
				if out.CardID == "" || out.ReviewReceipt != "" {
					t.Fatal(out)
				}
				count(t, e, "SELECT count(*) FROM ai_calls", 3)
			}
		})
	}
}
