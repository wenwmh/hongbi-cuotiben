package agent

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

// ProviderError represents a sanitized, classified upstream LLM request failure.
type ProviderError struct {
	Message     string
	Status      int
	Category    string // "auth" | "rate_limit" | "timeout" | "network_connect" | "upstream_or_parse"
	Truncated   bool
	LocalConfig bool
	RawDetail   string
}

func (e *ProviderError) Error() string { return e.Message }

// IsOutputTruncatedError reports whether err indicates the model hit max output tokens.
func IsOutputTruncatedError(err error) bool {
	if err == nil {
		return false
	}
	var pe *ProviderError
	if errors.As(err, &pe) && pe.Truncated {
		return true
	}
	msg := err.Error()
	return reOutputTruncated.MatchString(msg)
}

var (
	reOutputTruncated   = regexp.MustCompile(`(?i)输出达到.*Token.*上限被截断|stopReason.*length|\bMAX_TOKENS\b`)
	reHTTPStatusCode    = regexp.MustCompile(`\bHTTP\s+([45]\d{2})\b|\bstatus(?:\s+code)?\s*[:=]?\s*([45]\d{2})\b`)
	reVisionUnsupported = regexp.MustCompile(`(?i)(?:image_url|input_image|inline_data|multimodal|vision|does\s+not\s+support\s+image|not\s+support(?:ed)?\s+(?:image|vision)|cannot\s+read\s+image|images?\s+(?:are|is)\s+not\s+supported|不支持图像识别)`)
	reContextExceeded   = regexp.MustCompile(`(?i)(?:context_length_exceeded|maximum\s+context\s+length|context\s+window|prompt\s+is\s+too\s+long|too\s+many\s+tokens|input\s+token\s+count\s+exceeds|上下文长度限制)`)
	reMaxTokensErr      = regexp.MustCompile(`(?i)(?:max_tokens|max_completion_tokens|max_output_tokens|thinking_?budget|输出 Token 或思考预算配置超出模型上限)`)
	reUnsupportedParam  = regexp.MustCompile(`(?i)(?:unsupported\s+parameter|unknown\s+parameter|unrecognized\s+request\s+argument|extra\s+inputs?\s+are\s+not\s+permitted|not\s+supported\s+by\s+this\s+model|invalid\s+(?:role|parameter)|role[^\n]*developer|reasoning_effort|thinking_?config|prompt_cache_key|does\s+not\s+support\s+tools|function\s+calling\s+is\s+not\s+supported)`)
	reTransientStream   = regexp.MustCompile(`(?i)(?:stream\s+error|INTERNAL_ERROR|REFUSED_STREAM|ENHANCE_YOUR_CALM|GOAWAY|unexpected\s+EOF|connection\s+reset\s+by\s+peer|broken\s+pipe|流提前中断|响应超时|请求超时|触发限流|服务异常)`)
	reHTMLPage          = regexp.MustCompile(`(?i)<!doctype\s+html|<html[\s>]`)
	reMaxTokensOverflow = regexp.MustCompile(`(?i)(?:exceed|limit|greater|less|range|invalid|too\s+large|must\s+be|<=|between|maximum|upper|at\s+most|out\s+of)`)
	reLimitPatterns     = []*regexp.Regexp{
		regexp.MustCompile(`\[\s*\d+\s*,\s*(\d+)\s*\]`),
		regexp.MustCompile(`<=\s*(\d+)`),
		regexp.MustCompile(`(?i)(?:max(?:imum)?|limit|at\s+most|exceeds?)(?:\s+(?:is|of|allowed|value))?\s*[:=]?\s*(\d+)`),
	}
	rePreTLSDisconnect = regexp.MustCompile(`(?i)before\s+secure\s+tls\s+connection\s+was\s+established|tls\s+handshake\s+timeout`)
	reNonRetryableMsg  = regexp.MustCompile(`(?i)禁止跨源|禁止访问内网|禁止访问非公网|无效的模型地址|模型地址协议或格式不安全|context\s+canceled|context\s+deadline\s+exceeded`)
	reKnownTextOnly    = regexp.MustCompile(`(?i)^(?:deepseek-(?:chat|coder|reasoner|r1|v3(?:\.\d+)?)|qwen-?2\.5-?(?:coder|math)|o1-mini)`)
)

func isNonThinkingGoogleModel(modelID string) bool {
	id := strings.ToLower(strings.TrimSpace(modelID))
	if strings.HasPrefix(id, "gemini-1.5") || strings.HasPrefix(id, "gemini-2.0-flash-lite") {
		return true
	}
	return strings.HasPrefix(id, "gemini-2.0-flash") && !strings.HasPrefix(id, "gemini-2.0-flash-thinking")
}

