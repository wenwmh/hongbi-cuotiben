package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

var reNeedsReasoningContent = regexp.MustCompile(`(?i)^(?:deepseek-(?:reasoner|r1|v3\.2|v3-2|v4)|kimi-k2(?:\.\d+)?-thinking|kimi-k2\.5|kimi-thinking)`)

// OpenAICompletionsAdapter streams chat completions over /chat/completions.
type OpenAICompletionsAdapter struct{}

func isOfficialOpenAIHost(rawBase string) bool {
	u, err := url.Parse(strings.TrimSpace(rawBase))
	if err != nil || u.Host == "" {
		return false
	}
	return strings.TrimSuffix(strings.ToLower(u.Hostname()), ".") == "api.openai.com"
}

func (a *OpenAICompletionsAdapter) Stream(ctx context.Context, client *http.Client, req StreamRequest) (*StreamResult, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIOpenAICompletions, req.Config.BaseURL)
	endpoint := strings.TrimRight(base, "/") + "/chat/completions"

	official := isOfficialOpenAIHost(base)
	canonical := providers.StripVariantAndDateSuffix(strings.ToLower(req.Config.Model))
	needsReasoningContent := reNeedsReasoningContent.MatchString(canonical)
	detail := req.ImageDetail
	if detail == "" {
		detail = ImageDetailHigh
	}

	msgs := buildOpenAICompletionsMessages(req.SystemPrompt, req.Messages, detail, needsReasoningContent)
	payload := map[string]any{
		"model":          req.Config.Model,
		"messages":       msgs,
		"stream":         true,
		"stream_options": map[string]any{"include_usage": true},
	}
	if official {
		payload["max_completion_tokens"] = req.MaxTokens
	} else {
		payload["max_tokens"] = req.MaxTokens
	}
	if req.Thinking != "" && req.Thinking != providers.ThinkingOff {
		effort := req.Thinking
		if effort == providers.ThinkingMax && !providers.GetMaxThinkingCapability(providers.APIOpenAICompletions, capabilityBaseURL(providers.APIOpenAICompletions, base), req.Config.Model).SupportsMax {
			effort = providers.ThinkingHigh
		}
		payload["reasoning_effort"] = effort
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			tools = append(tools, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name":        t.Name,
					"description": t.Description,
					"parameters":  StripJSONSchemaMeta(t.Parameters),
				},
			})
		}
		payload["tools"] = tools
		payload["tool_choice"] = "auto"
	}
	if cacheKey := strings.TrimSpace(req.PromptCacheKey); cacheKey != "" && !needsReasoningContent {
		payload["prompt_cache_key"] = truncateRunes(cacheKey, 64)
	}

	rawBody, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	headers := map[string]string{
		"Authorization": "Bearer " + req.Config.APIKey,
	}
	resp, err := doStreamPOST(ctx, client, endpoint, headers, rawBody, req.Config.APIKey)
	if err != nil && payload["prompt_cache_key"] != nil && IsPromptCacheKeyRejected(err) && ctx.Err() == nil {
		delete(payload, "prompt_cache_key")
		if fallbackBody, merr := json.Marshal(payload); merr == nil {
			resp, err = doStreamPOST(ctx, client, endpoint, headers, fallbackBody, req.Config.APIKey)
		}
	}
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	res := &StreamResult{HTTPStatus: resp.StatusCode, StopReason: StopReasonStop}
	var textBuf strings.Builder
	var reasoningBuf strings.Builder
	type accToolCall struct {
		id   string
		name string
		args strings.Builder
	}
	toolCalls := make(map[int]*accToolCall)
	var finishReason string
	var budget streamBudget

	err = ReadSSEEvents(ctx, resp.Body, func(ev SSEEvent) error {
		return dispatchSSEJSON(ev, func(raw string) error {
			if topErr := ExtractJSONTopLevelError([]byte(raw), req.Config.APIKey); topErr != nil {
				return topErr
			}
			var chunk struct {
				Choices []struct {
					FinishReason *string `json:"finish_reason"`
					Delta        struct {
						Content          *string `json:"content"`
						ReasoningContent *string `json:"reasoning_content"`
						Reasoning        *string `json:"reasoning"`
						ToolCalls        []struct {
							Index    int    `json:"index"`
							ID       string `json:"id"`
							Function struct {
								Name      string `json:"name"`
								Arguments string `json:"arguments"`
							} `json:"function"`
						} `json:"tool_calls"`
					} `json:"delta"`
				} `json:"choices"`
				Usage *struct {
					PromptTokens        int64 `json:"prompt_tokens"`
					CompletionTokens    int64 `json:"completion_tokens"`
					TotalTokens         int64 `json:"total_tokens"`
					PromptTokensDetails *struct {
						CachedTokens int64 `json:"cached_tokens"`
					} `json:"prompt_tokens_details"`
				} `json:"usage"`
			}
			if uerr := json.Unmarshal([]byte(raw), &chunk); uerr != nil {
				return nil
			}
			if chunk.Usage != nil {
				cached := int64(0)
				if chunk.Usage.PromptTokensDetails != nil {
					cached = chunk.Usage.PromptTokensDetails.CachedTokens
				}
				res.Usage.CachedInputTokens = cached
				res.Usage.InputTokens = max(0, chunk.Usage.PromptTokens-cached)
				res.Usage.OutputTokens = chunk.Usage.CompletionTokens
				res.Usage.TotalTokens = chunk.Usage.TotalTokens
				if res.Usage.TotalTokens == 0 {
					res.Usage.TotalTokens = chunk.Usage.PromptTokens + chunk.Usage.CompletionTokens
				}
			}
			if len(chunk.Choices) > 0 {
				ch := chunk.Choices[0]
				if ch.FinishReason != nil && *ch.FinishReason != "" {
					finishReason = *ch.FinishReason
				}
				if ch.Delta.ReasoningContent != nil && *ch.Delta.ReasoningContent != "" {
					if berr := budget.addBytes(len(*ch.Delta.ReasoningContent)); berr != nil {
						return berr
					}
					reasoningBuf.WriteString(*ch.Delta.ReasoningContent)
				} else if ch.Delta.Reasoning != nil && *ch.Delta.Reasoning != "" {
					if berr := budget.addBytes(len(*ch.Delta.Reasoning)); berr != nil {
						return berr
					}
					reasoningBuf.WriteString(*ch.Delta.Reasoning)
				}
				if ch.Delta.Content != nil && *ch.Delta.Content != "" {
					if berr := budget.addBytes(len(*ch.Delta.Content)); berr != nil {
						return berr
					}
					textBuf.WriteString(*ch.Delta.Content)
				}
				for _, tc := range ch.Delta.ToolCalls {
					acc, ok := toolCalls[tc.Index]
					if !ok {
						if berr := budget.checkBlocks(len(toolCalls) + 1); berr != nil {
							return berr
						}
						acc = &accToolCall{}
						toolCalls[tc.Index] = acc
					}
					if tc.ID != "" {
						acc.id = tc.ID
					}
					if tc.Function.Name != "" {
						if berr := budget.addBytes(len(tc.Function.Name)); berr != nil {
							return berr
						}
						acc.name += tc.Function.Name
					}
					if tc.Function.Arguments != "" {
						if berr := budget.addBytes(len(tc.Function.Arguments)); berr != nil {
							return berr
						}
						acc.args.WriteString(tc.Function.Arguments)
					}
				}
			}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}

	if reasoningBuf.Len() > 0 {
		res.Blocks = append(res.Blocks, ContentBlock{Type: "thinking", Thinking: reasoningBuf.String()})
	}
	if textBuf.Len() > 0 {
		res.Blocks = append(res.Blocks, ContentBlock{Type: "text", Text: textBuf.String()})
	}
	if len(toolCalls) > 0 {
		indices := make([]int, 0, len(toolCalls))
		for idx := range toolCalls {
			indices = append(indices, idx)
		}
		sort.Ints(indices)
		for seq, idx := range indices {
			acc := toolCalls[idx]
			id := acc.id
			if id == "" {
				id = fmt.Sprintf("call_%d", seq+1)
			}
			rawArgs := strings.TrimSpace(acc.args.String())
			if rawArgs == "" {
				rawArgs = "{}"
			}
			res.Blocks = append(res.Blocks, ContentBlock{
				Type:       "tool_call",
				ToolCallID: id,
				ToolName:   acc.name,
				Arguments:  json.RawMessage(rawArgs),
			})
		}
	}

	switch finishReason {
	case "length":
		res.StopReason = StopReasonLength
	case "tool_calls", "function_call":
		res.StopReason = StopReasonToolUse
	case "":
		res.StopReason = StopReasonError
		res.HTTPStatus = 502
		res.ErrorMessage = "OpenAI 流提前中断（缺少 finish_reason）"
	default:
		if len(toolCalls) > 0 {
			res.StopReason = StopReasonToolUse
		} else {
			res.StopReason = StopReasonStop
		}
	}
	return res, nil
}

func buildOpenAICompletionsMessages(systemPrompt string, messages []Message, detail ImageDetail, needsReasoningContent bool) []map[string]any {
	out := make([]map[string]any, 0, len(messages)+1)
	if strings.TrimSpace(systemPrompt) != "" {
		// Non-official proxies often reject "developer" role; "system" is universally supported.
		out = append(out, map[string]any{"role": "system", "content": systemPrompt})
	}
	var pendingToolImgs []map[string]any
	flushToolImages := func() {
		if len(pendingToolImgs) == 0 {
			return
		}
		imgParts := make([]map[string]any, 0, len(pendingToolImgs)+1)
		imgParts = append(imgParts, map[string]any{"type": "text", "text": "Tool result image:"})
		imgParts = append(imgParts, pendingToolImgs...)
		out = append(out, map[string]any{"role": "user", "content": imgParts})
		pendingToolImgs = nil
	}
	for _, msg := range messages {
		if msg.Role != "tool_result" {
			flushToolImages()
		}
		switch msg.Role {
		case "user":
			parts := make([]map[string]any, 0, len(msg.Content))
			for _, b := range msg.Content {
				switch b.Type {
				case "text":
					parts = append(parts, map[string]any{"type": "text", "text": b.Text})
				case "image":
					mime := b.MimeType
					if mime == "" {
						mime = "image/jpeg"
					}
					parts = append(parts, map[string]any{
						"type": "image_url",
						"image_url": map[string]any{
							"url":    "data:" + mime + ";base64," + b.Data,
							"detail": string(detail),
						},
					})
				}
			}
			if len(parts) == 1 && parts[0]["type"] == "text" {
				out = append(out, map[string]any{"role": "user", "content": parts[0]["text"]})
			} else {
				out = append(out, map[string]any{"role": "user", "content": parts})
			}
		case "assistant":
			var textParts, reasonParts []string
			var tcs []map[string]any
			for _, b := range msg.Content {
				switch b.Type {
				case "text":
					textParts = append(textParts, b.Text)
				case "thinking":
					reasonParts = append(reasonParts, b.Thinking)
				case "tool_call":
					argsStr := string(b.Arguments)
					if strings.TrimSpace(argsStr) == "" {
						argsStr = "{}"
					}
					tcs = append(tcs, map[string]any{
						"id":   b.ToolCallID,
						"type": "function",
						"function": map[string]any{
							"name":      b.ToolName,
							"arguments": argsStr,
						},
					})
				}
			}
			entry := map[string]any{"role": "assistant"}
			if len(textParts) > 0 {
				entry["content"] = strings.Join(textParts, "")
			} else if len(tcs) > 0 {
				entry["content"] = nil
			} else {
				entry["content"] = ""
			}
			if len(tcs) > 0 {
				entry["tool_calls"] = tcs
			}
			if needsReasoningContent && len(reasonParts) > 0 {
				entry["reasoning_content"] = strings.Join(reasonParts, "")
			} else if needsReasoningContent {
				entry["reasoning_content"] = ""
			}
			out = append(out, entry)
		case "tool_result":
			var textParts []string
			var imgBlocks []ContentBlock
			for _, b := range msg.Content {
				if b.Type == "text" {
					textParts = append(textParts, b.Text)
				} else if b.Type == "image" {
					imgBlocks = append(imgBlocks, b)
				}
			}
			out = append(out, map[string]any{
				"role":         "tool",
				"tool_call_id": msg.ToolCallID,
				"content":      strings.Join(textParts, "\n"),
			})
			if len(imgBlocks) > 0 {
				for _, img := range imgBlocks {
					mime := img.MimeType
					if mime == "" {
						mime = "image/jpeg"
					}
					pendingToolImgs = append(pendingToolImgs, map[string]any{
						"type": "image_url",
						"image_url": map[string]any{
							"url":    "data:" + mime + ";base64," + img.Data,
							"detail": string(detail),
						},
					})
				}
			}
		}
	}
	flushToolImages()
	return out
}
