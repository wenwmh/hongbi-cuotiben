package httpx_test

import (
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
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

func TestM2RouteInventoryAndCaddyParity(t *testing.T) {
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
	// 56 (M0+M1) + 5 (M2-A) + 13 (M2-B) + 30 (M2-C) = 104 method+path registrations.
	if len(routes) != 104 {
		t.Fatalf("expected 104 total Go route registrations across M0+M1+M2, got %d: %+v", len(routes), routes)
	}

	_, thisFile, _, _ := runtime.Caller(0)
	caddyPath := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "deploy", "Caddyfile.m2-canary"))
	caddyRaw, err := os.ReadFile(caddyPath)
	if err != nil {
		t.Fatalf("read Caddyfile.m2-canary: %v", err)
	}
	caddyText := string(caddyRaw)
	reBlock := regexp.MustCompile(`(?m)^\s*(@[a-z0-9_]+)\s*\{\n((?:.|\n)*?)^\s*\}`)
	reHandle := regexp.MustCompile(`(?m)^\s*handle\s+(@[a-z0-9_]+)\s*\{\n\s*import\s+([a-z0-9_]+)\n\s*\}`)
	handled := make(map[string]bool)
	for _, m := range reHandle.FindAllStringSubmatch(caddyText, -1) {
		handled[m[1]] = true
	}
	type matcher struct {
		methods map[string]bool
		paths   []string
		re      *regexp.Regexp
	}
	var matchers []matcher
	for _, m := range reBlock.FindAllStringSubmatch(caddyText, -1) {
		if !handled[m[1]] {
			continue
		}
		cm := matcher{methods: make(map[string]bool)}
		for _, line := range strings.Split(m[2], "\n") {
			f := strings.Fields(strings.TrimSpace(line))
			if len(f) < 2 {
				continue
			}
			switch f[0] {
			case "method":
				for _, meth := range f[1:] {
					cm.methods[meth] = true
				}
			case "path":
				cm.paths = append(cm.paths, f[1:]...)
			case "path_regexp":
				cm.re = regexp.MustCompile(f[1])
			}
		}
		matchers = append(matchers, cm)
	}
	reParam := regexp.MustCompile(`\{[^/}]+\}`)
	for _, rt := range routes {
		sample := strings.ReplaceAll(rt.route, "{index}", "0")
		sample = reParam.ReplaceAllString(sample, "id123")
		sample = strings.ReplaceAll(sample, "/*", "/sub/asset.png")
		matched := false
		for _, m := range matchers {
			if len(m.methods) > 0 && !m.methods[rt.method] {
				continue
			}
			for _, p := range m.paths {
				if p == sample {
					matched = true
					break
				}
			}
			if !matched && m.re != nil && m.re.MatchString(sample) {
				matched = true
			}
			if matched {
				break
			}
		}
		if !matched {
			t.Errorf("registered Go route %s %s (sample %s) is NOT routed to Go in Caddyfile.m2-canary", rt.method, rt.route, sample)
		}
	}
}
