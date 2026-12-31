package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

// OpenAIResponsesAdapter streams OpenAI Responses API (/responses) with input_image detail,
// reasoning.effort, and multimodal function_call / function_call_output.
type OpenAIResponsesAdapter struct{}

func (a *OpenAIResponsesAdapter) Stream(ctx context.Context, client *http.Client, req StreamRequest) (*StreamResult, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIOpenAIResponses, req.Config.BaseURL)
	endpoint := strings.TrimRight(base, "/") + "/responses"
	detail := req.ImageDetail
	if detail == "" {
		detail = ImageDetailHigh
	}

	inputItems := buildOpenAIResponsesInput(req.Messages, detail)
	payload := map[string]any{
		"model":             req.Config.Model,
		"input":             inputItems,
		"max_output_tokens": req.MaxTokens,
		"stream":            true,
		"store":             false,
	}
	if strings.TrimSpace(req.SystemPrompt) != "" {
		payload["instructions"] = req.SystemPrompt
	}
	if req.Thinking != "" && req.Thinking != providers.ThinkingOff {
		effort := req.Thinking
		if effort == providers.ThinkingMax && !providers.GetMaxThinkingCapability(providers.APIOpenAIResponses, capabilityBaseURL(providers.APIOpenAIResponses, base), req.Config.Model).SupportsMax {
			effort = providers.ThinkingXHigh
		}
		payload["reasoning"] = map[string]any{"effort": effort}
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			tools = append(tools, map[string]any{
				"type":        "function",
				"name":        t.Name,
				"description": t.Description,
				"parameters":  StripJSONSchemaMeta(t.Parameters),
			})
		}
		payload["tools"] = tools
	}
	if cacheKey := strings.TrimSpace(req.PromptCacheKey); cacheKey != "" {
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

	type fnCallState struct {
		callID string
		name   string
		args   strings.Builder
		done   bool
	}
	fnOrder := make([]string, 0)
	fnByItem := make(map[string]*fnCallState)
	var budget streamBudget
	ensureFn := func(itemID string) (*fnCallState, error) {
		if st, ok := fnByItem[itemID]; ok {
			return st, nil
		}
		if err := budget.checkBlocks(len(fnByItem) + 1); err != nil {
			return nil, err
		}
		st := &fnCallState{}
		fnByItem[itemID] = st
		fnOrder = append(fnOrder, itemID)
		return st, nil
	}

	var status string
	var incompleteReason string

	err = ReadSSEEvents(ctx, resp.Body, func(ev SSEEvent) error {
		return dispatchSSEJSON(ev, func(raw string) error {
			if topErr := ExtractJSONTopLevelError([]byte(raw), req.Config.APIKey); topErr != nil {
				return topErr
			}
			var evt struct {
				Type   string `json:"type"`
				ItemID string `json:"item_id"`
				Delta  string `json:"delta"`
				Name   string `json:"name"`
				Item   *struct {
					ID        string `json:"id"`
					Type      string `json:"type"`
					CallID    string `json:"call_id"`
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"item"`
				Response *struct {
					Status            string `json:"status"`
					IncompleteDetails *struct {
						Reason string `json:"reason"`
					} `json:"incomplete_details"`
					Usage *struct {
						InputTokens        int64 `json:"input_tokens"`
						OutputTokens       int64 `json:"output_tokens"`
						TotalTokens        int64 `json:"total_tokens"`
						InputTokensDetails *struct {
							CachedTokens int64 `json:"cached_tokens"`
						} `json:"input_tokens_details"`
					} `json:"usage"`
					Error *struct {
						Code    any    `json:"code"`
						Type    string `json:"type"`
						Message string `json:"message"`
					} `json:"error"`
				} `json:"response"`
			}
			if uerr := json.Unmarshal([]byte(raw), &evt); uerr != nil {
				return nil
			}
			evType := evt.Type
			if evType == "" {
				evType = ev.Event
			}
			switch evType {
			case "response.output_text.delta":
				if berr := budget.addBytes(len(evt.Delta)); berr != nil {
					return berr
				}
				textBuf.WriteString(evt.Delta)
			case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
				if berr := budget.addBytes(len(evt.Delta)); berr != nil {
					return berr
				}
				reasoningBuf.WriteString(evt.Delta)
			case "response.output_item.added":
				if evt.Item != nil && evt.Item.Type == "function_call" {
					key := evt.Item.ID
					if key == "" {
						key = evt.Item.CallID
					}
					st, ferr := ensureFn(key)
					if ferr != nil {
						return ferr
					}
					if evt.Item.CallID != "" {
						st.callID = evt.Item.CallID
					}
					if evt.Item.Name != "" {
						st.name = evt.Item.Name
					}
				}
			case "response.function_call_arguments.delta":
				key := evt.ItemID
				if key == "" {
					key = "default"
				}
				st, ferr := ensureFn(key)
				if ferr != nil {
					return ferr
				}
				if berr := budget.addBytes(len(evt.Delta)); berr != nil {
					return berr
				}
				st.args.WriteString(evt.Delta)
			case "response.output_item.done":
				if evt.Item != nil && evt.Item.Type == "function_call" {
					key := evt.Item.ID
					if key == "" {
						key = evt.Item.CallID
					}
					st, ferr := ensureFn(key)
					if ferr != nil {
						return ferr
					}
					if evt.Item.CallID != "" {
						st.callID = evt.Item.CallID
					}
					if evt.Item.Name != "" {
						st.name = evt.Item.Name
					}
					if evt.Item.Arguments != "" && st.args.Len() == 0 {
						if berr := budget.addBytes(len(evt.Item.Arguments)); berr != nil {
							return berr
						}
						st.args.WriteString(evt.Item.Arguments)
					}
					st.done = true
				}
			case "response.completed", "response.incomplete":
				if evt.Response != nil {
					status = evt.Response.Status
					if evt.Response.IncompleteDetails != nil {
						incompleteReason = evt.Response.IncompleteDetails.Reason
					}
					if evt.Response.Usage != nil {
						u := evt.Response.Usage
						cached := int64(0)
						if u.InputTokensDetails != nil {
							cached = u.InputTokensDetails.CachedTokens
						}
						res.Usage.CachedInputTokens = cached
						res.Usage.InputTokens = max(0, u.InputTokens-cached)
						res.Usage.OutputTokens = u.OutputTokens
						res.Usage.TotalTokens = u.TotalTokens
						if res.Usage.TotalTokens == 0 {
							res.Usage.TotalTokens = u.InputTokens + u.OutputTokens
						}
					}
				}
			case "response.failed":
				msg := "OpenAI Responses 请求失败"
				errStatus := 502
				if evt.Response != nil && evt.Response.Error != nil {
					if st, ok := asHTTPStatus(evt.Response.Error.Code); ok {
						errStatus = st
					} else if st, ok := asHTTPStatus(evt.Response.Error.Type); ok {
						errStatus = st
					}
					if evt.Response.Error.Message != "" {
						msg = evt.Response.Error.Message
					}
				}
				return SanitizeUpstreamError(msg, req.Config.APIKey, errStatus)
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
	hasToolCalls := false
	for idx, key := range fnOrder {
		st := fnByItem[key]
		if st.name == "" {
			continue
		}
		hasToolCalls = true
		cid := st.callID
		if cid == "" {
			cid = fmt.Sprintf("fc_%d", idx+1)
		}
		rawArgs := strings.TrimSpace(st.args.String())
		if rawArgs == "" {
			rawArgs = "{}"
		}
		res.Blocks = append(res.Blocks, ContentBlock{
			Type:       "tool_call",
			ToolCallID: cid,
			ToolName:   st.name,
			Arguments:  json.RawMessage(rawArgs),
		})
	}

	if status == "incomplete" && incompleteReason == "max_output_tokens" {
		res.StopReason = StopReasonLength
	} else if status == "" {
		res.StopReason = StopReasonError
		res.HTTPStatus = 502
		res.ErrorMessage = "OpenAI Responses 流提前中断（缺少完成状态）"
	} else if status == "incomplete" {
		res.StopReason = StopReasonError
		res.HTTPStatus = 502
		res.ErrorMessage = "OpenAI Responses 非正常终止：" + incompleteReason
	} else if hasToolCalls {
		res.StopReason = StopReasonToolUse
	} else {
		res.StopReason = StopReasonStop
	}
	return res, nil
}

func buildOpenAIResponsesInput(messages []Message, detail ImageDetail) []map[string]any {
	out := make([]map[string]any, 0, len(messages))
	for _, msg := range messages {
		switch msg.Role {
		case "user":
			parts := make([]map[string]any, 0, len(msg.Content))
			for _, b := range msg.Content {
				switch b.Type {
				case "text":
					parts = append(parts, map[string]any{"type": "input_text", "text": b.Text})
				case "image":
					mime := b.MimeType
					if mime == "" {
						mime = "image/jpeg"
					}
					parts = append(parts, map[string]any{
						"type":      "input_image",
						"image_url": "data:" + mime + ";base64," + b.Data,
						"detail":    string(detail),
					})
				}
			}
			out = append(out, map[string]any{"role": "user", "content": parts})
		case "assistant":
			var textParts []map[string]any
			for _, b := range msg.Content {
				switch b.Type {
				case "text":
					if b.Text != "" {
						textParts = append(textParts, map[string]any{"type": "output_text", "text": b.Text})
					}
				case "tool_call":
					if len(textParts) > 0 {
						out = append(out, map[string]any{"role": "assistant", "content": textParts})
						textParts = nil
					}
					argsStr := string(b.Arguments)
					if strings.TrimSpace(argsStr) == "" {
						argsStr = "{}"
					}
					out = append(out, map[string]any{
						"type":      "function_call",
						"call_id":   b.ToolCallID,
						"name":      b.ToolName,
						"arguments": argsStr,
					})
				}
			}
			if len(textParts) > 0 {
				out = append(out, map[string]any{"role": "assistant", "content": textParts})
			}
		case "tool_result":
			parts := make([]map[string]any, 0, len(msg.Content))
			hasImg := false
			var textOnly []string
			for _, b := range msg.Content {
				switch b.Type {
				case "text":
					textOnly = append(textOnly, b.Text)
					parts = append(parts, map[string]any{"type": "input_text", "text": b.Text})
				case "image":
					hasImg = true
					mime := b.MimeType
					if mime == "" {
						mime = "image/jpeg"
					}
					parts = append(parts, map[string]any{
						"type":      "input_image",
						"image_url": "data:" + mime + ";base64," + b.Data,
						"detail":    string(detail),
					})
				}
			}
			if hasImg {
				out = append(out, map[string]any{
					"type":    "function_call_output",
					"call_id": msg.ToolCallID,
					"output":  parts,
				})
			} else {
				out = append(out, map[string]any{
					"type":    "function_call_output",
					"call_id": msg.ToolCallID,
					"output":  strings.Join(textOnly, "\n"),
				})
			}
		}
	}
	return out
}
