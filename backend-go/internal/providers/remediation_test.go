package providers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/config"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/httpx"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func TestRemediation_ProbeSharedEngineNeverEchoes4xxBodyAndExtracts200ErrorCode(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Header.Get("Authorization") {
		case "Bearer sk-raw-400":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"INTERNAL_ORG_SECRET_999 balance=$9876 custom error"}}`))
		case "Bearer sk-200-429":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"error":{"code":429,"message":"upstream wrapped rate limit"}}`))
		case "Bearer sk-200-401":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"error":{"code":"401","message":"upstream wrapped invalid key"}}`))
		case "Bearer sk-ok":
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{\"ok\":true}"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true})
	admin := f.seedUser("u-adm-p02", "admin_p02", "admin", "AdminP02_123456!")
	teacher := f.seedUser("u-tch-p02", "teacher_p02", "teacher", "TeacherP02_1234!")

	createShared := func(name, key string) string {
		rec := f.doJSON(http.MethodPost, "/providers", map[string]any{
			"name": name, "api": "openai-completions", "baseUrl": upstream.URL,
			"model": "gpt-4o", "apiKey": key, "shared": true,
		}, admin)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create %s: %d %s", name, rec.Code, rec.Body.String())
		}
		return decode[providers.ProviderView](t, rec).ID
	}

	p400 := createShared("shared-400", "sk-raw-400")
	rec400 := f.doJSON(http.MethodPost, "/providers/"+p400+"/test", nil, teacher)
	if rec400.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 on upstream 400, got %d %s", rec400.Code, rec400.Body.String())
	}
	if strings.Contains(rec400.Body.String(), "INTERNAL_ORG_SECRET_999") || strings.Contains(rec400.Body.String(), "$9876") {
		t.Fatalf("shared engine 400 echoed raw upstream body to teacher: %s", rec400.Body.String())
	}

	p200429 := createShared("shared-200-429", "sk-200-429")
	if rec := f.doJSON(http.MethodPost, "/providers/"+p200429+"/test", nil, teacher); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on HTTP 200 wrapped 429 error, got %d %s", rec.Code, rec.Body.String())
	}

	p200401 := createShared("shared-200-401", "sk-200-401")
	rec401 := f.doJSON(http.MethodPost, "/providers/"+p200401+"/test", nil, teacher)
	if rec401.Code != http.StatusBadGateway || !strings.Contains(rec401.Body.String(), "鉴权失败") {
		t.Fatalf("expected 502 auth summary on HTTP 200 wrapped 401, got %d %s", rec401.Code, rec401.Body.String())
	}
}

func TestRemediation_TestConnectionRestrictedMaxAndRateLimitAfterLocalChecks(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{\"ok\":true}"}}],"usage":{"prompt_tokens":5,"completion_tokens":5}}`))
	}))
	defer upstream.Close()

	pubLookup := func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true, LookupIP: pubLookup})
	admin := f.seedUser("u-adm-rl", "admin_rl", "admin", "AdminRL_123456!")
	teacher := f.seedUser("u-tch-rl", "teacher_rl", "teacher", "TeacherRL_1234!")

	// 1. Provider with thinking=max whose restrictedTasks includes "low" (opencode kimi-k3)
	recMax := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "Restricted Max", "api": "openai-completions",
		"baseUrl": "https://opencode.ai/inference/go/openai/v1",
		"model":   "kimi-k3", "thinking": "max", "apiKey": "sk-kimi", "shared": true,
	}, admin)
	if recMax.Code != http.StatusCreated {
		t.Fatalf("create restricted max provider: %d %s", recMax.Code, recMax.Body.String())
	}
	maxProv := decode[providers.ProviderView](t, recMax)

	// Calling test 15 times on restricted max or 404 MUST return 400/404 and NOT exhaust 12/min AI limit
	for i := 0; i < 15; i++ {
		if r := f.doJSON(http.MethodPost, "/providers/"+maxProv.ID+"/test", nil, teacher); r.Code != http.StatusBadRequest {
			t.Fatalf("iter %d: expected 400 for restricted max thinking, got %d %s", i, r.Code, r.Body.String())
		}
		if r := f.doJSON(http.MethodPost, "/providers/nonexistent-id/test", nil, teacher); r.Code != http.StatusNotFound {
			t.Fatalf("iter %d: expected 404 for missing provider, got %d %s", i, r.Code, r.Body.String())
		}
	}

	// Valid shared provider test by the same teacher MUST still succeed!
	okProv := decode[providers.ProviderView](t, f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "OK Shared", "api": "openai-completions", "baseUrl": upstream.URL,
		"model": "gpt-4o", "apiKey": "sk-ok", "shared": true,
	}, admin))
	if r := f.doJSON(http.MethodPost, "/providers/"+okProv.ID+"/test", nil, teacher); r.Code != http.StatusOK {
		t.Fatalf("expected valid test after 400/404 calls to still pass 200, got %d %s", r.Code, r.Body.String())
	}
	if upstreamHits.Load() != 2 {
		t.Fatalf("expected 2 upstream hits (text + 16x16 PNG vision probe for gpt-4o), got %d", upstreamHits.Load())
	}
}

