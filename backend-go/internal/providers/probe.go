package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

const (
	defaultProbeTimeout   = 45 * time.Second
	maxProbeResponseBytes = 4 * 1024 * 1024
)

// ProbeTarget holds the resolved provider configuration required to execute a connectivity test.
type ProbeTarget struct {
	API        string
	BaseURL    string
	Model      string
	Thinking   string
	APIKey     string
	InputCost  float64
	OutputCost float64
	Admin      bool
}

// ProbeProvider executes a minimal SSRF-safe request against the provider's configured protocol
// and returns an AuxCall usage summary on success.
func ProbeProvider(
	ctx context.Context,
	cfg ProbeTarget,
	netOpts netguard.Options,
) (AuxCall, error) {
	opts := netOpts
	opts.AllowPrivate = cfg.Admin
	if opts.Timeout <= 0 {
		opts.Timeout = defaultProbeTimeout
	}

	target, err := netguard.CheckProviderURL(ctx, cfg.BaseURL, opts)
	if err != nil {
		var uerr *netguard.ProviderURLError
		if errors.As(err, &uerr) {
			return AuxCall{}, errBad(uerr.Message)
		}
		return AuxCall{}, errBad("AI 引擎服务地址不可用或不符合网络安全规则")
	}

	endpoint, headers, payload, err := buildProbeRequest(cfg)
	if err != nil {
		return AuxCall{}, err
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return AuxCall{}, errBadGateway("构造连通性测试请求失败")
	}

	client := netguard.NewPinnedClient(target, opts)
	defer client.CloseIdleConnections()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return AuxCall{}, errBad("AI 引擎服务地址格式无效")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	resp, err := client.Do(req)
	if err != nil {
		return AuxCall{}, classifyProbeTransportError(err, cfg.APIKey)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := netguard.ReadErrorSnippet(resp.Body, netguard.DefaultErrorBodyLimit)
		return AuxCall{}, classifyProbeHTTPError(resp.StatusCode, snippet, cfg.APIKey)
	}

	rawResp, err := netguard.ReadBounded(resp.Body, resp.ContentLength, maxProbeResponseBytes)
	if err != nil {
		if errors.Is(err, netguard.ErrResponseTooLarge) {
			return AuxCall{}, errBadGateway("模型接口返回体超出安全大小上限")
		}
		return AuxCall{}, errBadGateway("读取模型接口响应失败")
	}

	var parsed map[string]any
	if err := json.Unmarshal(rawResp, &parsed); err != nil {
		return AuxCall{}, errBadGateway("模型接口返回了非 JSON 响应，请检查接口地址与协议")
	}

	if errVal, hasErr := parsed["error"]; hasErr && errVal != nil && errVal != false && errVal != "" {
		rawErrBytes, _ := json.Marshal(errVal)
		return AuxCall{}, classifyProbeHTTPError(http.StatusBadGateway, string(rawErrBytes), cfg.APIKey)
	}

	inTok, outTok, ok := parseProbeResponse(cfg.API, parsed)
	if !ok {
		return AuxCall{}, errBadGateway("模型连通性测试未返回有效输出，请检查模型标识与协议配置")
	}

	costUsd := (float64(inTok)*cfg.InputCost + float64(outTok)*cfg.OutputCost) / 1_000_000.0
	return AuxCall{
		CallID:       uuid.NewString(),
		InputTokens:  inTok,
		OutputTokens: outTok,
		CostUsd:      costUsd,
	}, nil
}

func buildProbeRequest(cfg ProbeTarget) (endpoint string, headers map[string]string, payload map[string]any, err error) {
	base := NormalizeProviderBaseURL(cfg.API, cfg.BaseURL)
	maxTokens := 64
	if cfg.Thinking != "" && cfg.Thinking != ThinkingOff {
		maxTokens = 1024
	}
	promptText := `Connectivity test: reply with JSON {"ok": true} only.`

	headers = map[string]string{
		"Content-Type": "application/json",
		"Accept":       "application/json",
	}

	switch cfg.API {
	case APIOpenAICompletions:
		endpoint = base + "/chat/completions"
		headers["Authorization"] = "Bearer " + cfg.APIKey
		payload = map[string]any{
			"model": cfg.Model,
			"messages": []map[string]any{
				{"role": "user", "content": promptText},
			},
			"max_tokens": maxTokens,
		}
	case APIOpenAIResponses:
		endpoint = base + "/responses"
		headers["Authorization"] = "Bearer " + cfg.APIKey
		payload = map[string]any{
			"model":             cfg.Model,
			"input":             promptText,
			"max_output_tokens": maxTokens,
		}
	case APIAnthropicMessages:
		endpoint = base + "/v1/messages"
		headers["x-api-key"] = cfg.APIKey
		headers["anthropic-version"] = "2023-06-01"
		payload = map[string]any{
			"model":      cfg.Model,
			"max_tokens": maxTokens,
			"messages": []map[string]any{
				{"role": "user", "content": promptText},
			},
		}
	case APIGoogleGenAI:
		endpoint = base + "/models/" + url.PathEscape(cfg.Model) + ":generateContent"
		headers["x-goog-api-key"] = cfg.APIKey
		payload = map[string]any{
			"contents": []map[string]any{
				{"role": "user", "parts": []map[string]any{{"text": promptText}}},
			},
			"generationConfig": map[string]any{
				"maxOutputTokens": maxTokens,
			},
		}
	default:
		return "", nil, nil, errBad("不支持的模型接口协议")
	}
	return endpoint, headers, payload, nil
}

