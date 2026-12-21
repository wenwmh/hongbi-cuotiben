package providers

import (
	_ "embed"
	"encoding/json"
	"net/url"
	"sort"
	"strings"
	"sync"
)

//go:embed embedded/builtin_catalog.json
var builtinCatalogRaw []byte

var catalogFirstPartyProviders = map[string]struct{}{
	"openai": {}, "anthropic": {}, "google": {}, "deepseek": {},
	"alibaba": {}, "alibaba-cn": {}, "qwen": {}, "zhipuai": {}, "zai": {},
	"moonshotai": {}, "moonshotai-cn": {}, "volcengine": {}, "xai": {}, "x-ai": {},
	"mistral": {}, "minimax": {}, "minimax-cn": {},
}

var fallbackMajorProviders = map[string]struct{}{
	"openai": {}, "anthropic": {}, "google": {}, "deepseek": {},
	"alibaba-cn": {}, "alibaba": {}, "qwen": {}, "zhipuai": {}, "zai": {},
	"moonshotai-cn": {}, "moonshotai": {}, "volcengine": {},
}

var catalogProviderAliases = map[string][]string{
	"openai":         {"openai", "openai-codex"},
	"anthropic":      {"anthropic"},
	"google":         {"google", "google-vertex", "gemini"},
	"deepseek":       {"deepseek"},
	"alibaba-cn":     {"alibaba-cn", "alibaba", "qwen", "dashscope", "qwen-token-plan-cn", "qwen-token-plan"},
	"alibaba":        {"alibaba", "alibaba-cn", "qwen", "dashscope"},
	"qwen":           {"qwen", "alibaba-cn", "alibaba", "dashscope"},
	"zhipuai":        {"zhipuai", "zai", "zhipu", "zai-coding-cn"},
	"zai":            {"zai", "zhipuai", "zhipu", "zai-coding-cn"},
	"moonshotai-cn":  {"moonshotai-cn", "moonshotai", "moonshot", "kimi-coding"},
	"moonshotai":     {"moonshotai", "moonshotai-cn", "moonshot", "kimi-coding"},
	"volcengine":     {"volcengine", "bytedance", "doubao", "ark"},
	"siliconflow-cn": {"siliconflow-cn", "siliconflow"},
	"gitee-ai":       {"gitee-ai", "gitee"},
	"xai":            {"xai", "x-ai"},
	"ollama":         {"ollama"},
}

var queryProviderAliases = map[string][]string{
	"alibaba-cn":     {"alibaba-cn", "alibaba", "qwen", "dashscope", "qwen-token-plan-cn", "qwen-token-plan"},
	"zhipuai":        {"zhipuai", "zai", "zhipu", "zai-coding-cn"},
	"moonshotai-cn":  {"moonshotai-cn", "moonshotai", "moonshot", "kimi-coding"},
	"volcengine":     {"volcengine", "bytedance", "doubao"},
	"siliconflow-cn": {"siliconflow-cn", "siliconflow"},
	"google":         {"google", "google-vertex"},
	"openai":         {"openai", "openai-codex"},
}

var (
	builtinCatalogOnce sync.Once
	builtinCatalogData []ModelCatalogEntry
)

// BuildBuiltinCatalogEntries returns the embedded offline fallback catalog entries.
func BuildBuiltinCatalogEntries() []ModelCatalogEntry {
	builtinCatalogOnce.Do(func() {
		var entries []ModelCatalogEntry
		if err := json.Unmarshal(builtinCatalogRaw, &entries); err == nil {
			builtinCatalogData = entries
		}
	})
	out := make([]ModelCatalogEntry, len(builtinCatalogData))
	copy(out, builtinCatalogData)
	return out
}

// ProviderFilterMatches matches apps/api/src/catalog.ts providerFilterMatches().
func ProviderFilterMatches(entryProvider, requestedProvider string) bool {
	actual := strings.ToLower(strings.TrimSpace(entryProvider))
	target := strings.ToLower(strings.TrimSpace(requestedProvider))
	if target == "" || actual == target {
		return true
	}
	for _, a := range queryProviderAliases[target] {
		if a == actual {
			return true
		}
	}
	return false
}

func providerMatchesPreferred(entryProvider, preferredProvider string) bool {
	pref := strings.ToLower(strings.TrimSpace(preferredProvider))
	actual := strings.ToLower(strings.TrimSpace(entryProvider))
	if pref == "" || actual == "" {
		return false
	}
	if actual == pref {
		return true
	}
	for _, a := range catalogProviderAliases[pref] {
		if a == actual {
			return true
		}
	}
	return false
}

