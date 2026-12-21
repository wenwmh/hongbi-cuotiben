package providers

import (
	_ "embed"
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
	"sync"
)

//go:embed embedded/max_thinking_models.json
var maxThinkingDataRaw []byte

type capModelRecord struct {
	Provider    string   `json:"p"`
	ID          string   `json:"id"`
	API         string   `json:"a"`
	BaseURL     string   `json:"u"`
	Levels      []string `json:"l"`
	CanSendMax  bool     `json:"m"`
	ExplicitOff bool     `json:"off"`
}

type capDataset struct {
	Hosts  []string         `json:"hosts"`
	Models []capModelRecord `json:"models"`
}

var (
	capOnce      sync.Once
	capHosts     map[string]struct{}
	capModels    []capModelRecord
	capLoadError error
)

func loadCapDataset() {
	capOnce.Do(func() {
		var ds capDataset
		if err := json.Unmarshal(maxThinkingDataRaw, &ds); err != nil {
			capLoadError = err
			return
		}
		capHosts = make(map[string]struct{}, len(ds.Hosts))
		for _, h := range ds.Hosts {
			capHosts[h] = struct{}{}
		}
		capModels = ds.Models
	})
}

var capFirstPartyProviders = map[string]struct{}{
	"openai": {}, "anthropic": {}, "google": {}, "deepseek": {},
	"xai": {}, "mistral": {}, "groq": {}, "moonshot": {},
	"minimax": {}, "qwen": {}, "zai": {},
}

func safeHost(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return ""
	}
	return strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
}

func safePath(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return ""
	}
	p := strings.TrimRight(u.Path, "/")
	if p == "" {
		return "/"
	}
	return p
}

func thinkingIndex(level string) int {
	for i, lv := range thinkingOrder {
		if lv == level {
			return i
		}
	}
	return -1
}

func canExplicitlyDisableThinking(m capModelRecord, api, baseURL string) bool {
	if m.ExplicitOff {
		return true
	}
	if api != APIOpenAICompletions {
		return true
	}
	host := safeHost(baseURL)
	if host == "opencode.ai" && strings.Contains(baseURL, "/inference/go/") {
		return m.ID == "deepseek-v4-pro"
	}
	switch host {
	case "api.deepseek.com", "api.cloudflare.com", "openrouter.ai", "api.z.ai", "open.bigmodel.cn":
		return true
	default:
		return false
	}
}

func getUsableThinkingLevels(m capModelRecord, api, baseURL string) []string {
	hasOff := false
	for _, lv := range m.Levels {
		if lv == ThinkingOff {
			hasOff = true
			break
		}
	}
	if !hasOff || canExplicitlyDisableThinking(m, api, baseURL) {
		out := make([]string, len(m.Levels))
		copy(out, m.Levels)
		return out
	}
	out := make([]string, 0, len(m.Levels))
	for _, lv := range m.Levels {
		if lv != ThinkingOff {
			out = append(out, lv)
		}
	}
	return out
}

func pickCatalogModel(candidates []capModelRecord, modelID, api, baseURL string) *capModelRecord {
	if len(candidates) == 0 {
		return nil
	}
	cleanedRaw := strings.ToLower(StripBracketPrefix(modelID))
	targetHost := safeHost(baseURL)
	targetPath := safePath(baseURL)

	exactID := func(m capModelRecord) bool { return strings.ToLower(strings.TrimSpace(m.ID)) == cleanedRaw }
	exactAPI := func(m capModelRecord) bool { return m.API == api }
	hostMatch := func(m capModelRecord) bool {
		mh := safeHost(m.BaseURL)
		return targetHost != "" && mh != "" && mh == targetHost
	}
	pathMatch := func(m capModelRecord) bool { return safePath(m.BaseURL) == targetPath }
	firstParty := func(m capModelRecord) bool { _, ok := capFirstPartyProviders[m.Provider]; return ok }
	notAzure := func(m capModelRecord) bool { return m.Provider != "azure" }

	predicates := []func(capModelRecord) bool{
		func(m capModelRecord) bool { return hostMatch(m) && pathMatch(m) && exactID(m) && exactAPI(m) },
		func(m capModelRecord) bool { return hostMatch(m) && pathMatch(m) && exactID(m) },
		func(m capModelRecord) bool { return hostMatch(m) && pathMatch(m) && exactAPI(m) },
		func(m capModelRecord) bool { return hostMatch(m) && pathMatch(m) },
		func(m capModelRecord) bool { return hostMatch(m) && exactID(m) && exactAPI(m) },
		func(m capModelRecord) bool { return hostMatch(m) && exactID(m) },
		func(m capModelRecord) bool { return hostMatch(m) && exactAPI(m) },
		func(m capModelRecord) bool { return hostMatch(m) },
		func(m capModelRecord) bool { return firstParty(m) && exactID(m) && exactAPI(m) },
		func(m capModelRecord) bool { return firstParty(m) && exactID(m) },
		func(m capModelRecord) bool { return firstParty(m) && exactAPI(m) },
		func(m capModelRecord) bool { return firstParty(m) },
		func(m capModelRecord) bool { return notAzure(m) && exactID(m) && exactAPI(m) },
		func(m capModelRecord) bool { return notAzure(m) && exactID(m) },
		func(m capModelRecord) bool { return exactID(m) && exactAPI(m) },
		func(m capModelRecord) bool { return exactAPI(m) },
	}
	for _, pred := range predicates {
		for i := range candidates {
			if pred(candidates[i]) {
				return &candidates[i]
			}
		}
	}
	return &candidates[0]
}

