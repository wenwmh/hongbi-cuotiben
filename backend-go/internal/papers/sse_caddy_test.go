package papers_test

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/papers"
)

func TestPaperEventHubSingleConnFanOutAndZeroLeak(t *testing.T) {
	f := newPaperFixture(t)
	f.seedUser("t1", "teacher_sse", "teacher", "StrongPass!1234")
	cookie := f.login("teacher_sse", "StrongPass!1234")

	now := time.Now().UTC()
	_, err := f.pg.Pool.Exec(context.Background(),
		`INSERT INTO papers (id, owner_id, title, subject, source_files, answer_files, status, progress_text, created_at, updated_at)
		 VALUES ('p-sse-1', 't1', 'SSE试卷1', '数学', '[{"key":"k1","mime":"application/pdf","name":"a.pdf","bytes":10}]'::jsonb, '[]'::jsonb, 'done', '完成', $1, $1),
		        ('p-sse-2', 't1', 'SSE试卷2', '数学', '[]'::jsonb, '[]'::jsonb, 'done', '完成', $1, $1)`,
		now,
	)
	if err != nil {
		t.Fatalf("seed sse papers: %v", err)
	}

	// Test direct PaperEventHub single-connection PG LISTEN multiplexing across 5 subscribers
	hub := papers.NewPaperEventHub(f.pg.Pool, nil)
	defer hub.Close()

	var unsubs []func()
	chs := make([]<-chan papers.PaperProgressEvent, 5)
	for i := 0; i < 4; i++ {
		ch, unsub := hub.Subscribe("p-sse-1", 16)
		chs[i] = ch
		unsubs = append(unsubs, unsub)
	}
	otherCh, unsubOther := hub.Subscribe("p-sse-2", 16)
	chs[4] = otherCh
	unsubs = append(unsubs, unsubOther)

	select {
	case <-hub.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("PaperEventHub did not become ready in time")
	}

	if got := hub.ActiveConnCount(); got != 1 {
		t.Fatalf("expected exactly 1 dedicated PG LISTEN connection across 5 subscribers, got %d", got)
	}
	if got := hub.SubscriberCount(); got != 5 {
		t.Fatalf("expected 5 subscribers, got %d", got)
	}

	// Emit PG NOTIFY hongbi_paper_events
	_, err = f.pg.Pool.Exec(context.Background(),
		`SELECT pg_notify($1, $2)`,
		papers.PaperNotifyChannel,
		`{"type":"paper","paperId":"p-sse-1","status":"extracting","progressText":"正在提取第 1/3 页"}`,
	)
	if err != nil {
		t.Fatalf("pg_notify failed: %v", err)
	}

	for i := 0; i < 4; i++ {
		select {
		case ev := <-chs[i]:
			if ev.PaperID != "p-sse-1" || ev.Status != "extracting" {
				t.Fatalf("subscriber %d got unexpected event: %+v", i, ev)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("subscriber %d timed out waiting for fan-out event", i)
		}
	}
	// Verify p-sse-2 did NOT receive p-sse-1 event
	select {
	case ev := <-otherCh:
		t.Fatalf("cross-paper leak: p-sse-2 received %+v", ev)
	case <-time.After(150 * time.Millisecond):
	}

	for _, u := range unsubs {
		u()
	}
	if got := hub.SubscriberCount(); got != 0 {
		t.Fatalf("expected 0 subscribers after unsubscribe, got %d", got)
	}

	// End-to-end HTTP SSE test through httptest.Server + POST /api/papers/p-sse-1/run
	ts := httptest.NewServer(f.server.Handler())
	defer ts.Close()

	sseCtx, cancelSSE := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancelSSE()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/api/papers/p-sse-1/events", nil)
	sseReq.AddCookie(cookie)

	resp, err := ts.Client().Do(sseReq)
	if err != nil {
		t.Fatalf("connect SSE failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "text/event-stream") {
		t.Fatalf("unexpected SSE headers: status=%d ct=%s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}

	gotSnapshot := make(chan string, 1)
	gotProgress := make(chan string, 1)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(resp.Body)
		var curEvent string
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "event: ") {
				curEvent = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				data := strings.TrimPrefix(line, "data: ")
				if curEvent == "snapshot" {
					select {
					case gotSnapshot <- data:
					default:
					}
				} else if curEvent == "progress" {
					select {
					case gotProgress <- data:
					default:
					}
				}
			}
		}
	}()

	select {
	case snap := <-gotSnapshot:
		if !strings.Contains(snap, `"id":"p-sse-1"`) {
			t.Fatalf("unexpected initial snapshot: %s", snap)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for initial SSE snapshot")
	}

	// Allow internal hub LISTEN to establish, then trigger POST /api/papers/p-sse-1/run (atomic River + PG NOTIFY)
	time.Sleep(150 * time.Millisecond)
	runRec := f.doJSON(http.MethodPost, "/papers/p-sse-1/run", nil, cookie)
	if runRec.Code != http.StatusOK {
		t.Fatalf("POST /papers/p-sse-1/run failed: %d %s", runRec.Code, runRec.Body.String())
	}

	select {
	case prog := <-gotProgress:
		if !strings.Contains(prog, `"paperId":"p-sse-1"`) || !strings.Contains(prog, `"status":"queued"`) {
			t.Fatalf("unexpected progress frame: %s", prog)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for live SSE progress event after /run")
	}

	cancelSSE()
	_ = resp.Body.Close()
	wg.Wait()
}

type caddyMatcher struct {
	name    string
	methods map[string]bool
	paths   []string
	re      *regexp.Regexp
	proxy   string
}

func parseCaddyfileProd(t *testing.T) ([]caddyMatcher, string) {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	caddyPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "deploy", "Caddyfile.prod"))
	raw, err := os.ReadFile(caddyPath)
	if err != nil {
		t.Fatalf("read Caddyfile.prod: %v", err)
	}
	text := string(raw)

	reMatcherBlock := regexp.MustCompile(`(?m)^\s*(@[a-z0-9_]+)\s*\{\n((?:.|\n)*?)^\s*\}`)
	var matchers []caddyMatcher
	for _, m := range reMatcherBlock.FindAllStringSubmatch(text, -1) {
		name, body := m[1], m[2]
		cm := caddyMatcher{name: name, methods: make(map[string]bool), proxy: "go_sse"}
		for _, line := range strings.Split(body, "\n") {
			fields := strings.Fields(strings.TrimSpace(line))
			if len(fields) < 2 {
				continue
			}
			switch fields[0] {
			case "method":
				for _, meth := range fields[1:] {
					cm.methods[meth] = true
				}
			case "path":
				cm.paths = append(cm.paths, fields[1:]...)
			case "path_regexp":
				cm.re = regexp.MustCompile(fields[1])
			}
		}
		matchers = append(matchers, cm)
	}
	return matchers, text
}

func matchCaddyGo(matchers []caddyMatcher, method, reqPath string) (matched bool, proxy string) {
	for _, m := range matchers {
		if m.proxy == "" {
			continue
		}
		if len(m.methods) > 0 && !m.methods[method] {
			continue
		}
		for _, p := range m.paths {
			if p == reqPath {
				return true, m.proxy
			}
		}
		if m.re != nil && m.re.MatchString(reqPath) {
			return true, m.proxy
		}
	}
	return false, ""
}

func TestCaddyfileProdFullCutoverAndSSERouting(t *testing.T) {
	matchers, rawText := parseCaddyfileProd(t)
	for _, want := range []string{"flush_interval -1", "read_timeout 0", "max_size 76MB", "handle /api/*", "hongbi-core:8083"} {
		if !strings.Contains(rawText, want) {
			t.Fatalf("Caddyfile.prod missing %q", want)
		}
	}
	if strings.Contains(rawText, "api:8082") {
		t.Fatal("Caddyfile.prod must not reference retired TS upstream api:8082")
	}
	for _, ssePath := range []string{"/api/papers/p1/events", "/api/batches/b1/events"} {
		if ok, _ := matchCaddyGo(matchers, "GET", ssePath); !ok {
			t.Errorf("expected GET %s to match @go_sse", ssePath)
		}
	}
	for _, nonSSE := range []string{"/api/papers", "/api/papers/p1", "/api/batches/b1/stats", "/api/student/mistakes"} {
		if ok, _ := matchCaddyGo(matchers, "GET", nonSSE); ok {
			t.Errorf("non-SSE path GET %s must not match @go_sse", nonSSE)
		}
	}
}