func parseProbeResponse(api string, parsed map[string]any) (inTok, outTok int64, ok bool) {
	switch api {
	case APIOpenAICompletions:
		choices, hasChoices := parsed["choices"].([]any)
		if !hasChoices || len(choices) == 0 {
			return 0, 0, false
		}
		if usage, uok := parsed["usage"].(map[string]any); uok {
			inTok = int64Field(usage, "prompt_tokens")
			outTok = int64Field(usage, "completion_tokens")
		}
		return inTok, outTok, true

	case APIOpenAIResponses:
		_, hasOutput := parsed["output"]
		_, hasOutputText := parsed["output_text"]
		_, hasID := parsed["id"]
		if !hasOutput && !hasOutputText && !hasID {
			return 0, 0, false
		}
		if usage, uok := parsed["usage"].(map[string]any); uok {
			inTok = int64Field(usage, "input_tokens")
			outTok = int64Field(usage, "output_tokens")
		}
		return inTok, outTok, true

	case APIAnthropicMessages:
		content, hasContent := parsed["content"].([]any)
		if !hasContent || len(content) == 0 {
			return 0, 0, false
		}
		if usage, uok := parsed["usage"].(map[string]any); uok {
			inTok = int64Field(usage, "input_tokens")
			outTok = int64Field(usage, "output_tokens")
		}
		return inTok, outTok, true

	case APIGoogleGenAI:
		candidates, hasCand := parsed["candidates"].([]any)
		if !hasCand || len(candidates) == 0 {
			return 0, 0, false
		}
		if usage, uok := parsed["usageMetadata"].(map[string]any); uok {
			inTok = int64Field(usage, "promptTokenCount")
			outTok = int64Field(usage, "candidatesTokenCount")
		}
		return inTok, outTok, true

	default:
		return 0, 0, false
	}
}

func int64Field(m map[string]any, key string) int64 {
	if f, ok := toFloat(m[key]); ok && f > 0 {
		return int64(f)
	}
	return 0
}

func classifyProbeTransportError(err error, secretKey string) error {
	var uerr *netguard.ProviderURLError
	if errors.As(err, &uerr) {
		return errBad(uerr.Message)
	}
	if errors.Is(err, netguard.ErrRedirectBlocked) {
		return errBadGateway("连接模型接口失败：上游返回了不安全的 HTTP 重定向，已拦截")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return errBadGateway("模型请求超时：上游接口响应超时，请稍后重试")
	}
	clean := netguard.SanitizeDiagnosticText(err.Error(), secretKey)
	if clean == "" {
		return errBadGateway("连接模型接口失败：无法建立连接，请检查网络与服务地址")
	}
	return errBadGateway("连接模型接口失败：" + clean)
}

func classifyProbeHTTPError(status int, snippet, secretKey string) error {
	clean := netguard.SanitizeDiagnosticText(snippet, secretKey)
	switch status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return errBadGateway(fmt.Sprintf("模型接口返回错误：鉴权失败或权限不足，请检查 API Key（HTTP %d）", status))
	case http.StatusNotFound:
		return errBadGateway("模型接口返回错误：模型或接口路径不存在，请检查 Base URL 与模型 ID（HTTP 404）")
	case http.StatusRequestTimeout, http.StatusGatewayTimeout:
		return errBadGateway(fmt.Sprintf("模型请求超时：上游模型接口响应超时（HTTP %d），请稍后重试", status))
	case http.StatusTooManyRequests:
		return errRateLimit("模型接口返回错误：上游接口触发限流（HTTP 429），请稍后重试")
	}
	if status >= 500 {
		return errBadGateway(fmt.Sprintf("模型接口返回错误：上游模型服务异常（HTTP %d）", status))
	}
	if clean == "" || strings.Contains(strings.ToLower(clean), "<html") || strings.Contains(strings.ToLower(clean), "<!doctype") {
		return errBadGateway(fmt.Sprintf("模型接口返回错误：请求参数被上游拒绝（HTTP %d），请检查模型与推理配置", status))
	}
	runes := []rune(clean)
	if len(runes) > 300 {
		clean = string(runes[:300]) + "…"
	}
	return errBadGateway(fmt.Sprintf("模型接口返回错误（HTTP %d）：%s", status, clean))
}
