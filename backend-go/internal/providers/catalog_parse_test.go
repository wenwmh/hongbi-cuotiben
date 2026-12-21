package providers_test

import (
	"encoding/json"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func TestParsePricingCatalogJSON_AllFiveFormatsAndMatcher(t *testing.T) {
	mustParse := func(raw string) any {
		var v any
		if err := json.Unmarshal([]byte(raw), &v); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		return v
	}

	// 1. models.dev
	mdev := providers.ParsePricingCatalogJSON(mustParse(`{
		"openai": {
			"id": "openai",
			"models": {
				"gpt-5": {
					"id": "gpt-5", "name": "GPT-5",
					"cost": {"input": 1.25, "output": 10, "cache_read": 0.125},
					"modalities": {"input": ["text", "image"], "output": ["text"]},
					"reasoning": true, "limit": {"context": 400000}
				}
			}
		}
	}`), "models.dev")
	if len(mdev) != 1 || mdev[0].InputCost != 1.25 || mdev[0].OutputCost != 10 || mdev[0].SupportsVision == nil || !*mdev[0].SupportsVision {
		t.Fatalf("models.dev parse failed: %+v", mdev)
	}

	// 2. OpenRouter (per-token -> * 1_000_000)
	orEntries := providers.ParsePricingCatalogJSON(mustParse(`{
		"data": [{
			"id": "anthropic/claude-sonnet-4.6",
			"name": "Claude Sonnet 4.6",
			"pricing": {"prompt": "0.000003", "completion": "0.000015", "input_cache_read": "0.0000003"},
			"architecture": {"input_modalities": ["text", "image"]},
			"supported_parameters": ["reasoning"],
			"context_length": 200000
		}]
	}`), "openrouter")
	if len(orEntries) != 1 || orEntries[0].InputCost != 3 || orEntries[0].OutputCost != 15 || orEntries[0].Provider != "anthropic" {
		t.Fatalf("openrouter parse failed: %+v", orEntries)
	}

	// 3. LiteLLM (per-token -> * 1_000_000, skips sample_spec)
	liteEntries := providers.ParsePricingCatalogJSON(mustParse(`{
		"sample_spec": {"input_cost_per_token": 0.001},
		"gemini-2.5-pro": {
			"input_cost_per_token": 0.00000125,
			"output_cost_per_token": 0.00001,
			"litellm_provider": "google",
			"supports_vision": true,
			"max_input_tokens": 1000000
		}
	}`), "litellm")
	if len(liteEntries) != 1 || liteEntries[0].InputCost != 1.25 || liteEntries[0].OutputCost != 10 {
		t.Fatalf("litellm parse failed: %+v", liteEntries)
	}

	// 4. New API / One API (model_ratio * 2, * completion_ratio)
	newApiEntries := providers.ParsePricingCatalogJSON(mustParse(`{
		"data": [
			{"model_name": "qwen3-vl-plus", "quota_type": 0, "model_ratio": 0.5, "completion_ratio": 3, "provider": "alibaba-cn"}
		]
	}`), "custom")
	if len(newApiEntries) != 1 || newApiEntries[0].InputCost != 1 || newApiEntries[0].OutputCost != 3 {
		t.Fatalf("new-api parse failed: %+v", newApiEntries)
	}

	// 5. Simplified custom map & fuzzy matcher (bracket prefix + vendor prefix + date suffix + 4.6 <-> 4-6)
	simpleEntries := providers.ParsePricingCatalogJSON(mustParse(`{
		"claude-sonnet-4-6": {"input": 3, "output": 15, "provider": "anthropic"}
	}`), "custom")
	matched := providers.MatchModelCatalogEntry("[企业] anthropic/claude-sonnet-4.6-20260301:thinking", simpleEntries, "anthropic")
	if matched == nil || matched.InputCost != 3 || matched.OutputCost != 15 {
		t.Fatalf("fuzzy match failed: %+v", matched)
	}
}
