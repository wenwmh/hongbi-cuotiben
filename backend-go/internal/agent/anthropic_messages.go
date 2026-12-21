package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

var reClaudeAdaptive = regexp.MustCompile(`(?i)^claude-opus-4[.-](?:6|7|8)`)

// AnthropicMessagesAdapter streams Anthropic Messages API (/v1/messages) with thinking budget
// or adaptive thinking, cache_control, multimodal image blocks, and tool_use/tool_result loops.
type AnthropicMessagesAdapter struct{}

func (a *AnthropicMessagesAdapter) Stream(ctx context.Context, client *http.Client, req StreamRequest) (*StreamResult, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIAnthropicMessages, req.Config.BaseURL)
	endpoint := strings.TrimRight(base, "/") + "/v1/messages"

	canonical := providers.StripVariantAndDateSuffix(strings.ToLower(req.Config.Model))
	useAdaptive := reClaudeAdaptive.MatchString(canonical)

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
		toolID    string
		toolName  string
		inputJSON strings.Builder
	}
	blocks := make(map[int]*accBlock)
	var stopReason string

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
					ab := &accBlock{
						kind:     evt.ContentBlock.Type,
						toolID:   evt.ContentBlock.ID,
						toolName: evt.ContentBlock.Name,
					}
					if evt.ContentBlock.Text != "" {
						ab.text.WriteString(evt.ContentBlock.Text)
					}
					if evt.ContentBlock.Thinking != "" {
						ab.thinking.WriteString(evt.ContentBlock.Thinking)
					}
					if evt.ContentBlock.Signature != "" {
						ab.signature.WriteString(evt.ContentBlock.Signature)
					}
					if len(evt.ContentBlock.Input) > 0 && string(evt.ContentBlock.Input) != "{}" {
						ab.inputJSON.Write(evt.ContentBlock.Input)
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
					ab.text.WriteString(evt.Delta.Text)
				case "thinking_delta":
					ab.thinking.WriteString(evt.Delta.Thinking)
				case "signature_delta":
					ab.signature.WriteString(evt.Delta.Signature)
				case "input_json_delta":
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
	default:
		if hasToolUse {
			res.StopReason = StopReasonToolUse
		} else {
			res.StopReason = StopReasonStop
		}
	}
	return res, nil
}

func anthropicThinkingBudget(level string, maxTokens int) int {
	budgets := map[string]int{
		providers.ThinkingMinimal: 1024,
		providers.ThinkingLow:     2048,
		providers.ThinkingMedium:  8192,
		providers.ThinkingHigh:    16384,
		providers.ThinkingXHigh:   24576,
		providers.ThinkingMax:     32000,
	}
	desired := budgets[level]
	if desired == 0 {
		desired = 4096
	}
	if maxTokens > 2048 && desired >= maxTokens {
		desired = maxTokens - 1024
	}
	return desired
}

func toAnthropicContentBlocks(blocks []ContentBlock) []map[string]any {
	parts := make([]map[string]any, 0, len(blocks))
	for _, b := range blocks {
		switch b.Type {
		case "text":
			parts = append(parts, map[string]any{"type": "text", "text": b.Text})
		case "image":
			mime := b.MimeType
			if mime == "" {
				mime = "image/jpeg"
			}
			parts = append(parts, map[string]any{
				"type":   "image",
				"source": map[string]any{"type": "base64", "media_type": mime, "data": b.Data},
			})
		}
	}
	return parts
}

func buildAnthropicMessages(messages []Message) []map[string]any {
	out := make([]map[string]any, 0, len(messages))
	var pendingToolResults []map[string]any

	flushToolResults := func() {
		if len(pendingToolResults) == 0 {
			return
		}
		out = append(out, map[string]any{"role": "user", "content": pendingToolResults})
		pendingToolResults = nil
	}

	for _, msg := range messages {
		if msg.Role != "tool_result" {
			flushToolResults()
		}
		switch msg.Role {
		case "user":
			out = append(out, map[string]any{"role": "user", "content": toAnthropicContentBlocks(msg.Content)})
		case "assistant":
			parts := make([]map[string]any, 0, len(msg.Content))
			for _, b := range msg.Content {
				switch b.Type {
				case "thinking":
					if b.Thinking != "" || b.Signature != "" {
						tb := map[string]any{"type": "thinking", "thinking": b.Thinking}
						if b.Signature != "" {
							tb["signature"] = b.Signature
						}
						parts = append(parts, tb)
					}
				case "text":
					if b.Text != "" {
						parts = append(parts, map[string]any{"type": "text", "text": b.Text})
					}
				case "tool_call":
					var inputObj any = map[string]any{}
					if len(b.Arguments) > 0 {
						_ = json.Unmarshal(b.Arguments, &inputObj)
					}
					parts = append(parts, map[string]any{
						"type": "tool_use", "id": b.ToolCallID, "name": b.ToolName, "input": inputObj,
					})
				}
			}
			if len(parts) > 0 {
				out = append(out, map[string]any{"role": "assistant", "content": parts})
			}
		case "tool_result":
			tr := map[string]any{
				"type":        "tool_result",
				"tool_use_id": msg.ToolCallID,
				"content":     toAnthropicContentBlocks(msg.Content),
			}
			if msg.IsError {
				tr["is_error"] = true
			}
			pendingToolResults = append(pendingToolResults, tr)
		}
	}
	flushToolResults()
	return out
}
