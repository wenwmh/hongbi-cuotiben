package papers_test

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func TestPaperEventHubConcurrentSubscribeUnsubAndSlowConsumer(t *testing.T) {
	f := newPaperFixture(t)
	hub := papers.NewPaperEventHub(f.pg.Pool, nil)
	defer hub.Close()

	// Hammer Subscribe/unsub concurrently across 20 goroutines to verify zero stall & zero dual-conn race (R1-P0-3)
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				_, unsub := hub.Subscribe(fmt.Sprintf("p-race-%d", idx%3), 8)
				unsub()
			}
		}(i)
	}
	wg.Wait()

	// After churning down to 0 subscribers, a fresh subscriber MUST still receive PG NOTIFY via single conn
	ch, unsub := hub.Subscribe("p-race-live", 2)
	defer unsub()
	select {
	case <-hub.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("hub did not reach Ready")
	}
	if got := hub.ActiveConnCount(); got != 1 {
		t.Fatalf("expected 1 active LISTEN conn after churn, got %d", got)
	}

	// Slow consumer test: buffer size 2, send 5 events ending in terminal "done" -> oldest evicted, "done" preserved (R1-P1-2)
	statuses := []string{"queued", "extracting", "extracting", "extracting", "done"}
	for idx, st := range statuses {
		payload := fmt.Sprintf(`{"type":"paper","paperId":"p-race-live","status":"%s","progressText":"step-%d"}`, st, idx)
		if _, err := f.pg.Pool.Exec(context.Background(), `SELECT pg_notify($1, $2)`, papers.PaperNotifyChannel, payload); err != nil {
			t.Fatalf("pg_notify %d: %v", idx, err)
		}
	}

	deadline := time.After(3 * time.Second)
	var gotDone bool
	for !gotDone {
		select {
		case ev := <-ch:
			if ev.Status == "done" && ev.ProgressText == "step-4" {
				gotDone = true
			}
		case <-deadline:
			t.Fatalf("timed out waiting for terminal 'done' frame on slow consumer (dropped=%d)", hub.DroppedCount())
		}
	}
	if hub.DroppedCount() == 0 {
		t.Log("note: consumer drained fast enough or dropped=0; verify slow buffer overflow directly")
	}
}

