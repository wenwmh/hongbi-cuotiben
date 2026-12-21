package providers_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/testpg"
)

const (
	testOrigin = "https://hongbi.test"
	testEncKey = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
)

func TestMain(m *testing.M) {
	code := m.Run()
	testpg.CleanupTemplate()
	os.Exit(code)
}

type fixture struct {
	t      *testing.T
	pg     *testpg.Harness
	box    *crypto.SecretBox
	store  *storage.LocalFS
	server *httpx.Server
}

func newFixture(t *testing.T, netOpts netguard.Options) *fixture {
	t.Helper()
	pg := testpg.Open(t)
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalFS: %v", err)
	}
	cfg := &config.Config{
		PublicOrigin:      testOrigin,
		CookieSecure:      true,
		Brand:             config.DefaultBrandConfig,
		AllowRegistration: true,
		KeyEncryptionKey:  testEncKey,
	}
	box, err := crypto.NewSecretBox(cfg.KeyEncryptionKey)
	if err != nil {
		t.Fatalf("NewSecretBox: %v", err)
	}
	srv, err := httpx.NewServer(httpx.ServerDeps{
		Config:                 cfg,
		Pool:                   pg.Pool,
		Box:                    box,
		Storage:                store,
		SkipGlobalRouteModules: true,
		RouteModules:           []httpx.RouteRegistrar{httpx.MountM1ARoutesWithNetOpts(netOpts)},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	return &fixture{t: t, pg: pg, box: box, store: store, server: srv}
}

func (f *fixture) seedUser(id, username, role, password string) *http.Cookie {
	f.t.Helper()
	hash, err := crypto.HashPassword(password)
	if err != nil {
		f.t.Fatalf("HashPassword: %v", err)
	}
	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO users (id, username, role, password_hash, auth_version, disabled, prefs, created_at)
		 VALUES ($1, $2, $3, $4, 1, false, '{}'::jsonb, $5)`,
		id, username, role, hash, time.Date(2026, 4, 1, 0, 0, 0, 0, time.UTC),
	)
	if err != nil {
		f.t.Fatalf("seedUser %s: %v", username, err)
	}
	rec := f.doJSON(http.MethodPost, "/auth/login", map[string]string{
		"username": username,
		"password": password,
	}, nil)
	if rec.Code != http.StatusOK {
		f.t.Fatalf("login %s failed: %d %s", username, rec.Code, rec.Body.String())
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == crypto.SessionCookieName {
			return c
		}
	}
	f.t.Fatalf("login %s missing cookie", username)
	return nil
}

func (f *fixture) doJSON(method, path string, payload any, cookie *http.Cookie) *httptest.ResponseRecorder {
	f.t.Helper()
	var rdr io.Reader
	ct := ""
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			f.t.Fatalf("marshal: %v", err)
		}
		rdr = bytes.NewReader(raw)
		ct = "application/json"
	}
	req := httptest.NewRequest(method, "/api"+path, rdr)
	req.RemoteAddr = "198.51.100.30:51234"
	req.Header.Set("Origin", testOrigin)
	if ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	f.server.Handler().ServeHTTP(rec, req)
	return rec
}

func decode[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatalf("decode (status=%d body=%q): %v", rec.Code, rec.Body.String(), err)
	}
	return v
}

func TestProviders_CapabilitiesAndMaxThinkingParity(t *testing.T) {
	f := newFixture(t, netguard.Options{})
	admin := f.seedUser("u-adm", "admin_cap", "admin", "AdminPass_123456!")

	checkCap := func(api, model, baseURL string) providers.CapabilityResult {
		rec := f.doJSON(http.MethodPost, "/providers/capabilities", map[string]string{
			"api":     api,
			"model":   model,
			"baseUrl": baseURL,
		}, admin)
		if rec.Code != http.StatusOK {
			t.Fatalf("capabilities(%s,%s,%s): status=%d body=%s", api, model, baseURL, rec.Code, rec.Body.String())
		}
		return decode[providers.CapabilityResult](t, rec)
	}

	if !checkCap("openai-responses", "gpt-5.6-sol", "http://127.0.0.1").SupportsMax {
		t.Fatal("expected gpt-5.6-sol on openai-responses to support max")
	}
	if !checkCap("anthropic-messages", "claude-opus-4-6", "https://api.anthropic.com").SupportsMax {
		t.Fatal("expected claude-opus-4-6 on api.anthropic.com to support max")
	}
	if !checkCap("anthropic-messages", "claude-opus-4-6", "https://api.anthropic.com./v1").SupportsMax {
		t.Fatal("expected claude-opus-4-6 with trailing dot host to support max")
	}
	if checkCap("openai-responses", "gpt-5.6-sol", "https://api.anthropic.com").SupportsMax {
		t.Fatal("expected gpt-5.6-sol on api.anthropic.com to NOT support max")
	}
	if !checkCap("openai-completions", "kimi-k3", "https://api.moonshot.cn").SupportsMax {
		t.Fatal("expected kimi-k3 on api.moonshot.cn to support max")
	}
	if checkCap("openai-completions", "kimi-k3", "http://127.0.0.1").SupportsMax {
		t.Fatal("expected kimi-k3 on custom host 127.0.0.1 to NOT support max due to conflict")
	}

	opencodeKimi := checkCap("openai-completions", "kimi-k3", "https://opencode.ai/inference/go/openai/v1")
	if !opencodeKimi.SupportsMax || len(opencodeKimi.SupportedLevels) != 1 || opencodeKimi.SupportedLevels[0] != "max" || len(opencodeKimi.RestrictedTasks) != 2 {
		t.Fatalf("unexpected opencode kimi-k3 cap: %+v", opencodeKimi)
	}
	opencodeDS := checkCap("openai-completions", "deepseek-v4-pro", "https://opencode.ai/inference/go/openai/v1")
	if !opencodeDS.SupportsMax || len(opencodeDS.RestrictedTasks) != 0 {
		t.Fatalf("unexpected opencode deepseek-v4-pro cap: %+v", opencodeDS)
	}
	glm5 := checkCap("openai-completions", "glm-5", "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1")
	if !glm5.SupportsMax || len(glm5.RestrictedTasks) != 2 {
		t.Fatalf("unexpected glm-5 cap: %+v", glm5)
	}

	// Create with max thinking valid & invalid, plus partial PATCH validation
	if rec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "bad", "api": "openai-responses", "baseUrl": "http://127.0.0.1",
		"model": "gpt-5.5", "apiKey": "k", "thinking": "max",
	}, admin); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unsupported max thinking, got %d", rec.Code)
	}

	createdRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "max-ok", "api": "openai-responses", "baseUrl": "http://127.0.0.1",
		"model": "gpt-5.6-sol", "apiKey": "k", "thinking": "max",
	}, admin)
	if createdRec.Code != http.StatusCreated {
		t.Fatalf("create max provider failed: %d %s", createdRec.Code, createdRec.Body.String())
	}
	p := decode[providers.ProviderView](t, createdRec)

	// Partial PATCH changing model to non-max while thinking stays max must fail 400
	if rec := f.doJSON(http.MethodPatch, "/providers/"+p.ID, map[string]any{"model": "gpt-5.5"}, admin); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when patching model away from max support, got %d", rec.Code)
	}
	// Changing both model and thinking succeeds
	if rec := f.doJSON(http.MethodPatch, "/providers/"+p.ID, map[string]any{"model": "gpt-5.5", "thinking": "xhigh"}, admin); rec.Code != http.StatusOK {
		t.Fatalf("patch model+thinking failed: %d %s", rec.Code, rec.Body.String())
	}
}

func TestProviders_RBACRedactionAndCascadeDelete(t *testing.T) {
	pubLookup := func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	f := newFixture(t, netguard.Options{LookupIP: pubLookup})

	admin := f.seedUser("u-admin", "adm_rbac", "admin", "AdminPass_123456!")
	teacher1 := f.seedUser("u-t1", "teacher_1", "teacher", "Teacher1Pass_123!")
	teacher2 := f.seedUser("u-t2", "teacher_2", "teacher", "Teacher2Pass_123!")
	student := f.seedUser("u-stu", "student_1", "student", "Student1Pass_123!")

	// Student blocked on all provider & catalog endpoints
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/providers"},
		{http.MethodGet, "/model-catalog"},
		{http.MethodPost, "/providers"},
		{http.MethodPost, "/admin/model-catalog/sync"},
		{http.MethodPost, "/admin/engines/sync-pricing"},
	} {
		var body any
		if tc.method == http.MethodPost {
			body = map[string]any{}
		}
		if rec := f.doJSON(tc.method, tc.path, body, student); rec.Code != http.StatusForbidden {
			t.Fatalf("student %s %s: got %d want 403", tc.method, tc.path, rec.Code)
		}
	}

	// Teacher cannot create shared engine or private/http URL
	if rec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "shared", "baseUrl": "https://api.example.com/v1", "model": "gpt-5", "apiKey": "sk-test-1234", "shared": true,
	}, teacher1); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 teacher shared create, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "local", "baseUrl": "http://127.0.0.1:11434/v1", "model": "llama3", "apiKey": "sk-test-1234",
	}, teacher1); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 teacher localhost URL, got %d", rec.Code)
	}

	// Teacher1 creates private engine
	cRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "教师私有引擎", "baseUrl": "https://api.example.com/v1", "model": "gpt-5",
		"apiKey": "sk-secret-teacher1-key", "embeddingModel": "text-embedding-3-small",
	}, teacher1)
	if cRec.Code != http.StatusCreated {
		t.Fatalf("teacher1 create failed: %d %s", cRec.Code, cRec.Body.String())
	}
	rawStr := cRec.Body.String()
	if strings.Contains(rawStr, "sk-secret") || strings.Contains(rawStr, "encryptedKey") || strings.Contains(rawStr, `"apiKey"`) {
		t.Fatalf("provider response leaked secret fields: %s", rawStr)
	}
	t1Prov := decode[providers.ProviderView](t, cRec)
	if !t1Prov.HasAPIKey || t1Prov.EmbeddingModel == nil || *t1Prov.EmbeddingModel != "text-embedding-3-small" {
		t.Fatalf("unexpected provider view: %+v", t1Prov)
	}

	// Teacher1 cannot toggle shared=true, can clear embeddingModel=null and keep existing encryptedKey
	if rec := f.doJSON(http.MethodPatch, "/providers/"+t1Prov.ID, map[string]any{"shared": true}, teacher1); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 teacher toggle shared, got %d", rec.Code)
	}
	var origCipher string
	if err := f.pg.Pool.QueryRow(context.Background(), `SELECT encrypted_key FROM providers WHERE id = $1`, t1Prov.ID).Scan(&origCipher); err != nil {
		t.Fatalf("read cipher: %v", err)
	}
	pRec := f.doJSON(http.MethodPatch, "/providers/"+t1Prov.ID, map[string]any{
		"name": "教师私有引擎V2", "embeddingModel": nil,
	}, teacher1)
	if pRec.Code != http.StatusOK {
		t.Fatalf("patch failed: %d %s", pRec.Code, pRec.Body.String())
	}
	patched := decode[providers.ProviderView](t, pRec)
	if patched.EmbeddingModel != nil || patched.Name != "教师私有引擎V2" {
		t.Fatalf("unexpected patched view: %+v", patched)
	}
	var afterCipher string
	if err := f.pg.Pool.QueryRow(context.Background(), `SELECT encrypted_key FROM providers WHERE id = $1`, t1Prov.ID).Scan(&afterCipher); err != nil {
		t.Fatalf("read cipher after patch: %v", err)
	}
	if afterCipher != origCipher {
		t.Fatal("expected PATCH without apiKey to preserve original ciphertext")
	}

	// Teacher2 cannot see, get, patch, or delete Teacher1's private engine
	if rec := f.doJSON(http.MethodGet, "/providers/"+t1Prov.ID, nil, teacher2); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 teacher2 get private, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodPatch, "/providers/"+t1Prov.ID, map[string]any{"name": "hijack"}, teacher2); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 teacher2 patch private, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodDelete, "/providers/"+t1Prov.ID, nil, teacher2); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 teacher2 delete private, got %d", rec.Code)
	}

	// Admin creates shared engine -> Teacher2 can read but cannot patch/delete
	admRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "全校共享引擎", "baseUrl": "https://api.example.com/v1", "model": "gpt-5",
		"apiKey": "sk-shared-admin-key", "shared": true,
	}, admin)
	if admRec.Code != http.StatusCreated {
		t.Fatalf("admin create shared failed: %d %s", admRec.Code, admRec.Body.String())
	}
	sharedProv := decode[providers.ProviderView](t, admRec)
	if rec := f.doJSON(http.MethodGet, "/providers/"+sharedProv.ID, nil, teacher2); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 teacher2 get shared, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodDelete, "/providers/"+sharedProv.ID, nil, teacher2); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 teacher2 delete shared, got %d", rec.Code)
	}

	// Bind sharedProv to teacher1 & teacher2 prefs, then delete sharedProv -> all pref keys cleared atomically!
	if rec := f.doJSON(http.MethodPatch, "/me/prefs", map[string]any{
		"providerId":          sharedProv.ID,
		"paperProviderId":     sharedProv.ID,
		"embeddingProviderId": sharedProv.ID,
	}, teacher1); rec.Code != http.StatusOK {
		t.Fatalf("patch teacher1 prefs failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec := f.doJSON(http.MethodPatch, "/me/prefs", map[string]any{
		"helperProviderId":  sharedProv.ID,
		"recheckProviderId": sharedProv.ID,
	}, teacher2); rec.Code != http.StatusOK {
		t.Fatalf("patch teacher2 prefs failed: %d %s", rec.Code, rec.Body.String())
	}

	if rec := f.doJSON(http.MethodDelete, "/providers/"+sharedProv.ID, nil, admin); rec.Code != http.StatusNoContent {
		t.Fatalf("admin delete shared failed: %d %s", rec.Code, rec.Body.String())
	}

	me1 := decode[httpx.UserView](t, f.doJSON(http.MethodGet, "/me", nil, teacher1))
	me2 := decode[httpx.UserView](t, f.doJSON(http.MethodGet, "/me", nil, teacher2))
	if me1.Prefs.ProviderID != "" || me1.Prefs.PaperProviderID != "" || me1.Prefs.EmbeddingProviderID != "" {
		t.Fatalf("expected teacher1 provider prefs cleared, got %+v", me1.Prefs)
	}
	if me2.Prefs.HelperProviderID != "" || me2.Prefs.RecheckProviderID != "" {
		t.Fatalf("expected teacher2 provider prefs cleared, got %+v", me2.Prefs)
	}
}

func TestProviders_SecretBoxNodeGoBidirectionalInterop(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not available in PATH")
	}

	// Mock upstream that echoes back verified Authorization header
	var receivedAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{\"ok\":true}"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
	}))
	defer upstream.Close()

	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true})
	admin := f.seedUser("u-adm-interop", "admin_interop", "admin", "AdminInterop_123!")

	// Direction 1: Node seals a provider key using exact packages/grading-core/src/security.ts AES-256-GCM wire format
	// -> Insert directly into PG providers -> Go reads, decrypts, and probes upstream with exact plaintext key!
	nodePlain := "sk-node-sealed-secret-key-987654"
	nodeProvID := "prov-from-node-interop"
	sealScript := `
const { createCipheriv, randomBytes } = require('node:crypto');
const key = Buffer.from(process.argv[1], 'hex');
const iv = randomBytes(12);
const c = createCipheriv('aes-256-gcm', key, iv);
c.setAAD(Buffer.from(process.argv[3]));
const out = Buffer.concat([c.update(process.argv[2], 'utf8'), c.final()]);
process.stdout.write(Buffer.concat([iv, c.getAuthTag(), out]).toString('base64url'));
`
	nodeSealedBytes, err := exec.Command("node", "-e", sealScript, testEncKey, nodePlain, nodeProvID).CombinedOutput()
	if err != nil {
		t.Fatalf("node seal failed: %v (%s)", err, string(nodeSealedBytes))
	}
	nodeSealed := strings.TrimSpace(string(nodeSealedBytes))

	_, err = f.pg.Pool.Exec(context.Background(),
		`INSERT INTO providers (id, owner_id, name, api, base_url, model, thinking, encrypted_key, shared, input_cost, output_cost, created_at)
		 VALUES ($1, 'u-adm-interop', 'Node Sealed', 'openai-completions', $2, 'gpt-5', 'off', $3, false, 1.0, 2.0, $4)`,
		nodeProvID, upstream.URL+"/v1", nodeSealed, time.Now().UTC(),
	)
	if err != nil {
		t.Fatalf("insert node-sealed provider: %v", err)
	}

	probeRec := f.doJSON(http.MethodPost, "/providers/"+nodeProvID+"/test", nil, admin)
	if probeRec.Code != http.StatusOK {
		t.Fatalf("Go probe of Node-sealed provider failed: %d %s", probeRec.Code, probeRec.Body.String())
	}
	if receivedAuth != "Bearer "+nodePlain {
		t.Fatalf("Go decrypted wrong key: got %q, want %q", receivedAuth, "Bearer "+nodePlain)
	}

	// Direction 2: Go creates a provider via POST /api/providers -> read encrypted_key from PG
	// -> Node decrypts with exact security.ts SecretBox.open() wire format and verifies match!
	goPlain := "sk-go-sealed-secret-key-abcdef123456"
	goCreateRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name":    "Go Sealed",
		"api":     "openai-completions",
		"baseUrl": upstream.URL + "/v1",
		"model":   "gpt-5",
		"apiKey":  goPlain,
	}, admin)
	if goCreateRec.Code != http.StatusCreated {
		t.Fatalf("Go create provider failed: %d %s", goCreateRec.Code, goCreateRec.Body.String())
	}
	goProv := decode[providers.ProviderView](t, goCreateRec)

	var goSealed string
	if err := f.pg.Pool.QueryRow(context.Background(), `SELECT encrypted_key FROM providers WHERE id = $1`, goProv.ID).Scan(&goSealed); err != nil {
		t.Fatalf("query go-sealed cipher: %v", err)
	}

	openScript := `
const { createDecipheriv } = require('node:crypto');
const key = Buffer.from(process.argv[1], 'hex');
const b = Buffer.from(process.argv[2], 'base64url');
const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
d.setAAD(Buffer.from(process.argv[3]));
d.setAuthTag(b.subarray(12, 28));
process.stdout.write(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
`
	nodeOpenedBytes, err := exec.Command("node", "-e", openScript, testEncKey, goSealed, goProv.ID).CombinedOutput()
	if err != nil {
		t.Fatalf("node open failed: %v (%s)", err, string(nodeOpenedBytes))
	}
	if string(nodeOpenedBytes) != goPlain {
		t.Fatalf("Node decrypted wrong key: got %q, want %q", string(nodeOpenedBytes), goPlain)
	}
}
