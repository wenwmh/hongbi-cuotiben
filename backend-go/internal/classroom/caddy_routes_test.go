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

	// Exact 37 M3-C logical routes + 9 HEAD media routes = 46 chi registrations.
	wantM3CRoutes := []string{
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
		"GET /api/student/classes/{id}/feedback-archive.zip",
		"GET /api/student/assignments/{id}/snapshot-figures/{index}",
		"HEAD /api/student/assignments/{id}/snapshot-figures/{index}",
		"GET /api/student/assignments/{id}/export.pdf",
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
	if len(wantM3CRoutes) != 46 {
		t.Fatalf("expected 46 M3-C method+path expectations, got %d", len(wantM3CRoutes))
	}
	for _, want := range wantM3CRoutes {
		if !registered[want] {
			t.Errorf("missing M3-C route registration: %s", want)
		}
	}
	// M0+M1+M2 (111) + M3-A (10) + M3-B (36) + M3-C (46) + 2 (report, similar) + 3 (P1) = 208 registrations on integrated M3 server.
	if len(registered) != 208 {
		t.Fatalf("expected 208 total chi registrations on integrated M3 server (111 + 10 + 36 + 46 + 2 + 3), got %d", len(registered))
	}

	_, thisFile, _, _ := runtime.Caller(0)
	caddyPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "deploy", "Caddyfile.prod"))
	raw, err := os.ReadFile(caddyPath)
	if err != nil {
		t.Fatalf("read Caddyfile.prod: %v", err)
	}
	text := string(raw)

	requiredSnippets := []string{
		"max_size 76MB",
		`path_regexp ^/api/(papers|batches)/[^/]+/events$`,
		"flush_interval -1",
		"read_timeout 0",
		"handle /api/*",
		"{$GO_API_UPSTREAM:hongbi-core:8083}",
	}
	for _, snip := range requiredSnippets {
		if !strings.Contains(text, snip) {
			t.Errorf("Caddyfile.prod missing required snippet %q", snip)
		}
	}

	// Verify Caddyfile.prod contains NO legacy TS upstream api:8082 reference.
	if strings.Contains(text, "api:8082") {
		t.Fatalf("Caddyfile.prod must not contain legacy TS upstream api:8082")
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
