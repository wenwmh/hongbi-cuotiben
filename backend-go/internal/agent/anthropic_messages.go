package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

var reClaudeAdaptive = regexp.MustCompile(`(?i)^claude-(?:opus|sonnet|haiku|fable)-(?:4[.-](?:6|7|8|9)|[5-9])`)

// AnthropicMessagesAdapter streams Anthropic Messages API (/v1/messages) with thinking budget
// or adaptive thinking, cache_control, multimodal image blocks, and tool_use/tool_result loops.
type AnthropicMessagesAdapter struct{}

func (a *AnthropicMessagesAdapter) Stream(ctx context.Context, client *http.Client, req StreamRequest) (*StreamResult, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIAnthropicMessages, req.Config.BaseURL)
	endpoint := strings.TrimRight(base, "/") + "/v1/messages"

	canonical := providers.StripVariantAndDateSuffix(strings.ToLower(req.Config.Model))
	capRes := providers.GetMaxThinkingCapability(providers.APIAnthropicMessages, capabilityBaseURL(providers.APIAnthropicMessages, base), req.Config.Model)
	useAdaptive := capRes.SupportsMax || reClaudeAdaptive.MatchString(canonical)

	maxTokens := req.MaxTokens
	payload := map[string]any{
		"model":      req.Config.Model,
		"max_tokens": maxTokens,
		"messages":   buildAnthropicMessages(req.Messages),
		"stream":     true,
	}
	if strings.TrimSpace(req.SystemPrompt) != "" {
		payload["system"] = []map[string]any{
			{
				"type":          "text",
				"text":          req.SystemPrompt,
				"cache_control": map[string]any{"type": "ephemeral"},
			},
		}
	}
	if req.Thinking != "" && req.Thinking != providers.ThinkingOff {
		if useAdaptive {
			payload["thinking"] = map[string]any{"type": "adaptive"}
			effort := req.Thinking
			if effort == providers.ThinkingMinimal {
				effort = providers.ThinkingLow
			} else if effort == providers.ThinkingXHigh && len(capRes.SupportedLevels) > 0 && !slices.Contains(capRes.SupportedLevels, providers.ThinkingXHigh) {
				effort = providers.ThinkingHigh
			}
			payload["output_config"] = map[string]any{"effort": effort}
		} else {
			budget := anthropicThinkingBudget(req.Thinking, maxTokens)
			if budget >= 1024 {
				if maxTokens <= budget {
					maxTokens = budget + 1024
					payload["max_tokens"] = maxTokens
				}
				payload["thinking"] = map[string]any{
					"type":          "enabled",
					"budget_tokens": budget,
				}
			}
		}
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for i, t := range req.Tools {
			entry := map[string]any{
				"name":         t.Name,
				"description":  t.Description,
				"input_schema": StripJSONSchemaMeta(t.Parameters),
			}
			if i == len(req.Tools)-1 {
				entry["cache_control"] = map[string]any{"type": "ephemeral"}
			}
			tools = append(tools, entry)
		}
		payload["tools"] = tools
	}

	rawBody, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	headers := map[string]string{
		"x-api-key":         req.Config.APIKey,
		"anthropic-version": "2023-06-01",
	}
	resp, err := doStreamPOST(ctx, client, endpoint, headers, rawBody, req.Config.APIKey)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	res := &StreamResult{HTTPStatus: resp.StatusCode, StopReason: StopReasonStop}

	type accBlock struct {
		kind      string
		text      strings.Builder
		thinking  strings.Builder
		signature strings.Builder
		data      string
		toolID    string
		toolName  string
		inputJSON strings.Builder
	}
	blocks := make(map[int]*accBlock)
	var stopReason string
	sawMessageStop := false
	var budget streamBudget

	err = ReadSSEEvents(ctx, resp.Body, func(ev SSEEvent) error {
		return dispatchSSEJSON(ev, func(raw string) error {
			if topErr := ExtractJSONTopLevelError([]byte(raw), req.Config.APIKey); topErr != nil {
				return topErr
			}
			var evt struct {
				Type    string `json:"type"`
				Index   int    `json:"index"`
				Message *struct {
					Usage *struct {
						InputTokens              int64 `json:"input_tokens"`
						CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
						CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
						OutputTokens             int64 `json:"output_tokens"`
					} `json:"usage"`
				} `json:"message"`
				ContentBlock *struct {
					Type      string          `json:"type"`
					ID        string          `json:"id"`
					Name      string          `json:"name"`
					Text      string          `json:"text"`
					Thinking  string          `json:"thinking"`
					Signature string          `json:"signature"`
					Data      string          `json:"data"`
					Input     json.RawMessage `json:"input"`
				} `json:"content_block"`
				Delta *struct {
					Type        string `json:"type"`
					Text        string `json:"text"`
					Thinking    string `json:"thinking"`
					Signature   string `json:"signature"`
					PartialJSON string `json:"partial_json"`
					StopReason  string `json:"stop_reason"`
				} `json:"delta"`
				Usage *struct {
					InputTokens              int64 `json:"input_tokens"`
					CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
					CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
					OutputTokens             int64 `json:"output_tokens"`
				} `json:"usage"`
			}
			if uerr := json.Unmarshal([]byte(raw), &evt); uerr != nil {
				return nil
			}
			switch evt.Type {
			case "message_start":
				if evt.Message != nil && evt.Message.Usage != nil {
					u := evt.Message.Usage
					res.Usage.InputTokens = u.InputTokens
					res.Usage.CachedInputTokens = u.CacheReadInputTokens
					res.Usage.CacheWriteTokens = u.CacheCreationInputTokens
					if u.OutputTokens > 0 {
						res.Usage.OutputTokens = u.OutputTokens
					}
				}
			case "content_block_start":
				if evt.ContentBlock != nil {
					if _, exists := blocks[evt.Index]; !exists {
						if berr := budget.checkBlocks(len(blocks) + 1); berr != nil {
							return berr
						}
					}
					cb := evt.ContentBlock
					addLen := len(cb.Text) + len(cb.Thinking) + len(cb.Signature) + len(cb.Data) + len(cb.Input)
					if berr := budget.addBytes(addLen); berr != nil {
						return berr
					}
					ab := &accBlock{kind: cb.Type, data: cb.Data, toolID: cb.ID, toolName: cb.Name}
					ab.text.WriteString(cb.Text)
					ab.thinking.WriteString(cb.Thinking)
					ab.signature.WriteString(cb.Signature)
					if len(cb.Input) > 0 && string(cb.Input) != "{}" {
						ab.inputJSON.Write(cb.Input)
					}
					blocks[evt.Index] = ab
				}
			case "content_block_delta":
				ab, ok := blocks[evt.Index]
				if !ok || evt.Delta == nil {
					return nil
				}
				switch evt.Delta.Type {
				case "text_delta":
					if berr := budget.addBytes(len(evt.Delta.Text)); berr != nil {
						return berr
					}
					ab.text.WriteString(evt.Delta.Text)
				case "thinking_delta":
					if berr := budget.addBytes(len(evt.Delta.Thinking)); berr != nil {
						return berr
					}
					ab.thinking.WriteString(evt.Delta.Thinking)
				case "signature_delta":
					if berr := budget.addBytes(len(evt.Delta.Signature)); berr != nil {
						return berr
					}
					ab.signature.WriteString(evt.Delta.Signature)
				case "input_json_delta":
					if berr := budget.addBytes(len(evt.Delta.PartialJSON)); berr != nil {
						return berr
					}
					ab.inputJSON.WriteString(evt.Delta.PartialJSON)
				}
			case "message_delta":
				if evt.Delta != nil && evt.Delta.StopReason != "" {
					stopReason = evt.Delta.StopReason
				}
				if evt.Usage != nil {
					if evt.Usage.OutputTokens > 0 {
						res.Usage.OutputTokens = evt.Usage.OutputTokens
					}
					if evt.Usage.InputTokens > 0 {
						res.Usage.InputTokens = evt.Usage.InputTokens
					}
					if evt.Usage.CacheReadInputTokens > 0 {
						res.Usage.CachedInputTokens = evt.Usage.CacheReadInputTokens
					}
					if evt.Usage.CacheCreationInputTokens > 0 {
						res.Usage.CacheWriteTokens = evt.Usage.CacheCreationInputTokens
					}
				}
			case "message_stop":
				sawMessageStop = true
			}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}

	res.Usage.TotalTokens = res.Usage.InputTokens + res.Usage.CachedInputTokens + res.Usage.CacheWriteTokens + res.Usage.OutputTokens

	indices := make([]int, 0, len(blocks))
	for idx := range blocks {
		indices = append(indices, idx)
	}
	sort.Ints(indices)
	hasToolUse := false
	for seq, idx := range indices {
		ab := blocks[idx]
		switch ab.kind {
		case "thinking":
			res.Blocks = append(res.Blocks, ContentBlock{
				Type:      "thinking",
				Thinking:  ab.thinking.String(),
				Signature: ab.signature.String(),
			})
		case "redacted_thinking":
			res.Blocks = append(res.Blocks, ContentBlock{
				Type: "redacted_thinking",
				Data: ab.data,
			})
		case "text":
			res.Blocks = append(res.Blocks, ContentBlock{
				Type: "text",
				Text: ab.text.String(),
			})
		case "tool_use":
			hasToolUse = true
			id := ab.toolID
			if id == "" {
				id = fmt.Sprintf("toolu_%d", seq+1)
			}
			rawArgs := strings.TrimSpace(ab.inputJSON.String())
			if rawArgs == "" {
				rawArgs = "{}"
			}
			res.Blocks = append(res.Blocks, ContentBlock{
				Type:       "tool_call",
				ToolCallID: id,
				ToolName:   ab.toolName,
				Arguments:  json.RawMessage(rawArgs),
			})
		}
	}

	switch stopReason {
	case "max_tokens":
		res.StopReason = StopReasonLength
	case "tool_use":
		res.StopReason = StopReasonToolUse
	case "":
		if !sawMessageStop {
			res.StopReason = StopReasonError
			res.HTTPStatus = 502
			res.ErrorMessage = "Anthropic 流提前中断（缺少 stop_reason）"
		} else if hasToolUse {
			res.StopReason = StopReasonToolUse
		} else {
			res.StopReason = StopReasonStop
		}
	default:
		if hasToolUse {
			res.StopReason = StopReasonToolUse
		} else {
			res.StopReason = StopReasonStop
		}
	}
	return res, nil
}