// InferCatalogProviderFromURL matches packages/pi-grader/src/catalog.ts inferCatalogProviderFromUrl().
func InferCatalogProviderFromURL(baseURL string) string {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || u.Host == "" {
		return ""
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	switch {
	case host == "api.openai.com" || strings.HasSuffix(host, ".openai.com"):
		return "openai"
	case host == "api.anthropic.com" || strings.HasSuffix(host, ".anthropic.com"):
		return "anthropic"
	case strings.Contains(host, "generativelanguage.googleapis.com") || strings.HasSuffix(host, ".googleapis.com"):
		return "google"
	case strings.Contains(host, "dashscope.aliyuncs.com"):
		return "alibaba-cn"
	case strings.Contains(host, "bigmodel.cn"):
		return "zhipuai"
	case host == "api.deepseek.com" || strings.HasSuffix(host, ".deepseek.com"):
		return "deepseek"
	case strings.Contains(host, "volces.com"):
		return "volcengine"
	case strings.Contains(host, "moonshot.cn") || strings.Contains(host, "moonshot.ai"):
		return "moonshotai-cn"
	case strings.Contains(host, "siliconflow.cn") || strings.Contains(host, "siliconflow.com"):
		return "siliconflow-cn"
	case host == "ai.gitee.com":
		return "gitee-ai"
	case host == "api.x.ai":
		return "xai"
	case host == "openrouter.ai":
		return "openrouter"
	case host == "127.0.0.1" || host == "localhost":
		return "ollama"
	default:
		return ""
	}
}

// MatchModelCatalogEntry matches packages/pi-grader/src/catalog.ts matchModelCatalogEntry().
func MatchModelCatalogEntry(modelID string, entries []ModelCatalogEntry, preferredProvider string) *ModelCatalogEntry {
	cleanedRaw := strings.ToLower(StripBracketPrefix(modelID))
	if cleanedRaw == "" || len(entries) == 0 {
		return nil
	}
	targetStrippedVendor := StripVendorPrefix(cleanedRaw)
	targetCanonical := StripVariantAndDateSuffix(cleanedRaw)
	targetVerNorm := NormalizeVersionSeparators(targetCanonical)

	effectivePreferred := preferredProvider
	if effectivePreferred == "" {
		effectivePreferred = extractPrefixProvider(cleanedRaw)
	}

	var best *ModelCatalogEntry
	bestScore := -1
	for i := range entries {
		entry := &entries[i]
		entryRaw := strings.ToLower(strings.TrimSpace(entry.ID))
		if entryRaw == "" {
			continue
		}
		tier := 0
		if entryRaw == cleanedRaw {
			tier = 400
		} else if ev := StripVendorPrefix(entryRaw); ev == targetStrippedVendor && targetStrippedVendor != "" {
			tier = 300
		} else {
			ec := StripVariantAndDateSuffix(entryRaw)
			if ec == targetCanonical && targetCanonical != "" {
				tier = 200
			} else if NormalizeVersionSeparators(ec) == targetVerNorm && targetVerNorm != "" {
				tier = 100
			}
		}
		if tier == 0 {
			continue
		}
		score := tier
		if providerMatchesPreferred(entry.Provider, effectivePreferred) {
			score += 40
		}
		if entry.InputCost > 0 || entry.OutputCost > 0 {
			score += 20
		}
		if _, ok := catalogFirstPartyProviders[entry.Provider]; ok {
			score += 10
		}
		if entry.Provider == "azure" || entry.Provider == "openrouter" || entry.Provider == "vercel-ai-gateway" {
			score -= 4
		}
		if score > bestScore {
			bestScore = score
			best = entry
		}
	}
	return best
}

func inferFallbackProvider(api, baseURL string) string {
	if fromURL := InferCatalogProviderFromURL(baseURL); fromURL != "" {
		return fromURL
	}
	switch api {
	case APIAnthropicMessages:
		return "anthropic"
	case APIGoogleGenAI:
		return "google"
	case APIOpenAIResponses:
		return "openai"
	default:
		return ""
	}
}

// BuildCatalogFallbackModels mirrors buildCatalogFallbackModels() in apps/api/src/catalog.ts.
func BuildCatalogFallbackModels(snapshot *ModelCatalogSnapshot, api, baseURL string) []DiscoveredModel {
	inferred := inferFallbackProvider(api, baseURL)
	var filtered []ModelCatalogEntry
	if inferred != "" {
		for _, e := range snapshot.Entries {
			if ProviderFilterMatches(e.Provider, inferred) {
				filtered = append(filtered, e)
			}
		}
	}
	pool := filtered
	if len(pool) == 0 {
		for _, e := range snapshot.Entries {
			if _, ok := fallbackMajorProviders[e.Provider]; ok {
				pool = append(pool, e)
			}
		}
	}
	if len(pool) == 0 {
		pool = snapshot.Entries
	}

	deduped := make(map[string]ModelCatalogEntry, len(pool))
	for _, e := range pool {
		key := strings.ToLower(e.ID)
		prev, ok := deduped[key]
		if !ok || (prev.InputCost == 0 && prev.OutputCost == 0 && (e.InputCost > 0 || e.OutputCost > 0)) {
			deduped[key] = e
		}
	}

	vals := make([]ModelCatalogEntry, 0, len(deduped))
	for _, v := range deduped {
		vals = append(vals, v)
	}
	sort.Slice(vals, func(i, j int) bool {
		a, b := vals[i], vals[j]
		aEmb, bEmb := a.IsEmbedding != nil && *a.IsEmbedding, b.IsEmbedding != nil && *b.IsEmbedding
		if aEmb != bEmb {
			return !aEmb
		}
		aVis, bVis := a.SupportsVision != nil && *a.SupportsVision, b.SupportsVision != nil && *b.SupportsVision
		if aVis != bVis {
			return aVis
		}
		aPriced, bPriced := a.InputCost > 0 || a.OutputCost > 0, b.InputCost > 0 || b.OutputCost > 0
		if aPriced != bPriced {
			return aPriced
		}
		return a.ID < b.ID
	})
	if len(vals) > 80 {
		vals = vals[:80]
	}

	out := make([]DiscoveredModel, 0, len(vals))
	for _, e := range vals {
		inCost, outCost := e.InputCost, e.OutputCost
		src := e.Source
		if src == "" {
			src = snapshot.Source
		}
		out = append(out, DiscoveredModel{
			ID:                e.ID,
			Name:              e.Name,
			OwnedBy:           e.Provider,
			IsEmbedding:       e.IsEmbedding != nil && *e.IsEmbedding,
			SupportsVision:    e.SupportsVision,
			SupportsReasoning: e.SupportsReasoning,
			InputCost:         &inCost,
			OutputCost:        &outCost,
			CacheReadCost:     e.CacheReadCost,
			PriceSource:       src,
			PriceMatched:      true,
		})
	}
	return out
}
