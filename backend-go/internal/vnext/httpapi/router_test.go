package httpapi_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/httpapi"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/vnext/service"
)

// Pin the standalone surface independently of the production OpenAPI router.
func TestIsolatedContract(t *testing.T) {
	actor := service.Actor{}
	router := httpapi.New(&service.Service{}, func(*http.Request) (service.Actor, bool) { return actor, actor.User != "" })
	check := func(method, path, body string, status int) {
		t.Helper()
		request := httptest.NewRequest(method, path, strings.NewReader(body))
		request.Header.Set("X-User-ID", "owner")
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, request)
		if recorder.Code != status || recorder.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("%s %s: got %d, want %d", method, path, recorder.Code, status)
		}
	}
	for _, root := range []string{"taxonomy", "questions", "papers", "assessments"} {
		check("POST", "/api/vnext/"+root, "", 401)
	}
	const base = "/api/vnext/assessments/test/"
	for _, cmd := range []string{"participants", "submissions", "collection", "claim", "grades", "proposals", "undo",
		"decisions", "report", "return", "withdraw", "visibility", "drills"} {
		check("POST", base+cmd, "", 401)
	}
	for _, view := range []string{"workspace", "report", "assignment", "feedback", "pages/id"} {
		check("GET", base+view, "", 401)
		check("HEAD", base+view, "", 401)
	}
	check("POST", "/api/assessments", "", 404)
	check("POST", base+"worker", "", 404)
	check("GET", base+"decisions", "", 405)
	actor = service.Actor{Tenant: "t", User: "owner"}
	for _, invalid := range []string{`{"run_id":"fake"}`, `{"patch":{}}`, `{"asset_key":"x"}`, `{"expected_version":"1"}`, `{}{}`, `null`} {
		check("POST", base+"decisions", invalid, 400)
	}
}
