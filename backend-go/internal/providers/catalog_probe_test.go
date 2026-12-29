package providers_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

// @regression HB-REG-REAL-E2E-20261229
func TestProviders_ProbeAllFourProtocolsAndAuxUsage(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/v1/chat/completions":
			if r.Header.Get("Authorization") == "Bearer sk-rate-limit" {
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":{"message":"rate limit sk-rate-limit"}}`))
				return
			}
			if r.Header.Get("Authorization") != "Bearer sk-openai-ok" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"message":"bad key sk-secret-leak"}}`))
				return
			}
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{\"ok\":true}"}}],"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":12},"completion_tokens":20}}`))
		case r.URL.Path == "/v1/responses":
			if r.Header.Get("Authorization") != "Bearer sk-resp-ok" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"id":"resp_1","output":[{"type":"message"}],"usage":{"input_tokens":50,"input_tokens_details":{"cached_tokens":12},"output_tokens":10}}`))
		case r.URL.Path == "/v1/messages":
			if r.Header.Get("x-api-key") != "sk-ant-ok" || r.Header.Get("anthropic-version") != "2023-06-01" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"{\"ok\":true}"}],"usage":{"input_tokens":65,"cache_read_input_tokens":12,"cache_creation_input_tokens":3,"output_tokens":15}}`))
		case r.URL.Path == "/v1beta/models/gemini-2.5-flash:generateContent":
			if r.Header.Get("x-goog-api-key") != "AIzaSyTestGoogleKey" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"candidates":[{"content":{"parts":[{"text":"{\"ok\":true}"}]}}],"usageMetadata":{"promptTokenCount":60,"cachedContentTokenCount":12,"candidatesTokenCount":12}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true})
	admin := f.seedUser("u-adm-probe", "admin_probe", "admin", "AdminProbe_12345!")

	cases := []struct {
		name, api, baseURL, model, apiKey string
		inCost, outCost                   float64
	}{
		{"openai-completions", "openai-completions", upstream.URL, "gpt-4o", "sk-openai-ok", 2.5, 10},
		{"openai-responses", "openai-responses", upstream.URL, "gpt-5", "sk-resp-ok", 1.25, 10},
		{"anthropic-messages", "anthropic-messages", upstream.URL + "/v1", "claude-sonnet-4-6", "sk-ant-ok", 3, 15},
		{"google-genai", "google-generative-ai", upstream.URL, "gemini-2.5-flash", "AIzaSyTestGoogleKey", 0.3, 2.5},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := f.doJSON(http.MethodPost, "/providers", map[string]any{
				"name": tc.name, "api": tc.api, "baseUrl": tc.baseURL, "model": tc.model,
				"apiKey": tc.apiKey, "inputCost": tc.inCost, "outputCost": tc.outCost,
			}, admin)
			if rec.Code != http.StatusCreated {
				t.Fatalf("create %s: %d %s", tc.name, rec.Code, rec.Body.String())
			}
			p := decode[providers.ProviderView](t, rec)
			testRec := f.doJSON(http.MethodPost, "/providers/"+p.ID+"/test", nil, admin)
			if testRec.Code != http.StatusOK {
				t.Fatalf("probe %s failed: %d %s", tc.name, testRec.Code, testRec.Body.String())
			}
			var calls int
			err := f.pg.Pool.QueryRow(t.Context(), `SELECT count(*) FROM ai_usage_events
				WHERE owner_id='u-adm-probe' AND stage='probe' AND model=$1 AND cached_input_tokens=12`, tc.model).Scan(&calls)
			if err != nil || calls != 2 {
				t.Fatalf("text and vision probe ledger: calls=%d err=%v", calls, err)
			}
		})
	}

	// Verify AuxUsage accumulated across all 4 text + default 16x16 PNG vision probes:
	// 2 * ((100+20)+(50+10)+(80+15)+(60+12)) = 694 tokens
	snap := f.server.AuxUsage().Snapshot()
	if got := snap["u-adm-probe"].TotalTokens; got != 694 {
		t.Fatalf("expected AuxUsage totalTokens=694 across text+vision probes, got %d", got)
	}

	// Upstream 429 maps to 429; upstream 401 maps to 502 and never leaks API key
	rlRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "rl", "api": "openai-completions", "baseUrl": upstream.URL, "model": "gpt-4o", "apiKey": "sk-rate-limit",
	}, admin)
	rlProv := decode[providers.ProviderView](t, rlRec)
	if rec := f.doJSON(http.MethodPost, "/providers/"+rlProv.ID+"/test", nil, admin); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on upstream 429, got %d %s", rec.Code, rec.Body.String())
	}

	badRec := f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "badkey", "api": "openai-completions", "baseUrl": upstream.URL, "model": "gpt-4o", "apiKey": "sk-secret-leak",
	}, admin)
	badProv := decode[providers.ProviderView](t, badRec)
	failTest := f.doJSON(http.MethodPost, "/providers/"+badProv.ID+"/test", nil, admin)
	if failTest.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 on upstream 401, got %d", failTest.Code)
	}
	if strings.Contains(failTest.Body.String(), "sk-secret-leak") {
		t.Fatalf("error leaked api key: %s", failTest.Body.String())
	}
}