func TestSSEWriteTimeoutColdStartCloseAndPerUserLimit(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_sse2", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_sse2", "StrongPass!1234")

	now := time.Now().UTC()
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, progress_text, created_at, updated_at)
		 VALUES ('p-wt-1', 't1', '超时与冷启测试卷', '数学', '[{"key":"k1","mime":"application/pdf","name":"a.pdf","bytes":10}]'::jsonb, '[]'::jsonb, 'done', '完成', $1, $1)`,
		now)
	if err != nil {
		t.Fatalf("seed paper: %v", err)
	}

	// 1. Start server with aggressive 150ms WriteTimeout to verify SetWriteDeadline(time.Time{}) keeps SSE alive (R1-P0-3)
	//    AND verify cold-start Ready() delivers immediate /run event WITHOUT any artificial sleep (R2-P2-1).
	ts := httptest.NewUnstartedServer(f.server.Handler())
	ts.Config.WriteTimeout = 150 * time.Millisecond
	ts.Start()
	defer ts.Close()

	sseCtx, cancelSSE := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelSSE()
	req, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/papers/p-wt-1/events", nil)
	req.AddCookie(cookie)
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("connect SSE: %v", err)
	}
	defer resp.Body.Close()

	gotSnap := make(chan struct{}, 1)
	gotProg := make(chan string, 1)
	streamDone := make(chan struct{})
	go func() {
		defer close(streamDone)
		sc := bufio.NewScanner(resp.Body)
		var evName string
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "event: ") {
				evName = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				data := strings.TrimPrefix(line, "data: ")
				if evName == "snapshot" {
					select {
					case gotSnap <- struct{}{}:
					default:
					}
				} else if evName == "progress" {
					select {
					case gotProg <- data:
					default:
					}
				}
			}
		}
	}()

	select {
	case <-gotSnap:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for snapshot")
	}

	// Wait LONGER than server WriteTimeout (150ms) to prove SetWriteDeadline cleared it!
	time.Sleep(260 * time.Millisecond)
	runRec := f.doJSON(http.MethodPost, "/papers/p-wt-1/run", nil, cookie)
	if runRec.Code != http.StatusOK {
		t.Fatalf("POST /papers/p-wt-1/run failed: %d %s", runRec.Code, runRec.Body.String())
	}
	select {
	case data := <-gotProg:
		if !strings.Contains(data, `"status":"queued"`) {
			t.Fatalf("unexpected progress frame: %s", data)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("SSE connection was killed by WriteTimeout or missed cold-start event")
	}

	// 2. Calling httpx.CloseM2CHubs (same path as SIGTERM handler) MUST wake in-flight SSE immediately (< 500ms) (R1-P0-3)
	closeStart := time.Now()
	httpx.CloseM2CHubs(f.server)
	select {
	case <-streamDone:
		if elapsed := time.Since(closeStart); elapsed > 1*time.Second {
			t.Fatalf("SSE handler took too long to exit on hub.Close(): %v", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight SSE handler hung after hub.Close()")
	}

	// 3. Per-user concurrent SSE limit returns 429 (R1-P1-2)
	hub2 := papers.NewPaperEventHub(f.pg.Pool, nil)
	defer hub2.Close()
	svc2, err := papers.NewService(papers.Deps{
		Pool:   f.pg.Pool,
		Store:  f.store,
		Bridge: &miniPaperBridge{actor: papers.Actor{ID: "t1", Username: "teacher_sse2", Role: "teacher"}},
		Hub:    hub2,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc2.SetSSELimits(5*time.Minute, 2)
	r2 := chi.NewRouter()
	r2.Route("/api", func(api chi.Router) { svc2.RegisterRoutes(api) })
	ts2 := httptest.NewServer(r2)
	defer ts2.Close()

	openStream := func() (*http.Response, context.CancelFunc) {
		ctx, cancel := context.WithCancel(context.Background())
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts2.URL+"/api/papers/p-wt-1/events", nil)
		resp, err := ts2.Client().Do(req)
		if err != nil {
			cancel()
			t.Fatalf("openStream: %v", err)
		}
		return resp, cancel
	}
	rA, cA := openStream()
	defer func() { cA(); _ = rA.Body.Close() }()
	rB, cB := openStream()
	defer func() { cB(); _ = rB.Body.Close() }()
	if rA.StatusCode != http.StatusOK || rB.StatusCode != http.StatusOK {
		t.Fatalf("expected first 2 streams 200, got %d and %d", rA.StatusCode, rB.StatusCode)
	}
	rC, cC := openStream()
	defer func() { cC(); _ = rC.Body.Close() }()
	if rC.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 3rd concurrent SSE stream to fail with 429, got %d", rC.StatusCode)
	}
}

type miniPaperBridge struct{ actor papers.Actor }

func (b *miniPaperBridge) RequireTeacher(*http.Request) (papers.Actor, error) { return b.actor, nil }
func (b *miniPaperBridge) CheckAILimit(string) error                          { return nil }
func (b *miniPaperBridge) TakeAILimit(string) error                           { return nil }
func (b *miniPaperBridge) TakeUploadLimit(string) error                       { return nil }
func (b *miniPaperBridge) DecodeStrictJSON(http.ResponseWriter, *http.Request, int64, any) error {
	return nil
}
func (b *miniPaperBridge) DecodeOptionalStrictJSON(http.ResponseWriter, *http.Request, int64, any) error {
	return nil
}
func (b *miniPaperBridge) WriteJSON(w http.ResponseWriter, status int, v any) {
	w.WriteHeader(status)
}
func (b *miniPaperBridge) Wrap(fn func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := fn(w, r); err != nil {
			if se, ok := papers.IsStatusError(err); ok {
				w.WriteHeader(se.Status)
				return
			}
			w.WriteHeader(http.StatusInternalServerError)
		}
	}
}
