package providers

import (
	"sort"
	"strings"
)

func sortedMapKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// ParsePricingCatalogJSON parses models.dev, OpenRouter, LiteLLM, New API / One API,
// and simplified custom pricing JSON into normalized ModelCatalogEntry slices.
func ParsePricingCatalogJSON(raw any, sourceLabel string) []ModelCatalogEntry {
	if sourceLabel == "" {
		sourceLabel = "custom"
	}
	if arr, ok := raw.([]any); ok {
		return parseArrayCatalog(arr, sourceLabel)
	}
	obj, ok := raw.(map[string]any)
	if !ok || obj == nil {
		return nil
	}
	if dataArr, ok := obj["data"].([]any); ok {
		return parseArrayCatalog(dataArr, sourceLabel)
	}
	if modelsArr, ok := obj["models"].([]any); ok {
		return dedupeCatalogEntries(parseSimpleModelsArray(modelsArr, sourceLabel))
	}

	var out []ModelCatalogEntry
	for _, topKey := range sortedMapKeys(obj) {
		topVal, ok := obj[topKey].(map[string]any)
		if !ok {
			continue
		}
		if modelsObj, ok := topVal["models"].(map[string]any); ok {
			out = append(out, parseModelsDevProvider(topKey, topVal, modelsObj, sourceLabel)...)
			continue
		}
		if entry, ok := parseLiteLLMEntry(topKey, topVal, sourceLabel); ok {
			out = append(out, entry)
			continue
		}
		if entry, ok := parseSimpleMapEntry(topKey, topVal, sourceLabel); ok {
			out = append(out, entry)
		}
	}
	return dedupeCatalogEntries(out)
}

func parseArrayCatalog(items []any, sourceLabel string) []ModelCatalogEntry {
	for _, it := range items {
		m, ok := it.(map[string]any)
		if !ok {
			continue
		}
		if strVal(m, "model_name") != "" || m["model_ratio"] != nil || m["quota_type"] != nil {
			return dedupeCatalogEntries(parseNewAPIArray(items, sourceLabel))
		}
	}
	for _, it := range items {
		m, ok := it.(map[string]any)
		if !ok {
			continue
		}
		if _, hasP := m["pricing"].(map[string]any); hasP {
			return dedupeCatalogEntries(parseOpenRouterArray(items, sourceLabel))
		}
		if _, hasA := m["architecture"].(map[string]any); hasA {
			return dedupeCatalogEntries(parseOpenRouterArray(items, sourceLabel))
		}
	}
	return dedupeCatalogEntries(parseSimpleModelsArray(items, sourceLabel))
}

func parseOpenRouterArray(items []any, sourceLabel string) []ModelCatalogEntry {
	out := make([]ModelCatalogEntry, 0, len(items))
	for _, raw := range items {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id := strVal(m, "id")
		if id == "" {
			continue
		}
		pricing, _ := m["pricing"].(map[string]any)
		if pricing != nil && (hasNegativeNumber(pricing["prompt"]) || hasNegativeNumber(pricing["completion"])) {
			continue
		}
		var inCost, outCost float64
		var cacheRead *float64
		if pricing != nil {
			inCost = costOrZero(pricing["prompt"], 1_000_000)
			outCost = costOrZero(pricing["completion"], 1_000_000)
			cacheRead = parseNonNegativeCost(pricing["input_cache_read"], 1_000_000)
		}
		var vision, reasoning, isEmb *bool
		if arch, ok := m["architecture"].(map[string]any); ok {
			mods := lowerStrings(arch["input_modalities"])
			if len(mods) > 0 {
				vision = ptrBool(containsStr(mods, "image"))
			} else if modStr := strings.ToLower(strVal(arch, "modality")); modStr != "" {
				vision = ptrBool(strings.Contains(modStr, "image"))
			}
		}
		if params := lowerStrings(m["supported_parameters"]); len(params) > 0 {
			reasoning = ptrBool(containsStr(params, "reasoning") || containsStr(params, "include_reasoning"))
		}
		if IsLikelyEmbeddingModel(id) {
			isEmb = ptrBool(true)
		}
		out = append(out, ModelCatalogEntry{
			ID:                id,
			Name:              strVal(m, "name"),
			Provider:          extractPrefixProvider(id),
			InputCost:         inCost,
			OutputCost:        outCost,
			CacheReadCost:     cacheRead,
			SupportsVision:    vision,
			SupportsReasoning: reasoning,
			IsEmbedding:       isEmb,
			ContextWindow:     parsePositiveInt(m["context_length"]),
			Source:            sourceLabel,
		})
	}
	return out
}

