package providers

import (
	"math"
	"regexp"
	"strconv"
	"strings"
)

const maxScoreCost = 100000.0

var (
	reEmbeddingModel = regexp.MustCompile(`(?i)(?:^|[/:_\-])(embedding|embeddings|text-embedding|bge[-_]|gte[-_]|e5[-_]|jina-embeddings|voyage[-_]|m3e|nomic-embed|snowflake-arctic-embed|bce-embedding|embed[-_])|-embed(?:$|[0-9\-_:])`)
	reBracketPrefix  = regexp.MustCompile(`^(?:\[[^\]]+\]|【[^】]+】|\([^)]+\))\s*`)
	rePublishersPfx  = regexp.MustCompile(`^publishers/[^/]+/models/`)
	reModelsPfx      = regexp.MustCompile(`^models/`)
	reVariantSuffix  = regexp.MustCompile(`(?i)(?::[a-z0-9._-]+|@[a-z0-9._-]+)+$`)
	reDateSuffix     = regexp.MustCompile(`(?i)-(?:20\d{2}-?\d{2}-?\d{2}|20\d{4,6})$`)
	rePreviewSuffix  = regexp.MustCompile(`(?i)-(?:preview|exp)-\d{2}-\d{2}$`)
	reLatestSuffix   = regexp.MustCompile(`(?i)-latest$`)
	reDigitDotDigit  = regexp.MustCompile(`(\d)\.(\d)`)
)

var knownVendorPrefixes = map[string]struct{}{
	"openai": {}, "anthropic": {}, "google": {}, "deepseek": {}, "deepseek-ai": {},
	"qwen": {}, "alibaba": {}, "alibaba-cn": {}, "dashscope": {},
	"zai": {}, "zai-org": {}, "zhipu": {}, "zhipuai": {}, "thudm": {},
	"opengvlab": {}, "accounts": {}, "moonshot": {}, "moonshotai": {}, "moonshotai-cn": {},
	"x-ai": {}, "xai": {}, "meta": {}, "meta-llama": {}, "mistral": {}, "mistralai": {},
	"volcengine": {}, "bytedance": {}, "doubao": {}, "siliconflow": {}, "siliconflow-cn": {},
	"gitee-ai": {}, "minimax": {}, "minimax-cn": {}, "baai": {}, "cohere": {},
	"nvidia": {}, "perplexity": {}, "groq": {}, "fireworks": {}, "together": {},
	"openrouter": {}, "azure": {}, "bedrock": {}, "vertex": {}, "google-vertex": {},
	"pro": {}, "free": {}, "models": {},
}

// IsLikelyEmbeddingModel matches packages/pi-grader/src/catalog.ts isLikelyEmbeddingModel().
func IsLikelyEmbeddingModel(modelID string) bool {
	cleaned := strings.TrimSpace(modelID)
	return cleaned != "" && reEmbeddingModel.MatchString(cleaned)
}

func StripBracketPrefix(raw string) string {
	return strings.TrimSpace(reBracketPrefix.ReplaceAllString(strings.TrimSpace(raw), ""))
}

func StripVendorPrefix(raw string) string {
	cur := strings.ToLower(StripBracketPrefix(raw))
	cur = rePublishersPfx.ReplaceAllString(cur, "")
	cur = reModelsPfx.ReplaceAllString(cur, "")
	for i := 0; i < 3; i++ {
		slash := strings.IndexByte(cur, '/')
		if slash <= 0 {
			break
		}
		pfx := cur[:slash]
		if _, ok := knownVendorPrefixes[pfx]; ok || i == 0 {
			cur = cur[slash+1:]
		} else {
			break
		}
	}
	return strings.TrimSpace(cur)
}

func StripVariantAndDateSuffix(raw string) string {
	cur := StripVendorPrefix(raw)
	cur = reVariantSuffix.ReplaceAllString(cur, "")
	cur = reDateSuffix.ReplaceAllString(cur, "")
	cur = rePreviewSuffix.ReplaceAllString(cur, "")
	cur = reLatestSuffix.ReplaceAllString(cur, "")
	return strings.TrimSpace(cur)
}

func NormalizeVersionSeparators(raw string) string {
	return reDigitDotDigit.ReplaceAllString(raw, "$1-$2")
}

func roundCost(v float64) float64 {
	return math.Round(v*1_000_000) / 1_000_000
}

func toFloat(raw any) (float64, bool) {
	switch v := raw.(type) {
	case float64:
		return v, !math.IsNaN(v) && !math.IsInf(v, 0)
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	case string:
		s := strings.TrimSpace(v)
		if s == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	default:
		return 0, false
	}
}

