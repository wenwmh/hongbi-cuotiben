package providers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

const (
	defaultDiscoveryTimeout = 12 * time.Second
	maxDiscoveryBytes       = 10 * 1024 * 1024
)

type discoveryErrCode string

const (
	discoveryErrAuth        discoveryErrCode = "auth"
	discoveryErrUnsupported discoveryErrCode = "unsupported"
	discoveryErrNetwork     discoveryErrCode = "network"
)

type discoveryError struct {
	Code    discoveryErrCode
	Status  int
	Message string
}

func (e *discoveryError) Error() string { return e.Message }

type rawDiscoveredItem struct {
	ID              string
	Name            string
	OwnedBy         string
	IsEmbeddingHint bool
}

func buildDiscoveryTargets(api, baseURL string) []string {
	switch api {
	case APIAnthropicMessages:
		return []string{NormalizeProviderBaseURL(api, baseURL) + "/v1/models"}
	case APIGoogleGenAI:
		return []string{NormalizeProviderBaseURL(api, baseURL) + "/models"}
	default:
		base := StripProviderEndpointSuffix(baseURL)
		if hasVersionSegment(base) {
			return []string{base + "/models"}
		}
		return []string{base + "/v1/models", base + "/models"}
	}
}

func applyDiscoveryHeaders(req *http.Request, api, apiKey string) {
	trimmedKey := strings.TrimSpace(apiKey)
	req.Header.Set("Accept", "application/json")
	switch api {
	case APIAnthropicMessages:
		req.Header.Set("anthropic-version", "2023-06-01")
		if trimmedKey != "" {
			req.Header.Set("x-api-key", trimmedKey)
		}
	case APIGoogleGenAI:
		if trimmedKey != "" {
			req.Header.Set("x-goog-api-key", trimmedKey)
		}
	default:
		if trimmedKey != "" {
			req.Header.Set("Authorization", "Bearer "+trimmedKey)
		}
	}
}

func parseRawModelsPayload(api string, payload any) []rawDiscoveredItem {
	var items []rawDiscoveredItem
	if api == APIGoogleGenAI {
		obj, ok := payload.(map[string]any)
		if !ok {
			return nil
		}
		models, _ := obj["models"].([]any)
		for _, raw := range models {
			m, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			rawName := strings.TrimSpace(strVal(m, "name"))
			if len(rawName) >= 7 && strings.EqualFold(rawName[:7], "models/") {
				rawName = rawName[7:]
			}
			id := strings.TrimSpace(rawName)
			if id == "" {
				continue
			}
			methods := lowerStrings(m["supportedGenerationMethods"])
			supportsGen := containsStr(methods, "generatecontent")
			supportsEmbed := containsStr(methods, "embedcontent") || containsStr(methods, "batchembedcontents")
			if len(methods) > 0 && !supportsGen && !supportsEmbed {
				continue
			}
			items = append(items, rawDiscoveredItem{
				ID:              id,
				Name:            strVal(m, "displayName"),
				OwnedBy:         "google",
				IsEmbeddingHint: supportsEmbed && !supportsGen,
			})
		}
		return items
	}

	var rawList []any
	switch v := payload.(type) {
	case []any:
		rawList = v
	case map[string]any:
		if data, ok := v["data"].([]any); ok {
			rawList = data
		} else if models, ok := v["models"].([]any); ok {
			rawList = models
		}
	}

	for _, raw := range rawList {
		if s, ok := raw.(string); ok {
			if id := strings.TrimSpace(s); id != "" {
				items = append(items, rawDiscoveredItem{ID: id})
			}
			continue
		}
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id := strVal(m, "id")
		if id == "" {
			id = strVal(m, "model")
		}
		if id == "" {
			id = strVal(m, "name")
		}
		if id == "" {
			continue
		}
		name := strVal(m, "display_name")
		if name == "" {
			if n := strVal(m, "name"); n != "" && n != id {
				name = n
			}
		}
		ownedBy := strVal(m, "owned_by")
		if ownedBy == "" {
			ownedBy = strVal(m, "provider")
		}
		items = append(items, rawDiscoveredItem{ID: id, Name: name, OwnedBy: ownedBy})
	}
	return items
}

func modelSortRank(m DiscoveredModel) int {
	if m.IsEmbedding {
		return 100
	}
	rank := 50
	if m.SupportsVision != nil && *m.SupportsVision {
		rank -= 20
	}
	if m.PriceMatched {
		rank -= 10
	}
	if m.SupportsReasoning != nil && *m.SupportsReasoning {
		rank -= 5
	}
	return rank
}

