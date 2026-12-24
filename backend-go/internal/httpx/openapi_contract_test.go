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
	"gopkg.in/yaml.v3"
)

type openAPIDoc struct {
	OpenAPI    string                          `yaml:"openapi"`
	Info       map[string]any                  `yaml:"info"`
	Paths      map[string]map[string]yaml.Node `yaml:"paths"`
	Components map[string]any                  `yaml:"components"`
}

type openAPIOp struct {
	Summary     string         `yaml:"summary"`
	Tags        []string       `yaml:"tags"`
	OperationID string         `yaml:"operationId"`
	Responses   map[string]any `yaml:"responses"`
}

var validOpenAPIMethods = map[string]bool{
	"get": true, "post": true, "put": true, "patch": true,
	"delete": true, "head": true, "options": true, "trace": true,
}

func normalizeChiPathForOpenAPI(route string) string {
	if route == "/api/assets/*" {
		return "/api/assets/{key}"
	}
	return route
}

func TestOpenAPI31ContractBidirectionalParity(t *testing.T) {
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

	mounted := make(map[string]bool)
	if err := chi.Walk(srv.Router(), func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		key := strings.ToUpper(method) + " " + normalizeChiPathForOpenAPI(route)
		if mounted[key] {
			t.Fatalf("duplicate chi route: %s", key)
		}
		mounted[key] = true
		return nil
	}); err != nil {
		t.Fatalf("chi.Walk: %v", err)
	}

	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	specPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "api", "openapi.yaml"))
	raw, err := os.ReadFile(specPath)
	if err != nil {
		var sorted []string
		for k := range mounted {
			sorted = append(sorted, k)
		}
		sort.Strings(sorted)
		t.Fatalf("read %s: %v\nmounted routes (%d):\n%s", specPath, err, len(sorted), strings.Join(sorted, "\n"))
	}

	var doc openAPIDoc
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse openapi.yaml: %v", err)
	}
	if doc.OpenAPI != "3.1.0" {
		t.Fatalf("expected openapi version 3.1.0, got %q", doc.OpenAPI)
	}
	if len(doc.Paths) == 0 {
		t.Fatal("openapi.yaml has empty paths")
	}

	rePathParam := regexp.MustCompile(`\{[^/}]+\}`)
	documented := make(map[string]bool)
	for path, methods := range doc.Paths {
		if !strings.HasPrefix(path, "/api/") {
			t.Errorf("openapi path %q must start with /api/", path)
		}
		if strings.Contains(path, "*") {
			t.Errorf("openapi path %q must use OpenAPI template param instead of wildcard *", path)
		}
		for meth, node := range methods {
			lower := strings.ToLower(meth)
			if lower == "parameters" || lower == "summary" || lower == "description" || lower == "servers" {
				continue
			}
			if !validOpenAPIMethods[lower] {
				t.Errorf("openapi path %q has invalid HTTP method key %q", path, meth)
				continue
			}
			var op openAPIOp
			if err := node.Decode(&op); err != nil {
				t.Errorf("decode openapi operation %s %s: %v", strings.ToUpper(lower), path, err)
				continue
			}
			key := strings.ToUpper(lower) + " " + path
			if documented[key] {
				t.Errorf("duplicate openapi operation: %s", key)
			}
			documented[key] = true
			if strings.TrimSpace(op.Summary) == "" {
				t.Errorf("openapi operation %s missing summary", key)
			}
			if len(op.Tags) == 0 {
				t.Errorf("openapi operation %s missing tags", key)
			}
			if len(op.Responses) == 0 {
				t.Errorf("openapi operation %s missing responses", key)
			}
			_ = rePathParam
		}
	}

	var undocumented []string
	for k := range mounted {
		if !documented[k] {
			undocumented = append(undocumented, k)
		}
	}
	sort.Strings(undocumented)

	var phantom []string
	for k := range documented {
		if !mounted[k] {
			phantom = append(phantom, k)
		}
	}
	sort.Strings(phantom)

	if len(undocumented) > 0 || len(phantom) > 0 {
		t.Fatalf("OpenAPI 3.1 contract drift detected!\nundocumented routes (%d):\n%s\nphantom routes (%d):\n%s",
			len(undocumented), strings.Join(undocumented, "\n"),
			len(phantom), strings.Join(phantom, "\n"))
	}
	if len(mounted) != 186 || len(documented) != 186 {
		t.Fatalf("expected 186 mounted & documented routes, got mounted=%d documented=%d", len(mounted), len(documented))
	}
}
