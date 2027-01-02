package grading_test

import (
	"net/http"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestM3BAll34RoutesRegisteredAndAuthEnforced(t *testing.T) {
	env := newTestEnv(t)

	registered := make(map[string]bool)
	err := chi.Walk(env.srv.Router(), func(method string, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		registered[method+" "+route] = true
		return nil
	})
	if err != nil {
		t.Fatalf("walk router: %v", err)
	}

	expected := []string{
		// Batches (18)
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
		"POST /api/batches/{id}/confirm-draft-standard",
		"DELETE /api/batches/{id}/draft-standard",
		"POST /api/batches/{id}/calibrate-question",
		"POST /api/batches/{id}/resolve-consensus-group",
		"POST /api/batches/{id}/auto-claim-students",
		"POST /api/batches/{id}/promote-paper",
		"GET /api/batches/{id}/export/{format}",
		// Submissions (6 + HEAD)
		"GET /api/submissions/{id}",
		"PATCH /api/submissions/{id}",
		"POST /api/submissions/{id}/run",
		"DELETE /api/submissions/{id}",
		"GET /api/submissions/{id}/pages/{page}",
		"HEAD /api/submissions/{id}/pages/{page}",
		"GET /api/submissions/{id}/export.pdf",
		// Question Results (11 + HEAD)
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
	}

	for _, key := range expected {
		if !registered[key] {
			t.Errorf("missing expected M3-B route: %s", key)
		}
	}

	// Verify unauthenticated -> 401 and student -> 403 on teacher routes
	_, stuCookie := env.createUserSession("stu_inv", "student")
	if rr := env.doJSON(http.MethodGet, "/api/batches", nil, nil); rr.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauth GET /api/batches, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodGet, "/api/batches", stuCookie, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("expected 403 student GET /api/batches, got %d", rr.Code)
	}
	if rr := env.doJSON(http.MethodGet, "/api/batches/summary", stuCookie, nil); rr.Code != http.StatusForbidden {
		t.Fatalf("expected 403 student GET /api/batches/summary, got %d", rr.Code)
	}
}
