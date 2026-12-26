package aiengine

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/png"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

func TestImageTools(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 100, 100))
	for i := range img.Pix {
		img.Pix[i] = 255
	}
	img.Pix[0], img.Pix[1], img.Pix[2] = 240, 240, 240
	s := slice{raw: img}
	for _, mode := range []string{"raw", "dewatermark", "pencil_boost", "ink_separate"} {
		view, err := s.view(inspect, mode, nil)
		must(t, err)
		r, _, _, _ := view.At(0, 0).RGBA()
		if view.Bounds().Dx() != 200 || r>>8 != 240 {
			t.Fatalf("%s erased pencil", mode)
		}
	}
	if _, err := s.view(overlay, "", [][]int{{1, 2, 100, 101}}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	view, err := s.view(overlay, "", [][]int{{3, 2, 90, 91}})
	must(t, err)
	r, _, _, _ := view.At(103, 2).RGBA()
	if r>>8 != 192 {
		t.Fatal("bounding box missing")
	}
	if visible(image.NewGray(image.Rect(0, 0, 4, 4))) {
		t.Fatal("blank accepted")
	}
	if _, err = (StreamingModel{}).Turn(t.Context(), Turn{}); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
}

func TestReadOnlyToolsAndMath(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{Tools: client(t), Generator: model(pass)})
	g := exam(t, e, 2, "points")
	calls := 0
	e.cfg.Critic = model(func(in Turn) Reply {
		calls++
		if len(in.Images) != 2 {
			t.Fatal("evidence truncated")
		}
		switch calls {
		case 1:
			r := reply(in, map[string]any{"page_id": g.Regions[1].Page, "index": 0, "enhance": "pencil_boost"})
			r.Tool = inspect
			return r
		case 2:
			all, err := png.DecodeConfig(bytes.NewReader(in.Images[0]))
			must(t, err)
			pair, err := png.DecodeConfig(bytes.NewReader(in.Images[1]))
			must(t, err)
			if all.Height < 480 || pair.Width != 640 {
				t.Fatal(all, pair)
			}
		case 3:
			r := reply(in, map[string]string{"student": "2", "reference": "2"})
			r.Tool = verify
			return r
		}
		return pass(in)
	})
	out, err := e.Grade(ctx, owner, g)
	must(t, err)
	if out.ReviewReceipt == "" || calls != 4 {
		t.Fatal(out)
	}
	count(t, e, "SELECT count(*) FROM ai_calls WHERE state='done' AND tool IN ('inspect_region','verify_math')", 2)
	g.Leaf = "1"
	e.cfg.Critic = model(func(in Turn) Reply {
		r := reply(in, map[string]any{"page_id": "someone-else", "index": 0, "enhance": "raw"})
		r.Tool = inspect
		return r
	})
	out, err = e.Grade(ctx, owner, g)
	must(t, err)
	if out.ReviewReceipt != "" || out.CardID == "" {
		t.Fatal(out)
	}
	count(t, e, "SELECT count(*) FROM ai_calls WHERE state='failed' AND tool='inspect_region'", 1)
}

func claimed(t *testing.T, e *Engine, id string) *task {
	t.Helper()
	work := e.task(owner, "batch", "item", id)
	must(t, pgx.BeginFunc(t.Context(), e.pool, func(tx pgx.Tx) error {
		_, err := work.claim(t.Context(), tx, id, &struct{}{})
		return err
	}))
	return work
}

func TestAtomicBudgetsAndUnknownOutcome(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{Limits: Limits{Batch: 8, Question: 2, Task: 1}})
	first := claimed(t, e, "first")
	var calls atomic.Int32
	timeout := func(context.Context) (string, int64, error) {
		calls.Add(1)
		return "", 0, context.DeadlineExceeded
	}
	if err := first.call(ctx, "initial", initial, "digest", timeout); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if err := first.call(ctx, "initial", initial, "digest", timeout); !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	if err := first.call(ctx, "next", initial, "digest", timeout); !errors.Is(err, ErrBudget) {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for _, job := range []string{"second", "third"} {
		work := claimed(t, e, job)
		wg.Add(1)
		go func() {
			defer wg.Done()
			err := work.call(ctx, "initial", initial, "digest", timeout)
			if !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, ErrBudget) {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if calls.Load() != 2 {
		t.Fatal(calls.Load())
	}
	count(t, e, "SELECT count(*) FROM ai_calls WHERE state='unknown'", 2)
	count(t, e, "SELECT count(*) FROM ai_budget WHERE used=2", 2)
	count(t, e, "SELECT count(*) FROM ai_budget WHERE used=1", 2)
}

func TestExpiredFigureLeaseDoesNotReplay(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{Generator: model(pass), Critic: model(pass)})
	p := draft(t, e, "q")
	e.cfg.Generator = model(func(in Turn) Reply {
		_, err := e.pool.Exec(ctx, "UPDATE ai_jobs SET expires=clock_timestamp()-interval '1 minute'")
		must(t, err)
		return pass(in)
	})
	_, err := e.Draw(ctx, owner, p)
	if !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	count(t, e, "SELECT count(*) FROM decision_cards", 0)
	out, err := e.Draw(ctx, owner, p)
	must(t, err)
	if out.CardID == "" || out.Rounds != 0 || out.State != "pending" {
		t.Fatal(out)
	}
	count(t, e, "SELECT count(*) FROM ai_calls WHERE state='unknown'", 1)
	count(t, e, "SELECT count(*) FROM published_questions", 0)
}

func TestSandboxRejectsSwappedReceipt(t *testing.T) {
	ctx := t.Context()
	c := client(t)
	job := hash("job")
	r, err := c.RenderDiagramCode(ctx, pytools.DiagramRenderCodeRequest{Code: code, ExpectedLabels: []string{"O"}, TenantID: "t", JobID: job})
	must(t, err)
	if _, err = gateImage(r, Panel{Labels: []string{"O"}}); err != nil {
		t.Fatal(err)
	}
	req := pytools.PDFRenderSVGRequest{TenantID: "t", JobID: hash("wrong"), SVG: r.SVG, ExpectedLabels: []string{"O"}, ExpectedSHA256: r.SanitizedSHA256, ExpectedPolicyVersion: gatePolicy, Gate1Receipt: r.Gate1Receipt}
	if _, err = c.RenderApprovedSVGToVectorPDF(ctx, req); err == nil {
		t.Fatal("cross-job receipt")
	}
	req.JobID = job
	req.SVG = string(bytes.Replace([]byte(req.SVG), []byte(">O<"), []byte(">X<"), 1))
	req.ExpectedSHA256 = digest([]byte(req.SVG))
	if _, err = c.RenderApprovedSVGToVectorPDF(ctx, req); err == nil {
		t.Fatal("changed SVG")
	}
}

func TestAutomaticWriteRequiresReview(t *testing.T) {
	ctx := t.Context()
	e := fixture(t, Config{})
	g := exam(t, e, 1, "points")
	units := int32(100)
	score := service.Score{Target: service.Target{Request: req(), Attempt: g.Attempt, Run: g.Run, Leaf: g.Leaf, Reason: "test"}, Outcome: "correct", Earned: &units}
	_, err := e.domain.AICommand(ctx, owner, g.Assessment, func(c service.AITransaction) error {
		_, err := c.RecordReview(score, false)
		return err
	})
	if !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	result, err := e.domain.WorkerScore(ctx, owner, g.Assessment, score)
	must(t, err)
	if result.CardID == "" {
		t.Fatal(result)
	}
	count(t, e, "SELECT count(*) FROM question_results WHERE earned_units IS NULL AND outcome='ungraded'", 1)
}