func TestProviders_DiscoverModelsAndNewAPICatalogSync(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/pricing":
			// New API / One API /api/pricing format (model_ratio * 2 = inputCost, * completion_ratio = outputCost)
			_, _ = w.Write([]byte(`{
				"data": [
					{"model_name": "gpt-5", "quota_type": 0, "model_ratio": 0.625, "completion_ratio": 8, "provider": "openai", "supportsVision": true, "supportsReasoning": true},
					{"model_name": "deepseek-chat", "quota_type": 0, "model_ratio": 0.135, "completion_ratio": 4, "provider": "deepseek"}
				]
			}`))
		case "/v1/models":
			auth := r.Header.Get("Authorization")
			xKey := r.Header.Get("x-api-key")
			if auth == "Bearer sk-invalid" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if xKey == "sk-ant-list" {
				_, _ = w.Write([]byte(`{"data":[{"id":"claude-sonnet-4-6","display_name":"Claude Sonnet 4.6"}]}`))
				return
			}
			if auth == "Bearer sk-saved-reuse" {
				_, _ = w.Write([]byte(`{"data":[{"id":"gpt-5","owned_by":"openai"},{"id":"text-embedding-3-small","owned_by":"openai"}]}`))
				return
			}
			w.WriteHeader(http.StatusNotFound)
		case "/v1beta/models":
			if r.Header.Get("x-goog-api-key") != "AIzaGoogleListKey" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-pro","displayName":"Gemini 2.5 Pro","supportedGenerationMethods":["generateContent"]}]}`))
		case "/unsupported/v1/models", "/unsupported/models":
			w.WriteHeader(http.StatusNotFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	f := newFixture(t, netguard.Options{AllowLoopbackForTest: true})
	admin := f.seedUser("u-adm-cat", "admin_cat", "admin", "AdminCat_123456!")
	teacher := f.seedUser("u-tch-cat", "teacher_cat", "teacher", "TeacherCat_1234!")

	// 1. Offline builtin catalog fallback works out of the box with >50 entries & provider/q filter
	catRec := f.doJSON(http.MethodGet, "/model-catalog", nil, teacher)
	if catRec.Code != http.StatusOK {
		t.Fatalf("GET /model-catalog: %d %s", catRec.Code, catRec.Body.String())
	}
	catSnap := decode[providers.ModelCatalogSnapshot](t, catRec)
	if !catSnap.FallbackUsed || catSnap.ModelCount < 50 || len(catSnap.Entries) != catSnap.ModelCount {
		t.Fatalf("unexpected builtin catalog snapshot: fallback=%v count=%d entries=%d", catSnap.FallbackUsed, catSnap.ModelCount, len(catSnap.Entries))
	}

	filteredRec := f.doJSON(http.MethodGet, "/model-catalog?provider=anthropic&q=claude", nil, admin)
	filteredSnap := decode[providers.ModelCatalogSnapshot](t, filteredRec)
	if len(filteredSnap.Entries) == 0 {
		t.Fatal("expected anthropic claude entries in builtin catalog")
	}

	// 2. Admin sync catalog blocks non-admin (403), empty customUrl (400), and cloud metadata SSRF (400)
	if rec := f.doJSON(http.MethodPost, "/admin/model-catalog/sync", map[string]any{"source": "models_dev"}, teacher); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 teacher catalog sync, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodPost, "/admin/model-catalog/sync", map[string]any{"source": "custom"}, admin); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 custom without url, got %d", rec.Code)
	}
	if rec := f.doJSON(http.MethodPost, "/admin/model-catalog/sync", map[string]any{
		"source": "custom", "customUrl": "http://169.254.169.254/latest/meta-data",
	}, admin); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 SSRF metadata url, got %d", rec.Code)
	}

	// 3. Admin syncs New API /api/pricing JSON -> persists to LocalFS -> computes exact prices (0.625*2=1.25, 1.25*8=10)
	syncRec := f.doJSON(http.MethodPost, "/admin/model-catalog/sync", map[string]any{
		"source":    "custom",
		"customUrl": upstream.URL + "/api/pricing",
	}, admin)
	if syncRec.Code != http.StatusOK {
		t.Fatalf("sync custom New API catalog failed: %d %s", syncRec.Code, syncRec.Body.String())
	}
	syncSummary := decode[providers.ModelCatalogSyncSummary](t, syncRec)
	if syncSummary.ModelCount != 2 || syncSummary.FallbackUsed {
		t.Fatalf("unexpected sync summary: %+v", syncSummary)
	}
	if _, err := f.store.Get(context.Background(), "catalog/model-pricing.json", 1024*1024); err != nil {
		t.Fatalf("expected catalog persisted in LocalFS: %v", err)
	}

	// 4. Seed two engines (one 0/0 cost, one custom cost) and test /admin/engines/sync-pricing
	pZero := decode[providers.ProviderView](t, f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "Zero GPT5", "api": "openai-completions", "baseUrl": upstream.URL, "model": "gpt-5",
		"apiKey": "sk-saved-reuse", "inputCost": 0, "outputCost": 0, "shared": true,
	}, admin))
	pCustom := decode[providers.ProviderView](t, f.doJSON(http.MethodPost, "/providers", map[string]any{
		"name": "Custom DS", "api": "openai-completions", "baseUrl": upstream.URL, "model": "deepseek-chat",
		"apiKey": "sk-ds", "inputCost": 9, "outputCost": 9,
	}, admin))

	zeroOnly := decode[providers.SyncEnginesPricingResponse](t, f.doJSON(http.MethodPost, "/admin/engines/sync-pricing", map[string]any{
		"onlyZeroCost": true,
	}, admin))
	if zeroOnly.Checked != 1 || zeroOnly.Updated != 1 {
		t.Fatalf("unexpected onlyZeroCost sync result: %+v", zeroOnly)
	}
	gotZero := decode[providers.ProviderView](t, f.doJSON(http.MethodGet, "/providers/"+pZero.ID, nil, admin))
	if gotZero.InputCost != 1.25 || gotZero.OutputCost != 10 {
		t.Fatalf("expected New API converted cost 1.25/10, got %v/%v", gotZero.InputCost, gotZero.OutputCost)
	}

	allSync := decode[providers.SyncEnginesPricingResponse](t, f.doJSON(http.MethodPost, "/admin/engines/sync-pricing", map[string]any{
		"onlyZeroCost": false,
	}, admin))
	if allSync.Checked != 2 || allSync.Updated != 1 {
		t.Fatalf("unexpected full sync result: %+v", allSync)
	}
	gotDS := decode[providers.ProviderView](t, f.doJSON(http.MethodGet, "/providers/"+pCustom.ID, nil, admin))
	if gotDS.InputCost != 0.27 || gotDS.OutputCost != 1.08 {
		t.Fatalf("expected New API deepseek cost 0.27/1.08, got %v/%v", gotDS.InputCost, gotDS.OutputCost)
	}

	// 5. Upstream model discovery: OpenAI reuse saved key, Anthropic, Gemini, cross-origin reject, 401 -> 400, 404 -> catalog_fallback
	discOpenAI := decode[providers.DiscoverModelsResponse](t, f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": upstream.URL, "providerId": pZero.ID,
	}, admin))
	if discOpenAI.Source != "upstream" || len(discOpenAI.Models) != 2 {
		t.Fatalf("unexpected openai discovery: %+v", discOpenAI)
	}
	if discOpenAI.Models[0].ID != "gpt-5" || !discOpenAI.Models[0].PriceMatched || discOpenAI.Models[0].InputCost == nil || *discOpenAI.Models[0].InputCost != 1.25 {
		t.Fatalf("expected gpt-5 enriched with catalog price 1.25, got %+v", discOpenAI.Models[0])
	}
	if !discOpenAI.Models[1].IsEmbedding {
		t.Fatalf("expected text-embedding-3-small flagged isEmbedding=true, got %+v", discOpenAI.Models[1])
	}

	// Teacher cannot hijack admin's shared providerId key
	if rec := f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": upstream.URL, "providerId": pZero.ID,
	}, teacher); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 teacher hijacking shared providerId key, got %d", rec.Code)
	}

	// Cross-origin saved providerId key rejected with 400
	if rec := f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": "http://127.0.0.1:1/v1", "providerId": pZero.ID,
	}, admin); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 cross-origin key reuse, got %d", rec.Code)
	}

	// Anthropic & Gemini discovery
	discAnt := decode[providers.DiscoverModelsResponse](t, f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "anthropic-messages", "baseUrl": upstream.URL + "/v1", "apiKey": "sk-ant-list",
	}, admin))
	if discAnt.Source != "upstream" || len(discAnt.Models) != 1 || discAnt.Models[0].ID != "claude-sonnet-4-6" {
		t.Fatalf("unexpected anthropic discovery: %+v", discAnt)
	}
	discGem := decode[providers.DiscoverModelsResponse](t, f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "google-generative-ai", "baseUrl": upstream.URL, "apiKey": "AIzaGoogleListKey",
	}, admin))
	if discGem.Source != "upstream" || len(discGem.Models) != 1 || discGem.Models[0].ID != "gemini-2.5-pro" {
		t.Fatalf("unexpected gemini discovery: %+v", discGem)
	}

	// Upstream 401 -> 400; Upstream 404 -> 200 catalog_fallback
	if rec := f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": upstream.URL, "apiKey": "sk-invalid",
	}, admin); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on upstream 401, got %d", rec.Code)
	}
	fb := decode[providers.DiscoverModelsResponse](t, f.doJSON(http.MethodPost, "/providers/discover-models", map[string]any{
		"api": "openai-completions", "baseUrl": upstream.URL + "/unsupported", "apiKey": "sk-any",
	}, admin))
	if fb.Source != "catalog_fallback" || len(fb.Models) == 0 || fb.Warning == "" {
		t.Fatalf("expected catalog_fallback on 404, got %+v", fb)
	}
}