// DiscoverUpstreamModels fetches the upstream model list via an SSRF-immune pinned HTTP client
// and enriches models with pricing/vision/reasoning metadata from catalogEntries.
func DiscoverUpstreamModels(
	ctx context.Context,
	api, baseURL, apiKey string,
	target *netguard.ValidatedTarget,
	netOpts netguard.Options,
	catalogEntries []ModelCatalogEntry,
) ([]DiscoveredModel, error) {
	opts := netOpts
	if opts.Timeout <= 0 {
		opts.Timeout = defaultDiscoveryTimeout
	}
	client := netguard.NewPinnedClient(target, opts)
	defer client.CloseIdleConnections()

	targets := buildDiscoveryTargets(api, baseURL)
	var (
		lastStatus int
		payload    any
		succeeded  bool
	)

	for i, targetURL := range targets {
		hasMore := i < len(targets)-1
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			return nil, &discoveryError{Code: discoveryErrNetwork, Message: "无法连接至目标服务地址，请检查网络与地址配置"}
		}
		applyDiscoveryHeaders(req, api, apiKey)

		resp, err := client.Do(req)
		if err != nil {
			if isTimeoutError(err) {
				return nil, &discoveryError{Code: discoveryErrNetwork, Message: "获取上游模型列表超时，请稍后重试"}
			}
			var opErr *net.OpError
			if errors.As(err, &opErr) {
				return nil, &discoveryError{Code: discoveryErrNetwork, Message: "无法连接至目标服务地址，请检查网络与地址配置"}
			}
			clean := netguard.SanitizeDiagnosticText(err.Error(), apiKey)
			if clean == "" {
				clean = "无法连接至目标服务地址，请检查网络与地址配置"
			}
			return nil, &discoveryError{Code: discoveryErrNetwork, Message: clean}
		}

		lastStatus = resp.StatusCode
		if resp.StatusCode == http.StatusUnauthorized {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			return nil, &discoveryError{
				Code:    discoveryErrAuth,
				Status:  401,
				Message: "访问密钥无效或已过期，请核对后重试（HTTP 401）",
			}
		}
		if (resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed) && hasMore {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			continue
		}
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusNotFound ||
			resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusNotImplemented {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			return nil, &discoveryError{
				Code:    discoveryErrUnsupported,
				Status:  resp.StatusCode,
				Message: fmt.Sprintf("当前服务未开放模型列表查询（HTTP %d）", resp.StatusCode),
			}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			code := discoveryErrUnsupported
			if resp.StatusCode >= 500 {
				code = discoveryErrNetwork
			}
			return nil, &discoveryError{
				Code:    code,
				Status:  resp.StatusCode,
				Message: fmt.Sprintf("上游模型列表查询返回异常（HTTP %d）", resp.StatusCode),
			}
		}

		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		if strings.Contains(ct, "text/html") && hasMore {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			continue
		}

		bodyBytes, readErr := netguard.ReadBounded(resp.Body, resp.ContentLength, maxDiscoveryBytes)
		resp.Body.Close()
		if readErr != nil {
			if errors.Is(readErr, netguard.ErrResponseTooLarge) {
				return nil, &discoveryError{Code: discoveryErrUnsupported, Status: resp.StatusCode, Message: "上游模型列表响应体积超出限制"}
			}
			return nil, &discoveryError{Code: discoveryErrNetwork, Status: resp.StatusCode, Message: "读取上游模型列表失败"}
		}

		var parsed any
		if err := json.Unmarshal(bodyBytes, &parsed); err != nil {
			if hasMore {
				continue
			}
			return nil, &discoveryError{Code: discoveryErrUnsupported, Status: resp.StatusCode, Message: "上游返回的模型列表不是合法 JSON 格式"}
		}
		switch parsed.(type) {
		case map[string]any, []any:
			payload = parsed
			succeeded = true
		default:
			if hasMore {
				continue
			}
			return nil, &discoveryError{Code: discoveryErrUnsupported, Status: resp.StatusCode, Message: "上游返回的模型列表不是合法 JSON 格式"}
		}
		break
	}

	if !succeeded {
		msg := "当前服务未开放模型列表查询"
		if lastStatus > 0 {
			msg = fmt.Sprintf("当前服务未开放模型列表查询（HTTP %d）", lastStatus)
		}
		return nil, &discoveryError{Code: discoveryErrUnsupported, Status: lastStatus, Message: msg}
	}

	rawItems := parseRawModelsPayload(api, payload)
	inferredProvider := InferCatalogProviderFromURL(baseURL)
	seen := make(map[string]struct{}, len(rawItems))
	enriched := make([]DiscoveredModel, 0, len(rawItems))

	for _, item := range rawItems {
		key := strings.ToLower(item.ID)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}

		matched := MatchModelCatalogEntry(item.ID, catalogEntries, inferredProvider)
		isEmb := item.IsEmbeddingHint || (matched != nil && matched.IsEmbedding != nil && *matched.IsEmbedding) || IsLikelyEmbeddingModel(item.ID)
		name := item.Name
		if name == "" && matched != nil {
			name = matched.Name
		}

		dm := DiscoveredModel{
			ID:           item.ID,
			Name:         name,
			OwnedBy:      item.OwnedBy,
			IsEmbedding:  isEmb,
			PriceMatched: matched != nil,
		}
		if matched != nil {
			dm.SupportsVision = matched.SupportsVision
			dm.SupportsReasoning = matched.SupportsReasoning
			inCost, outCost := matched.InputCost, matched.OutputCost
			dm.InputCost = &inCost
			dm.OutputCost = &outCost
			dm.CacheReadCost = matched.CacheReadCost
			dm.PriceSource = matched.Source
		}
		enriched = append(enriched, dm)
	}

	sort.Slice(enriched, func(i, j int) bool {
		ri, rj := modelSortRank(enriched[i]), modelSortRank(enriched[j])
		if ri != rj {
			return ri < rj
		}
		return enriched[i].ID < enriched[j].ID
	})
	return enriched, nil
}
