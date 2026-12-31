package agent

import (
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

var defaultInfraBlockedPorts = []uint16{5432, 6379, 8010, 8082, 8083}

// DefaultInfraNetguardOptions constructs unified SSRF netguard options blocking
// PostgreSQL, Redis, py-tools, local API ports, serverPort, and pyToolsURL origin/port.
func DefaultInfraNetguardOptions(pyToolsURL string, serverPort int) netguard.Options {
	ports := append([]uint16(nil), defaultInfraBlockedPorts...)
	addPort := func(p int) {
		if p <= 0 || p > 65535 {
			return
		}
		u16 := uint16(p)
		if !slices.Contains(ports, u16) {
			ports = append(ports, u16)
		}
	}
	addPort(serverPort)
	var origins []string
	if raw := strings.TrimSpace(pyToolsURL); raw != "" {
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			if orig := netguard.CanonicalOrigin(u); orig != "" {
				origins = append(origins, orig)
			}
			if rawPort := u.Port(); rawPort != "" {
				if p, perr := strconv.Atoi(rawPort); perr == nil {
					addPort(p)
				}
			}
		}
	}
	return netguard.Options{
		BlockedPorts:   ports,
		BlockedOrigins: origins,
	}
}

func ensureDefaultBlockedPorts(opts netguard.Options) netguard.Options {
	if len(opts.BlockedPorts) == 0 {
		opts.BlockedPorts = append([]uint16(nil), defaultInfraBlockedPorts...)
	}
	return opts
}

var thinkingOrderList = []string{
	providers.ThinkingOff,
	providers.ThinkingMinimal,
	providers.ThinkingLow,
	providers.ThinkingMedium,
	providers.ThinkingHigh,
	providers.ThinkingXHigh,
	providers.ThinkingMax,
}

func thinkingRank(level string) int {
	for i, lv := range thinkingOrderList {
		if lv == level {
			return i
		}
	}
	return -1
}

func capabilityBaseURL(api, baseURL string) string {
	norm := providers.NormalizeProviderBaseURL(api, baseURL)
	if norm != "" {
		return norm
	}
	switch api {
	case providers.APIAnthropicMessages:
		return "https://api.anthropic.com"
	case providers.APIOpenAIResponses, providers.APIOpenAICompletions:
		return "https://api.openai.com/v1"
	case providers.APIGoogleGenAI:
		return "https://generativelanguage.googleapis.com/v1beta"
	default:
		return ""
	}
}

var reFrontierXHighModel = regexp.MustCompile(`(?i)(?:^|/)(?:gpt-(?:5\.[2-9]|6(?:\.\d+)?)|o[34](?:-pro)?|gemini-(?:3|4)|claude-(?:opus|sonnet|fable)-(?:4[.-][7-9]|[5-9]))`)

func isKnownModelInCatalog(cfg ModelConfig) bool {
	base := capabilityBaseURL(cfg.API, cfg.BaseURL)
	if providers.GetMaxThinkingCapability(cfg.API, base, cfg.Model).SupportsMax {
		return true
	}
	if reFrontierXHighModel.MatchString(strings.TrimSpace(cfg.Model)) {
		return true
	}
	entries := providers.BuildBuiltinCatalogEntries()
	pref := providers.InferCatalogProviderFromURL(base)
	return providers.MatchModelCatalogEntry(cfg.Model, entries, pref) != nil
}

// ResolveThinkingLevel applies an optional minimum reasoning floor (only when reasoning is enabled on cfg)
// followed by ClampThinkingLevel's maximum cap and catalog checks.
func ResolveThinkingLevel(cfg ModelConfig, minLevel, capLevel string) (string, error) {
	effCfg := cfg
	configured := strings.TrimSpace(cfg.Thinking)
	if minLevel != "" && configured != "" && configured != providers.ThinkingOff && configured != providers.ThinkingMax {
		minIdx := thinkingRank(minLevel)
		cfgIdx := thinkingRank(configured)
		if minIdx >= 0 && cfgIdx >= 0 && cfgIdx < minIdx {
			effCfg.Thinking = minLevel
		}
	}
	return ClampThinkingLevel(effCfg, capLevel)
}

// ClampThinkingLevel downward-clamps configured thinking to cap, respecting max capability rules
// and clamping xhigh -> high for unknown models outside the built-in catalog.
func ClampThinkingLevel(cfg ModelConfig, capLevel string) (string, error) {
	configured := strings.TrimSpace(cfg.Thinking)
	if configured == "" {
		configured = providers.ThinkingOff
	}
	base := capabilityBaseURL(cfg.API, cfg.BaseURL)
	if configured == providers.ThinkingMax {
		capRes := providers.GetMaxThinkingCapability(cfg.API, base, cfg.Model)
		if !capRes.SupportsMax {
			return "", &ProviderError{
				Status:      400,
				Category:    "upstream_or_parse",
				Message:     providers.MaxThinkingUnavailableMsg,
				LocalConfig: true,
			}
		}
		capIdx := thinkingRank(capLevel)
		if capLevel != "" && capIdx >= 0 && capIdx < thinkingRank(configured) {
			best := ""
			for _, lv := range capRes.SupportedLevels {
				if idx := thinkingRank(lv); idx >= 0 && idx <= capIdx {
					if best == "" || idx > thinkingRank(best) {
						best = lv
					}
				}
			}
			if best == "" {
				return "", &ProviderError{
					Status:      400,
					Category:    "upstream_or_parse",
					Message:     "当前引擎没有符合此任务推理上限的档位，已停止请求。请改用支持该档位的模型。",
					LocalConfig: true,
				}
			}
			return best, nil
		}
		return configured, nil
	}

	effective := configured
	if capLevel != "" {
		capIdx := thinkingRank(capLevel)
		cfgIdx := thinkingRank(configured)
		if capIdx >= 0 && (cfgIdx < 0 || cfgIdx > capIdx) {
			effective = capLevel
		}
	}
	if effective == providers.ThinkingXHigh && !isKnownModelInCatalog(cfg) {
		return providers.ThinkingHigh, nil
	}
	return effective, nil
}
