package classroom_test

import (
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestM3CRouteInventoryAndCaddyfileM3FullParity(t *testing.T) {
	f := newClassroomFixture(t, false)

	registered := make(map[string]bool)
	err := chi.Walk(f.srv.Router(), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		key := method + " " + route
		if registered[key] {
			t.Fatalf("duplicate chi route registration: %s", key)
		}
		registered[key] = true
		return nil
	})
	if err != nil {
		t.Fatalf("chi.Walk: %v", err)
	}

	// Exact 30 M3-C logical routes + 6 HEAD media routes = 36 chi registrations (#45-#74).
	wantM3CRoutes := []string{
		"GET /api/classes",
		"POST /api/classes",
		"GET /api/classes/{id}/students",
		"POST /api/classes/{id}/students",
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
		"GET /api/student/mistakes",
		"GET /api/student/mistakes/{id}",
		"PATCH /api/student/mistakes/{id}",
		"POST /api/student/mistakes/{id}/corrections",
		"GET /api/student/mistakes/{id}/corrections/{index}/image",
		"HEAD /api/student/mistakes/{id}/corrections/{index}/image",
	}
	if len(wantM3CRoutes) != 36 {
		t.Fatalf("expected 36 M3-C method+path expectations, got %d", len(wantM3CRoutes))
	}
	for _, want := range wantM3CRoutes {
		if !registered[want] {
			t.Errorf("missing M3-C route registration: %s", want)
		}
	}
	// M0+M1+M2 (104) + M3-A (10) + M3-B (36) + M3-C (36) = 186 registrations on integrated M3 server.
	if len(registered) != 186 {
		t.Fatalf("expected 186 total chi registrations on integrated M3 server (104 + 10 + 36 + 36), got %d", len(registered))
	}

	_, thisFile, _, _ := runtime.Caller(0)
	caddyPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "deploy", "Caddyfile.m3-full"))
	raw, err := os.ReadFile(caddyPath)
	if err != nil {
		t.Fatalf("read Caddyfile.m3-full: %v", err)
	}
	text := string(raw)

	requiredSnippets := []string{
		"max_size 76MB",
		`path_regexp ^/api/(papers|batches)/[^/]+/events$`,
		"flush_interval -1",
		"read_timeout 0",
		"handle /api/*",
		"{$GO_API_UPSTREAM:hongbi-core:8083}",
		"FALLBACK ROLLBACK TO TS API",
	}
	for _, snip := range requiredSnippets {
		if !strings.Contains(text, snip) {
			t.Errorf("Caddyfile.m3-full missing required snippet %q", snip)
		}
	}

	// Verify active (uncommented) directives do NOT forward live /api/* traffic to legacy api:8082.
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.Contains(trimmed, "api:8082") {
			t.Fatalf("Caddyfile.m3-full contains active legacy TS upstream line: %s", trimmed)
		}
	}

	sseRe := regexp.MustCompile(`^/api/(papers|batches)/[^/]+/events$`)
	for _, hit := range []string{"/api/papers/p-1/events", "/api/batches/b-1/events"} {
		if !sseRe.MatchString(hit) {
			t.Errorf("SSE regex failed to match %s", hit)
		}
	}
	for _, miss := range []string{"/api/papers", "/api/batches/b-1/stats", "/api/student/assignments/a-1"} {
		if sseRe.MatchString(miss) {
			t.Errorf("SSE regex falsely matched %s", miss)
		}
	}
}