// SanitizeUpstreamError redacts credentials and returns a safe, fixed-summary Chinese error
// for known HTTP 4xx/5xx statuses so raw upstream bodies never leak to callers or DB.
func SanitizeUpstreamError(raw, secretKey string, knownStatus int) *ProviderError {
	pre := netguard.SanitizeDiagnosticText(raw, secretKey)
	status := knownStatus
	if status == 0 {
		if m := reHTTPStatusCode.FindStringSubmatch(pre); len(m) >= 3 {
			codeStr := m[1]
			if codeStr == "" {
				codeStr = m[2]
			}
			if n, err := strconv.Atoi(codeStr); err == nil {
				status = n
			}
		}
	}

	switch {
	case status == 401 || status == 403:
		return &ProviderError{Status: status, Category: "auth", Message: fmt.Sprintf("鉴权失败，请检查模型 API Key 与权限（HTTP %d）", status)}
	case status == 404:
		return &ProviderError{Status: status, Category: "upstream_or_parse", Message: "模型或接口路径不存在，请检查 Base URL 与模型 ID（HTTP 404）"}
	case status == 408 || status == 504:
		return &ProviderError{Status: status, Category: "timeout", Message: fmt.Sprintf("上游模型接口响应超时（HTTP %d），请稍后重试", status)}
	case status == 429:
		return &ProviderError{Status: status, Category: "rate_limit", Message: "上游接口触发限流（HTTP 429），请稍后重试"}
	case status >= 500:
		return &ProviderError{Status: status, Category: "upstream_or_parse", Message: fmt.Sprintf("上游模型服务异常（HTTP %d）", status)}
	case status == 400 || status == 422:
		if reVisionUnsupported.MatchString(pre) {
			return &ProviderError{Status: status, Category: "upstream_or_parse", Message: fmt.Sprintf("当前模型不支持图像识别，请更换支持视觉的多模态模型（HTTP %d）", status)}
		}
		if reContextExceeded.MatchString(pre) {
			return &ProviderError{Status: status, Category: "upstream_or_parse", Message: fmt.Sprintf("请求内容超出模型上下文长度限制，请减少单次页数或关闭高清模式后重试（HTTP %d）", status)}
		}
		if reMaxTokensErr.MatchString(pre) {
			return &ProviderError{Status: status, Category: "upstream_or_parse", Message: fmt.Sprintf("输出 Token 或思考预算配置超出模型上限，请调低推理深度或更换模型配置（HTTP %d）", status), RawDetail: pre}
		}
		if reUnsupportedParam.MatchString(pre) {
			return &ProviderError{Status: status, Category: "upstream_or_parse", Message: fmt.Sprintf("请求包含当前接口不支持的参数，请检查接口协议或关闭深度思考后重试（HTTP %d）", status)}
		}
		return &ProviderError{Status: status, Category: "upstream_or_parse", Message: fmt.Sprintf("请求参数被上游拒绝（HTTP %d），请检查模型与推理配置", status), RawDetail: pre}
	case status >= 400:
		return &ProviderError{Status: status, Category: "upstream_or_parse", Message: fmt.Sprintf("请求参数被上游拒绝（HTTP %d），请检查模型与推理配置", status)}
	}

	if pre == "" || reHTMLPage.MatchString(pre) {
		return &ProviderError{Status: status, Category: "upstream_or_parse", Message: "上游模型请求失败"}
	}
	runes := []rune(pre)
	if len(runes) > 400 {
		pre = string(runes[:400]) + "…"
	}
	cat := "upstream_or_parse"
	lower := strings.ToLower(pre)
	switch {
	case strings.Contains(lower, "timeout") || strings.Contains(lower, "deadline"):
		cat = "timeout"
	case strings.Contains(lower, "dial ") || strings.Contains(lower, "connection refused") || strings.Contains(lower, "no such host") || strings.Contains(lower, "tls"):
		cat = "network_connect"
	}
	return &ProviderError{Status: status, Category: cat, Message: pre}
}