func TestRemediation_DiscoverKeyReusePathPrefixDisabledOwnerAndRateLimitBeforeDNS(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasPrefix(r.URL.Path, "/v1/prod-tenant/openai") && r.Header.Get("Authorization") == "Bearer sk-tenant-prod" {
			_, _ = w.Write([]byte(`{"data":[{"id":"gpt-5"}]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer upstream.Close()

	var dnsCalls atomic.Int32
	f := newFixture(t, netguard.Options{
		AllowLoopbackForTest: true,
		LookupIP: func(_ context.Context, _ string) ([]netip.Addr, error) {
			dnsCalls.Add(1)
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		},
	})
	admin := f.seedUser("u-adm-disc", "admin_disc", "admin", "AdminDisc_123456!")
	teacher := f.seedUser("u-tch-disc", "teacher_disc", "teacher", "TeacherDisc_1234!")

	pTenant := decode[providers.ProviderView](t, f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "Tenant Prod", "api": "openai-completions",
		"baseUrl": upstream.URL + "/v1/prod-tenant/openai",
		"model":   "gpt-5", "apiKey": "sk-tenant-prod",
	}, teacher))

	// Exact base path & sub-path reuse allowed
	if r := f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": upstream.URL + "/v1/prod-tenant/openai", "providerId": pTenant.ID,
	}, teacher); r.Code != http.StatusOK {
		t.Fatalf("expected 200 same base path reuse, got %d %s", r.Code, r.Body.String())
	}
	if r := f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": upstream.URL + "/v1/prod-tenant/openai/sub", "providerId": pTenant.ID,
	}, teacher); r.Code != http.StatusOK {
		t.Fatalf("expected 200 subpath reuse, got %d %s", r.Code, r.Body.String())
	}

	// Sibling path & dotdot traversal MUST be rejected 400
	for _, badPath := range []string{"/v1/attacker-tenant/openai", "/v1/prod-tenant/openai2", "/v1/prod-tenant/openai/../attacker"} {
		if r := f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
			"api": "openai-completions", "baseUrl": upstream.URL + badPath, "providerId": pTenant.ID,
		}, teacher); r.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for path %s reuse, got %d %s", badPath, r.Code, r.Body.String())
		}
	}

	// Exhaust teacher's remaining AI quota (used 5 so far -> 7 more = 12 total), then verify 13th does NOT invoke DNS
	for i := 0; i < 7; i++ {
		_ = f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
			"api": "openai-completions", "baseUrl": upstream.URL + "/v1/prod-tenant/openai", "providerId": pTenant.ID,
		}, teacher)
	}
	beforeDNS := dnsCalls.Load()
	rLimited := f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": "https://dns-amp-test.example.com/v1", "apiKey": "sk-x",
	}, teacher)
	if rLimited.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 once AI limit exhausted, got %d %s", rLimited.Code, rLimited.Body.String())
	}
	if dnsCalls.Load() != beforeDNS {
		t.Fatalf("expected 0 DNS lookups after rate limit, got %d", dnsCalls.Load()-beforeDNS)
	}

	// Disabled owner's saved key MUST NOT be reusable even by admin
	if _, err := f.pg.Pool.Exec(context.Background(), `UPDATE users SET disabled = true WHERE id = 'u-tch-disc'`); err != nil {
		t.Fatalf("disable teacher: %v", err)
	}
	if r := f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": upstream.URL + "/v1/prod-tenant/openai", "providerId": pTenant.ID,
	}, admin); r.Code != http.StatusConflict {
		t.Fatalf("expected 409 reusing disabled owner providerId, got %d %s", r.Code, r.Body.String())
	}
}

func TestRemediation_ServerGuardsInfraPortsValidationAndSyncRateLimit(t *testing.T) {
	if _, err := httpx.NewServer(httpx.ServerDeps{Config: nil}); err == nil {
		t.Fatal("expected NewServer(Config: nil) to return error")
	}
	if _, err := httpx.NewServer(httpx.ServerDeps{
		Config:  &config.Config{StorageDriver: "s3"},
		Storage: nil,
	}); err == nil {
		t.Fatal("expected NewServer(StorageDriver: s3, Storage: nil) to return error")
	}

	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true})
	admin := f.seedUser("u-adm-guard", "admin_guard", "admin", "AdminGuard_12345!")

	// Blocked infra ports (5432, 6379, 8010, 8082, 8083) and PyToolsURL origin rejected even for admin
	for _, u := range []string{
		"http://127.0.0.1:5432/v1",
		"http://127.0.0.1:6379/v1",
		"http://127.0.0.1:8010/v1",
		"http://127.0.0.1:8082/v1",
		"http://127.0.0.1:8083/v1",
		"http://127.0.0.1:18010/math/script",
	} {
		if r := f.doJSON(http.MethodPost, "/providers", map[string]any{
			"name": "infra", "baseUrl": u, "model": "m", "apiKey": "sk-1",
		}, admin); r.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for blocked infra url %s, got %d", u, r.Code)
		}
	}

	// Malformed URLs & control-char/whitespace API keys rejected 400
	for _, body := range []map[string]any{
		{"name": "badkey1", "baseUrl": "http://127.0.0.1:11434/v1", "model": "m", "apiKey": "   "},
		{"name": "badkey2", "baseUrl": "http://127.0.0.1:11434/v1", "model": "m", "apiKey": "sk-1\r\nX: 1"},
		{"name": "badurl1", "baseUrl": "https://api.openai.com:99999/v1", "model": "m", "apiKey": "sk-1"},
		{"name": "badurl2", "baseUrl": "https://evil.com[2606:4700:4700::1111]/v1", "model": "m", "apiKey": "sk-1"},
	} {
		if r := f.doJSON(http.MethodPost, "/providers", body, admin); r.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid input %+v, got %d %s", body, r.Code, r.Body.String())
		}
	}

	// Duplicate model-catalog query params return 400
	if r := f.doJSON(http.MethodGet, "/model-catalog?q=gpt&q=claude", nil, admin); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for duplicate q, got %d", r.Code)
	}
	if r := f.doJSON(http.MethodGet, "/model-catalog?provider=openai&provider=google", nil, admin); r.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for duplicate provider, got %d", r.Code)
	}

	// Sync endpoints enforce AI rate limit (12/min -> 13th returns 429)
	for i := 0; i < 12; i++ {
		if r := f.doJSON(http.MethodPost, "/admin/engines/sync-pricing", map[string]any{"onlyZeroCost": true}, admin); r.Code != http.StatusOK {
			t.Fatalf("sync-pricing %d: got %d %s", i, r.Code, r.Body.String())
		}
	}
	if r := f.doJSON(http.MethodPost, "/admin/model-catalog/sync", map[string]any{"source": "models_dev"}, admin); r.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on 13th admin sync call, got %d %s", r.Code, r.Body.String())
	}
}

func TestRemediation_DeleteProviderBatchesLockOrderNoDeadlock(t *testing.T) {
	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true})
	admin := f.seedUser("u-adm-dl", "admin_dl", "admin", "AdminDL_123456!")
	now := time.Now().UTC()

	// Run 10 rounds of concurrent DELETE /providers/:id vs DELETE /prompt-templates/:id
	// sharing the same batches (mixed-case/dash IDs) and user.prefs to prove zero PG 40P01 deadlocks.
	for round := 0; round < 10; round++ {
		pRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
			"name": "DL Prov", "baseUrl": "http://127.0.0.1:11434/v1", "model": "m", "apiKey": "sk-dl",
		}, admin)
		if pRec.Code != http.StatusCreated {
			t.Fatalf("create provider round %d: %d", round, pRec.Code)
		}
		provID := decode[providers.ProviderView](t, pRec).ID

		tRec := f.doJSON(http.MethodPost, "/prompt-templates", map[string]any{
			"scope": "grade", "name": "DL Tpl", "body": "body",
		}, admin)
		if tRec.Code != http.StatusCreated {
			t.Fatalf("create tpl round %d: %d", round, tRec.Code)
		}
		tplID := decode[struct {
			ID string `json:"id"`
		}](t, tRec).ID

		if r := f.doJSON(http.MethodPatch, "/me/prefs", map[string]any{
			"providerId": provID, "defaultGradePromptId": tplID,
		}, admin); r.Code != http.StatusOK {
			t.Fatalf("patch prefs round %d: %d %s", round, r.Code, r.Body.String())
		}

		for _, suffix := range []string{"bA", "ba", "b-1"} {
			bid := provID[:8] + "-" + suffix
			if _, err := f.pg.Pool.Exec(context.Background(),
				`INSERT INTO batches (id, owner_id, title, provider_id, prompt_template_id, created_at)
				 VALUES ($1, 'u-adm-dl', 'Batch', $2, $3, $4)`,
				bid, provID, tplID, now,
			); err != nil {
				t.Fatalf("insert batch: %v", err)
			}
		}

		var wg sync.WaitGroup
		var code1, code2 int
		wg.Add(2)
		go func() {
			defer wg.Done()
			code1 = f.doJSON(http.MethodDelete, "/providers/"+provID, nil, admin).Code
		}()
		go func() {
			defer wg.Done()
			code2 = f.doJSON(http.MethodDelete, "/prompt-templates/"+tplID, nil, admin).Code
		}()
		wg.Wait()

		if code1 != http.StatusNoContent || code2 != http.StatusNoContent {
			t.Fatalf("round %d concurrent deletes failed (possible deadlock): prov=%d tpl=%d", round, code1, code2)
		}
	}

	var leftover int
	if err := f.pg.Pool.QueryRow(context.Background(),
		`SELECT COUNT(*) FROM batches WHERE owner_id = 'u-adm-dl' AND (provider_id IS NOT NULL OR prompt_template_id IS NOT NULL)`,
	).Scan(&leftover); err != nil {
		t.Fatalf("count leftover: %v", err)
	}
	if leftover != 0 {
		t.Fatalf("expected all batches provider_id & prompt_template_id cleared, got %d", leftover)
	}
}
