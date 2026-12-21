package agent

import (
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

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
				case "redacted_thinking":
					if b.Data != "" {
						parts = append(parts, map[string]any{"type": "redacted_thinking", "data": b.Data})
					}
				case "text":
					if b.Text != "" {
						parts = append(parts, map[string]any{"type": "text", "text": b.Text})
					}
				case "tool_call":
					parts = append(parts, map[string]any{
						"type": "tool_use", "id": b.ToolCallID, "name": b.ToolName, "input": unmarshalToolArgsMap(b.Arguments),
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

func buildGoogleThinkingConfig(modelID, level string, maxOut int) map[string]any {
	id := strings.ToLower(modelID)
	if isNonThinkingGoogleModel(id) {
		return nil
	}
	usesDiscrete := reGeminiDiscrete.MatchString(id) || id == "gemini-flash-latest" || id == "gemini-flash-lite-latest"
	if level == "" || level == providers.ThinkingOff {
		if !usesDiscrete && !strings.Contains(id, "2.5-pro") {
			return map[string]any{"thinkingBudget": 0}
		}
		return nil
	}
	if usesDiscrete {
		mapped := strings.ToUpper(level)
		if level == providers.ThinkingXHigh || level == providers.ThinkingMax {
			mapped = "HIGH"
		}
		return map[string]any{"includeThoughts": true, "thinkingLevel": mapped}
	}
	budgets := map[string]int{
		providers.ThinkingMinimal: 1024,
		providers.ThinkingLow:     2048,
		providers.ThinkingMedium:  8192,
		providers.ThinkingHigh:    16384,
		providers.ThinkingXHigh:   24576,
		providers.ThinkingMax:     24576,
	}
	desired := budgets[level]
	if desired == 0 {
		desired = 8192
	}
	if maxOut > 0 {
		maxAllowed := maxOut - MinGoogleOutputHeadroom
		if maxAllowed < MinGoogleThinkingBudget {
			if strings.Contains(id, "2.5-pro") {
				return map[string]any{"includeThoughts": true, "thinkingBudget": MinGoogleThinkingBudget}
			}
			return nil
		}
		if desired > maxAllowed {
			desired = maxAllowed
		}
	}
	return map[string]any{"includeThoughts": true, "thinkingBudget": desired}
}

func buildGoogleContents(messages []Message, supportsMultimodalFn bool) []map[string]any {
	contents := make([]map[string]any, 0, len(messages))
	var pendingFnResps []map[string]any
	var pendingToolImgs []map[string]any

	flushToolResults := func() {
		if len(pendingFnResps) == 0 {
			return
		}
		contents = append(contents, map[string]any{"role": "user", "parts": pendingFnResps})
		if len(pendingToolImgs) > 0 {
			parts := make([]map[string]any, 0, len(pendingToolImgs)+1)
			parts = append(parts, map[string]any{"text": "Tool result image:"})
			parts = append(parts, pendingToolImgs...)
			contents = append(contents, map[string]any{"role": "user", "parts": parts})
		}
		pendingFnResps = nil
		pendingToolImgs = nil
	}

	for _, msg := range messages {
		if msg.Role != "tool_result" {
			flushToolResults()
		}
		switch msg.Role {
		case "user":
			parts := make([]map[string]any, 0, len(msg.Content))
			for _, b := range msg.Content {
				switch b.Type {
				case "text":
					parts = append(parts, map[string]any{"text": b.Text})
				case "image":
					mime := b.MimeType
					if mime == "" {
						mime = "image/jpeg"
					}
					parts = append(parts, map[string]any{
						"inlineData": map[string]any{"mimeType": mime, "data": b.Data},
					})
				}
			}
			contents = append(contents, map[string]any{"role": "user", "parts": parts})
		case "assistant":
			parts := make([]map[string]any, 0, len(msg.Content))
			for _, b := range msg.Content {
				switch b.Type {
				case "thinking":
					if b.Thinking != "" || b.ThoughtSignature != "" {
						p := map[string]any{"thought": true, "text": b.Thinking}
						if b.ThoughtSignature != "" {
							p["thoughtSignature"] = b.ThoughtSignature
						}
						parts = append(parts, p)
					}
				case "text":
					if b.Text != "" || b.ThoughtSignature != "" {
						p := map[string]any{"text": b.Text}
						if b.ThoughtSignature != "" {
							p["thoughtSignature"] = b.ThoughtSignature
						}
						parts = append(parts, p)
					}
				case "tool_call":
					p := map[string]any{
						"functionCall": map[string]any{
							"name": b.ToolName,
							"args": unmarshalToolArgsMap(b.Arguments),
						},
					}
					if b.ThoughtSignature != "" {
						p["thoughtSignature"] = b.ThoughtSignature
					}
					parts = append(parts, p)
				}
			}
			if len(parts) > 0 {
				contents = append(contents, map[string]any{"role": "model", "parts": parts})
			}
		case "tool_result":
			var texts []string
			var imgs []map[string]any
			for _, b := range msg.Content {
				if b.Type == "text" {
					texts = append(texts, b.Text)
				} else if b.Type == "image" {
					mime := b.MimeType
					if mime == "" {
						mime = "image/jpeg"
					}
					imgs = append(imgs, map[string]any{
						"inlineData": map[string]any{"mimeType": mime, "data": b.Data},
					})
				}
			}
			outText := strings.Join(texts, "\n")
			if outText == "" {
				outText = "ok"
			}
			fnResp := map[string]any{
				"name":     msg.ToolName,
				"response": map[string]any{"output": outText},
			}
			if supportsMultimodalFn && len(imgs) > 0 {
				fnResp["parts"] = imgs
			} else if len(imgs) > 0 {
				pendingToolImgs = append(pendingToolImgs, imgs...)
			}
			pendingFnResps = append(pendingFnResps, map[string]any{"functionResponse": fnResp})
		}
	}
	flushToolResults()
	return contents
}
