package httpx_test

import (
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

func TestM3FullRouteInventoryAndCaddyParity(t *testing.T) {
	pg := testpg.Open(t)
	dir := t.TempDir()
	store, err := storage.NewLocalFS(dir)
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	box, err := crypto.NewSecretBox(testEncKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: "http://127.0.0.1:8010"})
	if err != nil {
		t.Fatalf("pytools.NewClient: %v", err)
	}
	defer pyClient.Close()

	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config: &config.Config{
			PublicOrigin:    testOrigin,
			CookieSecure:    true,
			Brand:           config.DefaultBrandConfig,
			StorageDriver:   "local",
			LocalStorageDir: dir,
			WorkDir:         dir,
			PyToolsURL:      "http://127.0.0.1:8010",
			Port:            8083,
		},
		Pool:    pg.Pool,
		Box:     box,
		Storage: store,
		PyTools: pyClient,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer httpx.CloseM2CHubs(srv)
	defer httpx.CloseM3BHubs(srv)

	type routePair struct{ method, route string }
	var routes []routePair
	seen := make(map[string]bool)
	err = chi.Walk(srv.Router(), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		key := method + " " + route
		if seen[key] {
			t.Fatalf("duplicate chi route registration: %s", key)
		}
		seen[key] = true
		routes = append(routes, routePair{method: method, route: route})
		return nil
	})
	if err != nil {
		t.Fatalf("chi.Walk: %v", err)
	}

	// Exact integrated Go chi route count:
	// 60 (M0+M1 incl. /livez, /ready, /readyz, /auth/activate-student) + 5 (M2-A) + 15 (M2-B) + 31 (M2-C) = 111
	// + 10 (M3-A) + 36 (M3-B: 34 logical + 2 HEAD) + 46 (M3-C: 37 logical + 9 HEAD) + 2 (report, similar) + 3 (search, generation, replace) = 208.
	if len(routes) != 208 {
		t.Fatalf("expected 208 total Go route registrations across M0+M1+M2+M3, got %d: %+v", len(routes), routes)
	}

	requiredM3Routes := []string{
		"POST /api/v2/search",
		"POST /api/admin/search-index/generations",
		"POST /api/papers/{id}/questions/{qid}/replace",
		// M3-A (10)
		"POST /api/tools/sort-pages",
		"POST /api/batches/{id}/summary",
		"POST /api/mistakes/search",
		"POST /api/mistakes/search-by-image",
		"POST /api/mistakes/{id}/index",
		"POST /api/mistakes/{id}/corrections/check",
		"POST /api/mistakes/{id}/hint",
		"POST /api/mistakes/{id}/similar",
		"POST /api/student/mistakes/search-by-image",
		"POST /api/student/mistakes/{id}/corrections/check",
		// M3-B (34 + 2 HEAD = 36)
		"GET /api/batches/summary",
		"GET /api/batches",
		"POST /api/batches",
		"PATCH /api/batches/{id}",
		"GET /api/batches/{id}",
		"DELETE /api/batches/{id}",
		"PATCH /api/batches/{id}/publish",
		"POST /api/batches/{id}/link-paper",
		"POST /api/batches/{id}/submissions",
		"POST /api/batches/{id}/run",
		"GET /api/batches/{id}/events",
		"GET /api/batches/{id}/stats",
		"POST /api/batches/{id}/solve-anchor",
		"PATCH /api/batches/{id}/draft-standard",
		"DELETE /api/batches/{id}/draft-standard",
		"POST /api/batches/{id}/calibrate-question",
		"POST /api/batches/{id}/promote-paper",
		"GET /api/batches/{id}/export/{format}",
		"GET /api/submissions/{id}",
		"POST /api/submissions/{id}/run",
		"DELETE /api/submissions/{id}",
		"GET /api/submissions/{id}/pages/{page}",
		"HEAD /api/submissions/{id}/pages/{page}",
		"GET /api/submissions/{id}/export.pdf",
		"GET /api/results/{resultId}/slice",
		"HEAD /api/results/{resultId}/slice",
		"POST /api/results/{resultId}/recrop-slice",
		"DELETE /api/results/{resultId}/answer-regions/{regionIndex}",
		"PATCH /api/results/{resultId}",
		"POST /api/results/{resultId}/undo",
		"POST /api/results/{resultId}/resolve-recheck",
		"POST /api/results/{resultId}/regrade",
		"POST /api/submissions/{id}/results",
		"POST /api/results/{resultId}/split",
		"POST /api/submissions/{id}/results/merge",
		"DELETE /api/results/{resultId}",
		// M0/M1 Track I2 infra & auth additions
		"GET /api/livez",
		"GET /api/ready",
		"GET /api/readyz",
		"POST /api/auth/activate-student",
		// M3-C (37 + 9 HEAD = 46)
		"GET /api/classes",
		"POST /api/classes",
		"POST /api/classes/{id}/refresh-code",
		"GET /api/classes/{id}/students",
		"POST /api/classes/{id}/students",
		"POST /api/classes/{id}/students/bulk",
		"POST /api/classes/{id}/students/onboard",
		"POST /api/students/{id}/temporary-password",
		"DELETE /api/classes/{id}/students/{studentId}",
		"GET /api/classes/{id}/students/{studentId}/mistakes",
		"GET /api/classes/{id}/students/{studentId}/mistakes/{resultId}/figure",
		"HEAD /api/classes/{id}/students/{studentId}/mistakes/{resultId}/figure",
		"GET /api/assignments",
		"POST /api/assignments",
		"GET /api/assignments/{id}",
		"PATCH /api/assignments/{id}",
		"DELETE /api/assignments/{id}",
		"GET /api/assignments/{id}/attachments/{index}",
		"HEAD /api/assignments/{id}/attachments/{index}",
		"POST /api/assignments/{id}/grade",
		"POST /api/assignments/{id}/return",
		"POST /api/student/classes/join",
		"GET /api/student/classes",
		"DELETE /api/student/classes/{id}",
		"GET /api/student/assignments",
		"GET /api/student/assignments/{id}",
		"POST /api/student/assignments/{id}/submit",
		"GET /api/student/assignments/{id}/files/{index}",
		"HEAD /api/student/assignments/{id}/files/{index}",
		"GET /api/student/assignments/{id}/results/{resultId}/figure",
		"HEAD /api/student/assignments/{id}/results/{resultId}/figure",
		"GET /api/student/assignments/{id}/pages/{page}",
		"HEAD /api/student/assignments/{id}/pages/{page}",
		"GET /api/student/assignments/{id}/export.pdf",
		"GET /api/student/classes/{id}/feedback-archive.zip",
		"GET /api/student/assignments/{id}/snapshot-figures/{index}",
		"HEAD /api/student/assignments/{id}/snapshot-figures/{index}",
		"GET /api/student/mistakes",
		"HEAD /api/student/mistakes",
		"GET /api/student/mistakes/{id}",
		"HEAD /api/student/mistakes/{id}",
		"PATCH /api/student/mistakes/{id}",
		"POST /api/student/mistakes/{id}/hint",
		"POST /api/student/mistakes/{id}/corrections",
		"GET /api/student/mistakes/{id}/corrections/{index}/image",
		"HEAD /api/student/mistakes/{id}/corrections/{index}/image",
	}
	for _, want := range requiredM3Routes {
		if !seen[want] {
			t.Errorf("missing expected M3 Go route registration: %s", want)
		}
	}

	_, thisFile, _, _ := runtime.Caller(0)
	caddyPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "deploy", "Caddyfile.prod"))
	caddyRaw, err := os.ReadFile(caddyPath)
	if err != nil {
		t.Fatalf("read Caddyfile.prod: %v", err)
	}
	caddyText := string(caddyRaw)

	// Strip comment lines so directive checks only inspect active (uncommented) Caddy config.
	var activeLines []string
	for _, line := range strings.Split(caddyText, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.Contains(trimmed, "api:8082") {
			t.Fatalf("Caddyfile.prod contains active legacy TS upstream line: %s", trimmed)
		}
		activeLines = append(activeLines, line)
	}
	activeText := strings.Join(activeLines, "\n")

	// Verify @go_sse matcher and zero-buffer SSE handler block.
	reSSEMatcher := regexp.MustCompile(`(?m)^\s*@go_sse\s*\{\n((?:.|\n)*?)^\s*\}`)
	sseMatch := reSSEMatcher.FindStringSubmatch(activeText)
	if len(sseMatch) < 2 {
		t.Fatal("Caddyfile.prod missing @go_sse named matcher block")
	}
	var sseRegex *regexp.Regexp
	sseMethods := make(map[string]bool)
	for _, line := range strings.Split(sseMatch[1], "\n") {
		f := strings.Fields(strings.TrimSpace(line))
		if len(f) < 2 {
			continue
		}
		switch f[0] {
		case "method":
			for _, m := range f[1:] {
				sseMethods[m] = true
			}
		case "path_regexp":
			sseRegex = regexp.MustCompile(f[1])
		}
	}
	if sseRegex == nil || !sseMethods["GET"] {
		t.Fatalf("invalid @go_sse matcher: methods=%v regex=%v", sseMethods, sseRegex)
	}

	reSSEHandle := regexp.MustCompile(`(?s)handle\s+@go_sse\s*\{(.*?)\n\t\}`)
	sseHandle := reSSEHandle.FindStringSubmatch(activeText)
	if len(sseHandle) < 2 || !strings.Contains(sseHandle[1], "flush_interval -1") ||
		!strings.Contains(sseHandle[1], "read_timeout 0") ||
		!strings.Contains(sseHandle[1], "{$GO_API_UPSTREAM:hongbi-core:8083}") {
		t.Fatalf("Caddyfile.prod handle @go_sse missing zero-buffer or read_timeout 0 settings")
	}

	reAPIHandle := regexp.MustCompile(`(?s)handle\s+/api/\*\s*\{(.*?)\n\t\}`)
	apiHandle := reAPIHandle.FindStringSubmatch(activeText)
	if len(apiHandle) < 2 || !strings.Contains(apiHandle[1], "flush_interval -1") ||
		!strings.Contains(apiHandle[1], "{$GO_API_UPSTREAM:hongbi-core:8083}") {
		t.Fatalf("Caddyfile.prod handle /api/* missing Go upstream or flush_interval -1")
	}
	if !strings.Contains(activeText, "max_size 76MB") {
		t.Fatal("Caddyfile.prod missing max_size 76MB request_body limit")
	}

	// Verify 1:1 parity across all 208 registered routes: every route hits /api/* Go upstream,
	// and @go_sse matches strictly the 2 real-time SSE routes (/api/papers/{id}/events & /api/batches/{id}/events).
	reParam := regexp.MustCompile(`\{[^/}]+\}`)
	var sseMatched []string
	for _, rt := range routes {
		if !strings.HasPrefix(rt.route, "/api/") {
			t.Errorf("registered route %s %s does not live under /api/* in Caddyfile.prod", rt.method, rt.route)
		}
		sample := strings.ReplaceAll(rt.route, "{index}", "0")
		sample = reParam.ReplaceAllString(sample, "id123")
		sample = strings.ReplaceAll(sample, "/*", "/sub/asset.png")
		if sseMethods[rt.method] && sseRegex.MatchString(sample) {
			sseMatched = append(sseMatched, rt.method+" "+rt.route)
		}
	}
	sort.Strings(sseMatched)
	wantSSE := []string{"GET /api/batches/{id}/events", "GET /api/papers/{id}/events"}
	if strings.Join(sseMatched, ",") != strings.Join(wantSSE, ",") {
		t.Fatalf("Caddyfile.prod @go_sse matched %v, want exact %v", sseMatched, wantSSE)
	}
}