func resolveMaxThinkingModel(api, baseURL, model string) *capModelRecord {
	loadCapDataset()
	if capLoadError != nil {
		return nil
	}
	host := safeHost(baseURL)
	if host == "" {
		return nil
	}
	_, knownHost := capHosts[host]
	var candidates []capModelRecord
	for _, m := range capModels {
		if m.API != api || m.ID != model {
			continue
		}
		if knownHost && safeHost(m.BaseURL) != host {
			continue
		}
		candidates = append(candidates, m)
	}
	if len(candidates) == 0 {
		return nil
	}
	for _, c := range candidates {
		if !c.CanSendMax {
			return nil
		}
	}
	return pickCatalogModel(candidates, model, api, baseURL)
}

// GetMaxThinkingCapability matches packages/pi-grader/src/client.ts getMaxThinkingCapability().
func GetMaxThinkingCapability(api, baseURL, model string) CapabilityResult {
	m := resolveMaxThinkingModel(api, baseURL, model)
	if m == nil {
		return CapabilityResult{
			SupportsMax:     false,
			SupportedLevels: []string{},
			RestrictedTasks: []string{},
		}
	}
	levels := getUsableThinkingLevels(*m, api, baseURL)
	supportsThrough := func(capLevel string) bool {
		capIdx := thinkingIndex(capLevel)
		for _, lv := range levels {
			if idx := thinkingIndex(lv); idx >= 0 && idx <= capIdx {
				return true
			}
		}
		return false
	}
	restricted := make([]string, 0, 2)
	if !supportsThrough(ThinkingLow) {
		restricted = append(restricted, ThinkingLow)
	}
	if !supportsThrough(ThinkingMedium) {
		restricted = append(restricted, ThinkingMedium)
	}
	return CapabilityResult{
		SupportsMax:     true,
		SupportedLevels: levels,
		RestrictedTasks: restricted,
	}
}

// SupportsMaxThinking reports whether the given (api, baseURL, model) supports thinking="max".
func SupportsMaxThinking(api, baseURL, model string) bool {
	return GetMaxThinkingCapability(api, baseURL, model).SupportsMax
}

var (
	reEndpointSuffix = regexp.MustCompile(`(?i)/(?:chat/completions|responses|messages|embeddings)/?$`)
	reTrailingV1     = regexp.MustCompile(`(?i)/v1$`)
	reGoogleVersion  = regexp.MustCompile(`(?i)/v\d+(?:alpha|beta)?$`)
	reHasVersionSeg  = regexp.MustCompile(`(?i)/(?:v\d+(?:alpha|beta)?|api/v\d+|api/paas/v\d+)$`)
)

// StripProviderEndpointSuffix removes mistakenly pasted endpoint suffixes and trailing slashes.
func StripProviderEndpointSuffix(rawBaseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(rawBaseURL), "/")
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return strings.TrimRight(reEndpointSuffix.ReplaceAllString(trimmed, ""), "/")
	}
	p := strings.TrimRight(u.Path, "/")
	for reEndpointSuffix.MatchString(p) {
		p = strings.TrimRight(reEndpointSuffix.ReplaceAllString(p, ""), "/")
	}
	if p == "" {
		u.Path = ""
	} else {
		u.Path = p
	}
	return strings.TrimRight(u.String(), "/")
}

// NormalizeProviderBaseURL matches packages/pi-grader/src/client.ts normalizeProviderBaseUrl().
func NormalizeProviderBaseURL(api, rawBaseURL string) string {
	stripped := StripProviderEndpointSuffix(rawBaseURL)
	if stripped == "" {
		return ""
	}
	u, err := url.Parse(stripped)
	if err != nil || u.Host == "" {
		return stripped
	}
	host := strings.ToLower(u.Hostname())
	p := strings.TrimRight(u.Path, "/")

	switch api {
	case APIAnthropicMessages:
		p = strings.TrimRight(reTrailingV1.ReplaceAllString(p, ""), "/")
	case APIGoogleGenAI:
		if !reGoogleVersion.MatchString(p) {
			p = p + "/v1beta"
		}
	default:
		isDeepSeekRoot := host == "api.deepseek.com" || strings.HasSuffix(host, ".deepseek.com")
		if (p == "" || p == "/") && !isDeepSeekRoot {
			p = "/v1"
		}
	}

	if p == "" || p == "/" {
		u.Path = ""
	} else {
		u.Path = p
	}
	return strings.TrimRight(u.String(), "/")
}

func hasVersionSegment(baseURL string) bool {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil {
		return false
	}
	p := strings.TrimRight(u.Path, "/")
	return reHasVersionSeg.MatchString(p)
}