func parseNewAPIArray(items []any, sourceLabel string) []ModelCatalogEntry {
	out := make([]ModelCatalogEntry, 0, len(items))
	for _, raw := range items {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id := strVal(m, "model_name")
		if id == "" {
			id = strVal(m, "id")
		}
		if id == "" {
			continue
		}
		quotaType := 0.0
		if q, ok := toFloat(m["quota_type"]); ok {
			quotaType = q
		}
		var inCost, outCost float64
		if quotaType == 0 {
			if ratio := parseNonNegativeCost(m["model_ratio"], 1); ratio != nil {
				inCost = roundCost(*ratio * 2)
				mult := 1.0
				if comp := parseNonNegativeCost(m["completion_ratio"], 1); comp != nil && *comp > 0 {
					mult = *comp
				}
				outCost = roundCost(inCost * mult)
			} else {
				inCost = costOrZero(firstNonNil(m["inputCost"], m["input"], m["input_cost"]), 1)
				outCost = costOrZero(firstNonNil(m["outputCost"], m["output"], m["output_cost"]), 1)
			}
		} else if m["inputCost"] != nil || m["input"] != nil {
			inCost = costOrZero(firstNonNil(m["inputCost"], m["input"]), 1)
			outCost = costOrZero(firstNonNil(m["outputCost"], m["output"]), 1)
		}
		if inCost > maxScoreCost || outCost > maxScoreCost {
			continue
		}
		prov := strings.ToLower(strVal(m, "provider"))
		if prov == "" {
			prov = extractPrefixProvider(id)
		}
		var isEmb *bool
		if IsLikelyEmbeddingModel(id) {
			isEmb = ptrBool(true)
		}
		out = append(out, ModelCatalogEntry{
			ID:                id,
			Name:              strVal(m, "name"),
			Provider:          prov,
			InputCost:         inCost,
			OutputCost:        outCost,
			CacheReadCost:     parseNonNegativeCost(firstNonNil(m["cacheReadCost"], m["cache_read"]), 1),
			SupportsVision:    boolPtr(m, "supportsVision"),
			SupportsReasoning: boolPtr(m, "supportsReasoning"),
			IsEmbedding:       isEmb,
			Source:            sourceLabel,
		})
	}
	return out
}

func parseSimpleModelsArray(items []any, sourceLabel string) []ModelCatalogEntry {
	out := make([]ModelCatalogEntry, 0, len(items))
	for _, raw := range items {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id := strVal(m, "id")
		if id == "" {
			id = strVal(m, "model")
		}
		if id == "" {
			id = strVal(m, "model_name")
		}
		if id == "" {
			continue
		}
		inCost := costOrZero(firstNonNil(m["inputCost"], m["input"], m["input_cost"], m["prompt"]), 1)
		outCost := costOrZero(firstNonNil(m["outputCost"], m["output"], m["output_cost"], m["completion"]), 1)
		prov := strings.ToLower(strVal(m, "provider"))
		if prov == "" {
			prov = extractPrefixProvider(id)
		}
		var isEmb *bool
		if eb := boolPtr(m, "isEmbedding"); eb != nil {
			if *eb {
				isEmb = ptrBool(true)
			}
		} else if IsLikelyEmbeddingModel(id) {
			isEmb = ptrBool(true)
		}
		out = append(out, ModelCatalogEntry{
			ID:                id,
			Name:              strVal(m, "name"),
			Provider:          prov,
			InputCost:         inCost,
			OutputCost:        outCost,
			CacheReadCost:     parseNonNegativeCost(firstNonNil(m["cacheReadCost"], m["cache_read"], m["cacheRead"]), 1),
			SupportsVision:    boolPtr(m, "supportsVision"),
			SupportsReasoning: boolPtr(m, "supportsReasoning"),
			IsEmbedding:       isEmb,
			ContextWindow:     parsePositiveInt(firstNonNil(m["contextWindow"], m["context_length"], m["context"])),
			Source:            sourceLabel,
		})
	}
	return out
}

func parseModelsDevProvider(topKey string, topVal, modelsObj map[string]any, sourceLabel string) []ModelCatalogEntry {
	provID := strings.ToLower(strVal(topVal, "id"))
	if provID == "" {
		provID = strings.ToLower(strings.TrimSpace(topKey))
	}
	out := make([]ModelCatalogEntry, 0, len(modelsObj))
	for _, modelKey := range sortedMapKeys(modelsObj) {
		m, ok := modelsObj[modelKey].(map[string]any)
		if !ok {
			continue
		}
		id := strVal(m, "id")
		if id == "" {
			id = strings.TrimSpace(modelKey)
		}
		if id == "" {
			continue
		}
		cost, _ := m["cost"].(map[string]any)
		if cost != nil && (hasNegativeNumber(cost["input"]) || hasNegativeNumber(cost["output"])) {
			continue
		}
		var inCost, outCost float64
		var cacheRead *float64
		if cost != nil {
			inCost = costOrZero(cost["input"], 1)
			outCost = costOrZero(cost["output"], 1)
			cacheRead = parseNonNegativeCost(cost["cache_read"], 1)
		}
		var vision, isEmb *bool
		if mods, ok := m["modalities"].(map[string]any); ok {
			inMods := lowerStrings(mods["input"])
			if len(inMods) > 0 {
				vision = ptrBool(containsStr(inMods, "image"))
			}
			outMods := lowerStrings(mods["output"])
			if containsStr(outMods, "embedding") || IsLikelyEmbeddingModel(id) {
				isEmb = ptrBool(true)
			}
		} else if IsLikelyEmbeddingModel(id) {
			isEmb = ptrBool(true)
		}
		var ctxWin *int
		if limit, ok := m["limit"].(map[string]any); ok {
			ctxWin = parsePositiveInt(limit["context"])
		}
		out = append(out, ModelCatalogEntry{
			ID:                id,
			Name:              strVal(m, "name"),
			Provider:          provID,
			InputCost:         inCost,
			OutputCost:        outCost,
			CacheReadCost:     cacheRead,
			SupportsVision:    vision,
			SupportsReasoning: boolPtr(m, "reasoning"),
			IsEmbedding:       isEmb,
			ContextWindow:     ctxWin,
			Source:            sourceLabel,
		})
	}
	return out
}