// ClassifyTransportError converts low-level network/DNS/TLS/redirect/guard errors into a
// fixed-summary Chinese *ProviderError so raw internal URLs, IPs, ports, or secrets never leak.
func ClassifyTransportError(err error, secretKey string) *ProviderError {
	if err == nil {
		return nil
	}
	var pe *ProviderError
	if errors.As(err, &pe) {
		return pe
	}
	var uerr *netguard.ProviderURLError
	if errors.As(err, &uerr) {
		if errors.Is(err, netguard.ErrDNSTimeout) {
			return &ProviderError{Status: 504, Category: "timeout", Message: uerr.Message}
		}
		if errors.Is(err, netguard.ErrDNSLookupFailed) {
			return &ProviderError{Status: 502, Category: "network_connect", Message: uerr.Message}
		}
		return &ProviderError{Status: 400, Category: "network_connect", Message: uerr.Message, LocalConfig: true}
	}
	if errors.Is(err, netguard.ErrRedirectBlocked) {
		return &ProviderError{Status: 502, Category: "network_connect", Message: "连接模型接口失败：上游返回了不安全的 HTTP 重定向，已拦截"}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &ProviderError{Status: 504, Category: "timeout", Message: "模型请求超时：上游接口响应超时，请稍后重试"}
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return &ProviderError{Status: 504, Category: "timeout", Message: "模型请求超时：上游接口响应超时，请稍后重试"}
	}
	return &ProviderError{
		Status:   502,
		Category: "network_connect",
		Message:  "连接模型接口失败：无法建立网络连接，请检查网络与服务地址",
	}
}

// ExtractJSONTopLevelError detects HTTP 200 JSON responses carrying a top-level {"error": ...} field.
func ExtractJSONTopLevelError(raw []byte, secretKey string) *ProviderError {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
		return nil
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
		return nil
	}
	errVal, ok := obj["error"]
	if !ok || errVal == nil || errVal == false || errVal == "" {
		return nil
	}
	var status int
	var detail string
	switch e := errVal.(type) {
	case map[string]any:
		for _, k := range []string{"code", "status", "statusCode", "status_code", "type"} {
			if code, ok := asHTTPStatus(e[k]); ok {
				status = code
				break
			}
		}
		var parts []string
		for _, k := range []string{"status", "type", "code", "message"} {
			if v, exists := e[k]; exists && v != nil {
				switch s := v.(type) {
				case string:
					if s != "" {
						parts = append(parts, s)
					}
				case float64:
					parts = append(parts, strconv.FormatInt(int64(s), 10))
				}
			}
		}
		if len(parts) > 0 {
			detail = strings.Join(parts, ": ")
		} else {
			b, _ := json.Marshal(e)
			detail = string(b)
		}
	default:
		detail = fmt.Sprint(errVal)
	}
	if status == 0 {
		status = 502
	}
	pe := SanitizeUpstreamError(detail, secretKey, status)
	pe.RawDetail = detail
	return pe
}

func asHTTPStatus(v any) (int, bool) {
	switch x := v.(type) {
	case float64:
		n := int(x)
		if float64(n) == x && n >= 400 && n < 600 {
			return n, true
		}
	case int:
		if x >= 400 && x < 600 {
			return x, true
		}
	case string:
		s := strings.TrimSpace(x)
		if len(s) == 3 {
			if n, err := strconv.Atoi(s); err == nil && n >= 400 && n < 600 {
				return n, true
			}
		}
		switch strings.ToUpper(s) {
		case "INVALID_ARGUMENT", "FAILED_PRECONDITION", "BAD_REQUEST", "INVALID_REQUEST_ERROR":
			return 400, true
		case "UNAUTHENTICATED", "UNAUTHORIZED", "AUTHENTICATION_ERROR", "INVALID_API_KEY":
			return 401, true
		case "PERMISSION_DENIED", "FORBIDDEN", "PERMISSION_ERROR":
			return 403, true
		case "NOT_FOUND", "NOT_FOUND_ERROR", "MODEL_NOT_FOUND":
			return 404, true
		case "RESOURCE_EXHAUSTED", "RATE_LIMIT_EXCEEDED", "TOO_MANY_REQUESTS", "INSUFFICIENT_QUOTA", "RATE_LIMIT_ERROR", "OVERLOADED_ERROR":
			return 429, true
		case "DEADLINE_EXCEEDED", "GATEWAY_TIMEOUT", "TIMEOUT", "REQUEST_TIMEOUT":
			return 504, true
		case "UNAVAILABLE", "INTERNAL", "INTERNAL_ERROR", "BAD_GATEWAY", "API_ERROR", "SERVER_ERROR":
			return 502, true
		}
	}
	return 0, false
}

