package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

const (
	defaultProbeTimeout   = 45 * time.Second
	maxProbeResponseBytes = 4 * 1024 * 1024
)

var (
	reProbeVisionUnsupported = regexp.MustCompile(`(?i)(?:image_url|input_image|inline_data|multimodal|vision|does\s+not\s+support\s+image|not\s+support(?:ed)?\s+(?:image|vision)|unknown\s+variant\s+` + "`" + `?image_url` + "`" + `?|cannot\s+read\s+image|images?\s+(?:are|is)\s+not\s+supported|不支持图像识别)`)
	reProbeContextLimit      = regexp.MustCompile(`(?i)(?:context_length_exceeded|maximum\s+context\s+length|context\s+window|prompt\s+is\s+too\s+long|too\s+many\s+tokens|input\s+token\s+count\s+exceeds|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:context|input)\s+(?:length|limit|tokens?)|上下文长度限制)`)
	reProbeTokenBudget       = regexp.MustCompile(`(?i)(?:max_tokens|max_completion_tokens|max_output_tokens|thinking_?budget|输出 Token 或思考预算配置超出模型上限)`)
	reProbeUnsupportedParam  = regexp.MustCompile(`(?i)(?:unsupported\s+parameter|unknown\s+parameter|unrecognized\s+request\s+argument|extra\s+inputs?\s+are\s+not\s+permitted|not\s+supported\s+by\s+this\s+model|invalid\s+(?:role|parameter)|role[^\n]*developer|reasoning_effort|thinking_?config|does\s+not\s+support\s+tools|function\s+calling\s+is\s+not\s+supported|当前接口不支持的参数)`)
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
	if err := validateProbeThinkingCapability(cfg.Thinking, cfg.API, cfg.BaseURL, cfg.Model); err != nil {
		return AuxCall{}, err
	}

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
		status := extractTopLevelErrorStatus(errVal)
		return AuxCall{}, classifyProbeHTTPError(status, string(rawErrBytes), cfg.APIKey)
	}

	call, ok := parseProbeResponse(cfg, parsed)
	if !ok {
		return AuxCall{}, errBadGateway("模型连通性测试未返回有效输出，请检查模型标识与协议配置")
	}

	return call, nil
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
		maxField := "max_tokens"
		if safeHost(base) == "api.openai.com" {
			maxField = "max_completion_tokens"
		}
		payload = map[string]any{
			"model": cfg.Model,
			"messages": []map[string]any{
				{"role": "user", "content": promptText},
			},
			maxField: maxTokens,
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

func parseProbeResponse(cfg ProbeTarget, parsed map[string]any) (AuxCall, bool) {
	usage, _ := parsed["usage"].(map[string]any)
	call := AuxCall{Model: cfg.Model}
	switch cfg.API {
	case APIOpenAICompletions:
		if choices, _ := parsed["choices"].([]any); len(choices) == 0 {
			return AuxCall{}, false
		}
		details, _ := usage["prompt_tokens_details"].(map[string]any)
		call.InputTokens = int64Field(usage, "prompt_tokens")
		call.CachedInputTokens = int64Field(details, "cached_tokens")
		call.OutputTokens = int64Field(usage, "completion_tokens")
	case APIOpenAIResponses:
		_, hasOutput := parsed["output"]
		_, hasOutputText := parsed["output_text"]
		_, hasID := parsed["id"]
		if !hasOutput && !hasOutputText && !hasID {
			return AuxCall{}, false
		}
		details, _ := usage["input_tokens_details"].(map[string]any)
		call.InputTokens = int64Field(usage, "input_tokens")
		call.CachedInputTokens = int64Field(details, "cached_tokens")
		call.OutputTokens = int64Field(usage, "output_tokens")
	case APIAnthropicMessages:
		if content, _ := parsed["content"].([]any); len(content) == 0 {
			return AuxCall{}, false
		}
		// Anthropic reports cache reads and writes separately from input_tokens.
		call.CachedInputTokens = int64Field(usage, "cache_read_input_tokens")
		call.InputTokens = call.CachedInputTokens
		call.InputTokens += min(math.MaxInt64-call.InputTokens, int64Field(usage, "input_tokens"))
		call.InputTokens += min(math.MaxInt64-call.InputTokens, int64Field(usage, "cache_creation_input_tokens"))
		call.OutputTokens = int64Field(usage, "output_tokens")
	case APIGoogleGenAI:
		if candidates, _ := parsed["candidates"].([]any); len(candidates) == 0 {
			return AuxCall{}, false
		}
		metadata, _ := parsed["usageMetadata"].(map[string]any)
		call.InputTokens = int64Field(metadata, "promptTokenCount")
		call.CachedInputTokens = int64Field(metadata, "cachedContentTokenCount")
		call.OutputTokens = int64Field(metadata, "candidatesTokenCount")
		call.OutputTokens += min(math.MaxInt64-call.OutputTokens, int64Field(metadata, "thoughtsTokenCount"))
	default:
		return AuxCall{}, false
	}
	call.CallID = uuid.NewString()
	call.CachedInputTokens = min(call.CachedInputTokens, call.InputTokens)
	call.CostUsd = (float64(call.InputTokens)*cfg.InputCost + float64(call.OutputTokens)*cfg.OutputCost) / 1_000_000
	return call, true
}

func int64Field(m map[string]any, key string) int64 {
	if f, ok := toFloat(m[key]); ok && f > 0 {
		if f >= math.MaxInt64 {
			return math.MaxInt64
		}
		return int64(f)
	}
	return 0
}

func isTimeoutError(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func parseHTTPStatusCandidate(v any) int {
	switch x := v.(type) {
	case float64:
		if !math.IsNaN(x) && !math.IsInf(x, 0) && x == math.Trunc(x) && x >= 400 && x <= 599 {
			return int(x)
		}
	case int:
		if x >= 400 && x <= 599 {
			return x
		}
	case int64:
		if x >= 400 && x <= 599 {
			return int(x)
		}
	case string:
		s := strings.TrimSpace(x)
		if len(s) == 3 {
			if n, err := strconv.Atoi(s); err == nil && n >= 400 && n <= 599 {
				return n
			}
		}
		switch strings.ToUpper(s) {
		case "INVALID_ARGUMENT", "FAILED_PRECONDITION", "BAD_REQUEST":
			return http.StatusBadRequest
		case "UNAUTHENTICATED", "UNAUTHORIZED":
			return http.StatusUnauthorized
		case "PERMISSION_DENIED", "FORBIDDEN":
			return http.StatusForbidden
		case "NOT_FOUND":
			return http.StatusNotFound
		case "RESOURCE_EXHAUSTED", "RATE_LIMIT_EXCEEDED", "TOO_MANY_REQUESTS":
			return http.StatusTooManyRequests
		case "DEADLINE_EXCEEDED", "GATEWAY_TIMEOUT":
			return http.StatusGatewayTimeout
		case "UNAVAILABLE", "INTERNAL", "BAD_GATEWAY":
			return http.StatusBadGateway
		}
	}
	return 0
}

func extractTopLevelErrorStatus(errVal any) int {
	if m, ok := errVal.(map[string]any); ok {
		for _, key := range []string{"code", "status", "statusCode", "status_code"} {
			if st := parseHTTPStatusCandidate(m[key]); st != 0 {
				return st
			}
		}
		if nested, ok := m["error"].(map[string]any); ok {
			for _, key := range []string{"code", "status", "statusCode", "status_code"} {
				if st := parseHTTPStatusCandidate(nested[key]); st != 0 {
					return st
				}
			}
		}
	}
	return http.StatusBadGateway
}

func classifyProbeTransportError(err error, secretKey string) error {
	var uerr *netguard.ProviderURLError
	if errors.As(err, &uerr) {
		return errBad(uerr.Message)
	}
	if errors.Is(err, netguard.ErrRedirectBlocked) {
		return errBadGateway("连接模型接口失败：上游返回了不安全的 HTTP 重定向，已拦截")
	}
	if isTimeoutError(err) {
		return errBadGateway("模型请求超时：上游接口响应超时，请稍后重试")
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		return errBadGateway("连接模型接口失败：无法建立网络连接，请检查网络与服务地址")
	}
	clean := netguard.SanitizeDiagnosticText(err.Error(), secretKey)
	if clean == "" {
		return errBadGateway("连接模型接口失败：无法建立连接，请检查网络与服务地址")
	}
	return errBadGateway("连接模型接口失败：" + clean)
}

// classifyProbeHTTPError aligns strictly with packages/pi-grader/src/client.ts sanitizeUpstreamError:
// for ANY HTTP status >= 400, NEVER echo arbitrary raw upstream response body to callers.
func classifyProbeHTTPError(status int, snippet, secretKey string) error {
	clean := netguard.SanitizeDiagnosticText(snippet, secretKey)
	switch status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return errBadGateway(fmt.Sprintf("模型接口返回错误：鉴权失败，请检查模型 API Key 与权限（HTTP %d）", status))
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
	if status == http.StatusBadRequest || status == http.StatusUnprocessableEntity {
		switch {
		case reProbeVisionUnsupported.MatchString(clean):
			return errBadGateway(fmt.Sprintf("模型接口返回错误：当前模型不支持图像识别，请更换支持视觉的多模态模型（HTTP %d）", status))
		case reProbeContextLimit.MatchString(clean):
			return errBadGateway(fmt.Sprintf("模型接口返回错误：请求内容超出模型上下文长度限制，请减少单次页数或关闭高清模式后重试（HTTP %d）", status))
		case reProbeTokenBudget.MatchString(clean):
			return errBadGateway(fmt.Sprintf("模型接口返回错误：输出 Token 或思考预算配置超出模型上限，请调低推理深度或更换模型配置（HTTP %d）", status))
		case reProbeUnsupportedParam.MatchString(clean):
			return errBadGateway(fmt.Sprintf("模型接口返回错误：请求包含当前接口不支持的参数，请检查接口协议或关闭深度思考后重试（HTTP %d）", status))
		}
	}
	return errBadGateway(fmt.Sprintf("模型接口返回错误：请求参数被上游拒绝（HTTP %d），请检查模型与推理配置", status))
}