func parseLiteLLMEntry(topKey string, m map[string]any, sourceLabel string) (ModelCatalogEntry, bool) {
	if topKey == "sample_spec" {
		return ModelCatalogEntry{}, false
	}
	if m["input_cost_per_token"] == nil && m["output_cost_per_token"] == nil &&
		m["cache_read_input_token_cost"] == nil && strVal(m, "litellm_provider") == "" && strVal(m, "mode") == "" {
		return ModelCatalogEntry{}, false
	}
	if hasNegativeNumber(m["input_cost_per_token"]) || hasNegativeNumber(m["output_cost_per_token"]) {
		return ModelCatalogEntry{}, false
	}
	id := strings.TrimSpace(topKey)
	if id == "" {
		return ModelCatalogEntry{}, false
	}
	inCost := costOrZero(m["input_cost_per_token"], 1_000_000)
	outCost := costOrZero(m["output_cost_per_token"], 1_000_000)
	prov := strings.ToLower(strVal(m, "litellm_provider"))
	if prov == "" {
		prov = extractPrefixProvider(id)
	}
	var isEmb *bool
	if strVal(m, "mode") == "embedding" || IsLikelyEmbeddingModel(id) {
		isEmb = ptrBool(true)
	}
	return ModelCatalogEntry{
		ID:                id,
		Provider:          prov,
		InputCost:         inCost,
		OutputCost:        outCost,
		CacheReadCost:     parseNonNegativeCost(m["cache_read_input_token_cost"], 1_000_000),
		SupportsVision:    boolPtr(m, "supports_vision"),
		SupportsReasoning: boolPtr(m, "supports_reasoning"),
		IsEmbedding:       isEmb,
		ContextWindow:     parsePositiveInt(firstNonNil(m["max_input_tokens"], m["max_tokens"])),
		Source:            sourceLabel,
	}, true
}

func parseSimpleMapEntry(topKey string, m map[string]any, sourceLabel string) (ModelCatalogEntry, bool) {
	if m["input"] == nil && m["output"] == nil && m["inputCost"] == nil && m["outputCost"] == nil {
		return ModelCatalogEntry{}, false
	}
	if hasNegativeNumber(firstNonNil(m["input"], m["inputCost"])) || hasNegativeNumber(firstNonNil(m["output"], m["outputCost"])) {
		return ModelCatalogEntry{}, false
	}
	id := strings.TrimSpace(topKey)
	if id == "" {
		return ModelCatalogEntry{}, false
	}
	inCost := costOrZero(firstNonNil(m["inputCost"], m["input"]), 1)
	outCost := costOrZero(firstNonNil(m["outputCost"], m["output"]), 1)
	prov := strings.ToLower(strVal(m, "provider"))
	if prov == "" {
		prov = extractPrefixProvider(id)
	}
	var isEmb *bool
	if eb := boolPtr(m, "isEmbedding"); eb != nil {
		if *eb {
			isEmb = ptrBool(true)
		}
	} else if IsLikelyEmbeddingModel(id) {
		isEmb = ptrBool(true)
	}
	return ModelCatalogEntry{
		ID:                id,
		Name:              strVal(m, "name"),
		Provider:          prov,
		InputCost:         inCost,
		OutputCost:        outCost,
		CacheReadCost:     parseNonNegativeCost(firstNonNil(m["cacheReadCost"], m["cache_read"], m["cacheRead"]), 1),
		SupportsVision:    boolPtr(m, "supportsVision"),
		SupportsReasoning: boolPtr(m, "supportsReasoning"),
		IsEmbedding:       isEmb,
		ContextWindow:     parsePositiveInt(firstNonNil(m["contextWindow"], m["context"])),
		Source:            sourceLabel,
	}, true
}