// ExtractMaxTokensOverflowBudget extracts a lower retry token budget from HTTP 400 overflow errors.
func ExtractMaxTokensOverflowBudget(rawError string, status, currentBudget int) (int, bool) {
	if status != 400 || rawError == "" || currentBudget <= 1024 {
		return 0, false
	}
	mentions := (reMaxTokensErr.MatchString(rawError) && reMaxTokensOverflow.MatchString(rawError)) ||
		strings.Contains(rawError, "输出 Token")
	if !mentions {
		return 0, false
	}
	for _, re := range reLimitPatterns {
		if m := re.FindStringSubmatch(rawError); len(m) >= 2 {
			if hinted, err := strconv.Atoi(m[1]); err == nil && hinted >= 256 && hinted < currentBudget {
				return hinted, true
			}
		}
	}
	switch {
	case currentBudget > 8192:
		return 8192, true
	case currentBudget > 4096:
		return 4096, true
	case currentBudget > 2048:
		return 2048, true
	default:
		return 0, false
	}
}

// IsRetryablePreConnectError returns true ONLY when err proves the HTTP request was never sent
// (DNS lookup failure, TCP dial refused/unreachable, or pre-TLS handshake disconnect).
func IsRetryablePreConnectError(ctx context.Context, err error) bool {
	if err == nil || ctx.Err() != nil {
		return false
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var pe *ProviderError
	if errors.As(err, &pe) {
		return false
	}
	if errors.Is(err, netguard.ErrDNSLookupFailed) {
		return true
	}
	var urlGuardErr *netguard.ProviderURLError
	if errors.As(err, &urlGuardErr) {
		return false
	}
	var certErr x509.UnknownAuthorityError
	var hostErr x509.HostnameError
	var certInvalidErr x509.CertificateInvalidError
	if errors.As(err, &certErr) || errors.As(err, &hostErr) || errors.As(err, &certInvalidErr) {
		return false
	}
	if reNonRetryableMsg.MatchString(err.Error()) {
		return false
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return true
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" {
		if errors.Is(opErr.Err, syscall.ECONNREFUSED) ||
			errors.Is(opErr.Err, syscall.ENETUNREACH) ||
			errors.Is(opErr.Err, syscall.EHOSTUNREACH) ||
			opErr.Timeout() {
			return true
		}
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) && rePreTLSDisconnect.MatchString(urlErr.Error()) {
		return true
	}
	return rePreTLSDisconnect.MatchString(err.Error())
}

// DoPreConnectRetry retries fn up to maxRetries times ONLY for provably pre-connect errors.
func DoPreConnectRetry[T any](ctx context.Context, maxRetries int, baseDelay time.Duration, fn func() (T, error)) (T, error) {
	if maxRetries < 0 {
		maxRetries = 0
	}
	if maxRetries > 3 {
		maxRetries = 3
	}
	if baseDelay <= 0 {
		baseDelay = time.Duration(DefaultPreConnectBaseDelayMs) * time.Millisecond
	}
	var zero T
	for attempt := 0; ; attempt++ {
		res, err := fn()
		if err == nil {
			return res, nil
		}
		if attempt >= maxRetries || !IsRetryablePreConnectError(ctx, err) {
			return zero, err
		}
		delay := baseDelay << attempt
		t := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			t.Stop()
			return zero, ctx.Err()
		case <-t.C:
		}
	}
}

// IsPromptCacheKeyRejected reports whether an upstream 400/422 error rejected prompt_cache_key.
func IsPromptCacheKeyRejected(err error) bool {
	if err == nil {
		return false
	}
	var pe *ProviderError
	if !errors.As(err, &pe) || (pe.Status != 400 && pe.Status != 422) {
		return false
	}
	combined := strings.ToLower(pe.RawDetail + " " + pe.Message)
	return strings.Contains(combined, "prompt_cache_key") || strings.Contains(combined, "extra inputs") || strings.Contains(combined, "unknown parameter") || strings.Contains(combined, "unrecognized request argument")
}

// IsTransientError reports whether err is a transient network, stream-reset, timeout, 429, or 5xx failure
// suitable for automatic per-turn or River worker backoff retry.
func IsTransientError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) {
		return false
	}
	var pe *ProviderError
	if errors.As(err, &pe) {
		if pe.LocalConfig || pe.Truncated {
			return false
		}
		if pe.Status == 401 || pe.Status == 403 || pe.Status == 404 || pe.Status == 400 || pe.Status == 422 {
			return false
		}
		if pe.Status == 408 || pe.Status == 425 || pe.Status == 429 || pe.Status >= 500 {
			return true
		}
		if pe.Category == "timeout" || pe.Category == "rate_limit" || pe.Category == "network_connect" {
			return true
		}
		return reTransientStream.MatchString(pe.RawDetail) || reTransientStream.MatchString(pe.Message)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	return reTransientStream.MatchString(err.Error())
}