func parseNonNegativeCost(raw any, multiplier float64) *float64 {
	f, ok := toFloat(raw)
	if !ok || f < 0 {
		return nil
	}
	scaled := roundCost(f * multiplier)
	if math.IsNaN(scaled) || math.IsInf(scaled, 0) || scaled < 0 || scaled > maxScoreCost {
		return nil
	}
	return &scaled
}

func costOrZero(raw any, multiplier float64) float64 {
	if p := parseNonNegativeCost(raw, multiplier); p != nil {
		return *p
	}
	return 0
}

func hasNegativeNumber(raw any) bool {
	f, ok := toFloat(raw)
	return ok && f < 0
}

const maxSafeJSInt = 9007199254740991.0

func parsePositiveInt(raw any) *int {
	f, ok := toFloat(raw)
	if !ok || f < 1 || f > maxSafeJSInt {
		return nil
	}
	n := int(f)
	if n <= 0 {
		return nil
	}
	return &n
}

func strVal(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return strings.TrimSpace(v)
}

func boolPtr(m map[string]any, key string) *bool {
	v, ok := m[key].(bool)
	if !ok {
		return nil
	}
	return &v
}

func ptrBool(v bool) *bool { return &v }

func firstNonNil(vals ...any) any {
	for _, v := range vals {
		if v != nil {
			return v
		}
	}
	return nil
}

func extractPrefixProvider(modelID string) string {
	idx := strings.IndexByte(modelID, '/')
	if idx <= 0 {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(modelID[:idx]))
}

func lowerStrings(raw any) []string {
	arr, ok := raw.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		if s, ok := item.(string); ok {
			out = append(out, strings.ToLower(s))
		}
	}
	return out
}

func containsStr(slice []string, target string) bool {
	for _, s := range slice {
		if s == target {
			return true
		}
	}
	return false
}

// CompactCatalogEntry mirrors compactCatalogEntry() in apps/api/src/catalog.ts.
func CompactCatalogEntry(e ModelCatalogEntry) ModelCatalogEntry {
	name := e.Name
	if name == e.ID {
		name = ""
	}
	var isEmb *bool
	if e.IsEmbedding != nil && *e.IsEmbedding {
		isEmb = ptrBool(true)
	}
	return ModelCatalogEntry{
		ID:                e.ID,
		Name:              name,
		Provider:          e.Provider,
		InputCost:         e.InputCost,
		OutputCost:        e.OutputCost,
		CacheReadCost:     e.CacheReadCost,
		SupportsVision:    e.SupportsVision,
		SupportsReasoning: e.SupportsReasoning,
		IsEmbedding:       isEmb,
		ContextWindow:     e.ContextWindow,
		Source:            e.Source,
	}
}

func mergeCatalogEntry(existing, incoming ModelCatalogEntry) ModelCatalogEntry {
	existingPriced := existing.InputCost > 0 || existing.OutputCost > 0
	incomingPriced := incoming.InputCost > 0 || incoming.OutputCost > 0
	primary, secondary := existing, incoming
	if !existingPriced && incomingPriced {
		primary, secondary = incoming, existing
	}
	out := primary
	if out.Name == "" {
		out.Name = secondary.Name
	}
	if out.Provider == "" {
		out.Provider = secondary.Provider
	}
	if out.CacheReadCost == nil {
		out.CacheReadCost = secondary.CacheReadCost
	}
	if out.SupportsVision == nil {
		out.SupportsVision = secondary.SupportsVision
	}
	if out.SupportsReasoning == nil {
		out.SupportsReasoning = secondary.SupportsReasoning
	}
	if out.IsEmbedding == nil {
		out.IsEmbedding = secondary.IsEmbedding
	}
	if out.ContextWindow == nil {
		out.ContextWindow = secondary.ContextWindow
	}
	if out.Source == "" {
		out.Source = secondary.Source
	}
	return out
}

func dedupeCatalogEntries(entries []ModelCatalogEntry) []ModelCatalogEntry {
	order := make([]string, 0, len(entries))
	byKey := make(map[string]ModelCatalogEntry, len(entries))
	for _, e := range entries {
		id := strings.TrimSpace(e.ID)
		if id == "" {
			continue
		}
		norm := e
		norm.ID = id
		norm.Name = strings.TrimSpace(e.Name)
		norm.Provider = strings.ToLower(strings.TrimSpace(e.Provider))
		norm.Source = strings.TrimSpace(e.Source)
		key := norm.Provider + "::" + strings.ToLower(norm.ID)
		if prev, exists := byKey[key]; exists {
			byKey[key] = mergeCatalogEntry(prev, norm)
		} else {
			order = append(order, key)
			byKey[key] = norm
		}
	}
	out := make([]ModelCatalogEntry, 0, len(order))
	for _, k := range order {
		out = append(out, byKey[k])
	}
	return out
}
