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

func parseCaddyfileM2(t *testing.T) ([]caddyMatcher, string) {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	caddyPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "deploy", "Caddyfile.m2-canary"))
	raw, err := os.ReadFile(caddyPath)
	if err != nil {
		t.Fatalf("read Caddyfile.m2-canary: %v", err)
	}
	text := string(raw)

	reMatcherBlock := regexp.MustCompile(`(?m)^\s*(@[a-z0-9_]+)\s*\{\n((?:.|\n)*?)^\s*\}`)
	reHandleBlock := regexp.MustCompile(`(?m)^\s*handle\s+(@[a-z0-9_]+)\s*\{\n\s*import\s+([a-z0-9_]+)\n\s*\}`)

	proxyByName := make(map[string]string)
	for _, m := range reHandleBlock.FindAllStringSubmatch(text, -1) {
		proxyByName[m[1]] = m[2]
	}

	var matchers []caddyMatcher
	for _, m := range reMatcherBlock.FindAllStringSubmatch(text, -1) {
		name, body := m[1], m[2]
		cm := caddyMatcher{name: name, methods: make(map[string]bool), proxy: proxyByName[name]}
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

func TestCaddyfileM2CanaryPositiveAndNegativeRouting(t *testing.T) {
	matchers, rawText := parseCaddyfileM2(t)
	if !strings.Contains(rawText, "flush_interval -1") || !strings.Contains(rawText, "BEGIN M2 GO CANARY") {
		t.Fatal("Caddyfile.m2-canary missing flush_interval -1 or M2 canary markers")
	}

	// Positive: M0 + M1-A + M1-B + M1-C + M2-A + M2-B + M2-C routes MUST route to Go
	positives := []struct {
		method, path, wantProxy string
	}{
		// M0 & M1
		{"GET", "/api/health", "m2_go_proxy"},
		{"POST", "/api/auth/login", "m2_go_proxy"},
		{"PATCH", "/api/admin/users/u1", "m2_go_proxy"},
		{"GET", "/api/providers", "m2_go_proxy"},
		{"POST", "/api/providers/p1/test", "m2_go_proxy"},
		{"POST", "/api/prompt-templates/t1/clone", "m2_go_proxy"},
		{"POST", "/api/assets/upload", "m2_go_proxy"},
		{"GET", "/api/papers/p1/pages/1", "m2_go_proxy"},
		{"GET", "/api/papers/p1/export", "m2_go_proxy"},
		{"GET", "/api/batches/b1/export-mistakes.zip", "m2_go_proxy"},
		{"GET", "/api/mistakes/m1/figure", "m2_go_proxy"},
		{"GET", "/api/student/mistakes/m1/figure", "m2_go_proxy"},
		{"POST", "/api/student/mistakes/export", "m2_go_proxy"},
		// M2-A (exact 5 routes)
		{"POST", "/api/tools/parse-docx", "m2_go_proxy"},
		{"POST", "/api/papers/import-docx", "m2_go_proxy"},
		{"POST", "/api/tools/recognize-question", "m2_go_proxy"},
		{"POST", "/api/papers/p1/questions/q1/redraw-figure", "m2_go_proxy"},
		{"POST", "/api/questions/q1/redraw-figure", "m2_go_proxy"},
		// M2-B (exact 13 routes)
		{"GET", "/api/questions", "m2_go_proxy"},
		{"POST", "/api/questions", "m2_go_proxy"},
		{"GET", "/api/questions/q1", "m2_go_proxy"},
		{"PATCH", "/api/questions/q1", "m2_go_proxy"},
		{"DELETE", "/api/questions/q1", "m2_go_proxy"},
		{"POST", "/api/questions/q1/verify", "m2_go_proxy"},
		{"POST", "/api/questions/delete-preview", "m2_go_proxy"},
		{"POST", "/api/questions/search", "m2_go_proxy"},
		{"POST", "/api/search", "m2_go_proxy"},
		{"GET", "/api/topics", "m2_go_proxy"},
		{"POST", "/api/topics", "m2_go_proxy"},
		{"PATCH", "/api/topics/tp1", "m2_go_proxy"},
		{"DELETE", "/api/topics/tp1", "m2_go_proxy"},
		// M2-C
		{"GET", "/api/papers/summary", "m2_go_proxy"},
		{"GET", "/api/papers", "m2_go_proxy"},
		{"POST", "/api/papers", "m2_go_proxy"},
		{"POST", "/api/papers/assemble", "m2_go_proxy"},
		{"GET", "/api/papers/p1", "m2_go_proxy"},
		{"PATCH", "/api/papers/p1", "m2_go_proxy"},
		{"DELETE", "/api/papers/p1", "m2_go_proxy"},
		{"POST", "/api/papers/p1/promote", "m2_go_proxy"},
		{"POST", "/api/papers/p1/run", "m2_go_proxy"},
		{"POST", "/api/papers/p1/index", "m2_go_proxy"},
		{"GET", "/api/papers/p1/events", "m2_go_sse_proxy"},
		{"POST", "/api/papers/p1/questions", "m2_go_proxy"},
		{"PATCH", "/api/papers/p1/questions/q1", "m2_go_proxy"},
		{"DELETE", "/api/papers/p1/questions/q1", "m2_go_proxy"},
		{"POST", "/api/papers/p1/questions/q1/split", "m2_go_proxy"},
		{"POST", "/api/papers/p1/questions/merge", "m2_go_proxy"},
		{"POST", "/api/papers/p1/questions/sort", "m2_go_proxy"},
		{"PATCH", "/api/paper-questions/pq1", "m2_go_proxy"},
		{"DELETE", "/api/paper-questions/pq1", "m2_go_proxy"},
		{"POST", "/api/paper-questions/pq1/split", "m2_go_proxy"},
		{"GET", "/api/mistakes/overview", "m2_go_proxy"},
		{"GET", "/api/mistakes", "m2_go_proxy"},
		{"POST", "/api/mistakes", "m2_go_proxy"},
		{"POST", "/api/mistakes/bulk", "m2_go_proxy"},
		{"GET", "/api/mistakes/m1", "m2_go_proxy"},
		{"PATCH", "/api/mistakes/m1", "m2_go_proxy"},
		{"DELETE", "/api/mistakes/m1", "m2_go_proxy"},
		{"POST", "/api/mistakes/m1/corrections", "m2_go_proxy"},
		{"GET", "/api/mistakes/m1/corrections/0/image", "m2_go_proxy"},
		{"HEAD", "/api/mistakes/m1/corrections/0/image", "m2_go_proxy"},
	}
	for _, tc := range positives {
		ok, proxy := matchCaddyGo(matchers, tc.method, tc.path)
		if !ok || proxy != tc.wantProxy {
			t.Errorf("expected %s %s -> %s, got matched=%v proxy=%q", tc.method, tc.path, tc.wantProxy, ok, proxy)
		}
	}

	// Negative: Milestone 3 unmigrated routes MUST NOT be swallowed by Go matchers!
	negatives := []struct{ method, path string }{
		{"GET", "/api/batches"},
		{"POST", "/api/batches"},
		{"GET", "/api/batches/b1"},
		{"POST", "/api/batches/b1/promote-paper"},
		{"GET", "/api/batches/b1/events"},
		{"GET", "/api/batches/b1/export/csv"},
		{"GET", "/api/submissions/s1"},
		{"POST", "/api/submissions/s1/run"},
		{"GET", "/api/submissions/s1/export.pdf"},
		{"PATCH", "/api/results/r1"},
		{"POST", "/api/results/r1/regrade"},
		{"GET", "/api/results/r1/slice"},
		{"GET", "/api/classes"},
		{"POST", "/api/classes"},
		{"GET", "/api/classes/c1/students/s1/mistakes"},
		{"GET", "/api/assignments"},
		{"POST", "/api/assignments"},
		{"GET", "/api/assignments/a1"},
		{"GET", "/api/student/classes"},
		{"GET", "/api/student/assignments"},
		{"GET", "/api/student/assignments/a1"},
		{"GET", "/api/student/mistakes"},
		{"POST", "/api/student/mistakes/m1/hint"},
		{"POST", "/api/mistakes/search"},
		{"POST", "/api/mistakes/search-by-image"},
		{"POST", "/api/mistakes/m1/hint"},
		{"POST", "/api/mistakes/m1/similar"},
		{"POST", "/api/mistakes/m1/corrections/check"},
		{"POST", "/api/mistakes/m1/index"},
	}
	for _, tc := range negatives {
		if ok, proxy := matchCaddyGo(matchers, tc.method, tc.path); ok {
			t.Errorf("Milestone 3 route %s %s MUST fall through to TS api:8082, but matched Go (%s)", tc.method, tc.path, proxy)
		}
	}
}
