package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

var (
	reGeminiDiscrete = regexp.MustCompile(`(?i)gemini-3(?:\.\d+)?-(?:pro|flash)|gemini-(?:[4-9]|[1-9]\d)`)
	reGeminiMultiFn  = regexp.MustCompile(`(?i)gemini-(?:3(?:\.\d+)?|[4-9]|[1-9]\d)`)
)

// GoogleGenAIAdapter streams Google Generative AI (:streamGenerateContent?alt=sse),
// natively preserving and replaying thoughtSignature across turns, supporting thinkingConfig,
// counting thoughtsTokenCount in output tokens, and strictly validating finishReason before tools.
type GoogleGenAIAdapter struct{}

func (a *GoogleGenAIAdapter) Stream(ctx context.Context, client *http.Client, req StreamRequest) (*StreamResult, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIGoogleGenAI, req.Config.BaseURL)
	if base == "" {
		base = "https://generativelanguage.googleapis.com/v1beta"
	}
	endpoint := fmt.Sprintf("%s/models/%s:streamGenerateContent?alt=sse",
		strings.TrimRight(base, "/"), url.PathEscape(req.Config.Model))

	modelLower := strings.ToLower(req.Config.Model)
	supportsMultimodalFn := reGeminiMultiFn.MatchString(modelLower) || strings.Contains(modelLower, "flash-latest")

	contents := buildGoogleContents(req.Messages, supportsMultimodalFn)
	maxOut := req.MaxTokens
	if req.Thinking != "" && req.Thinking != providers.ThinkingOff && !isNonThinkingGoogleModel(modelLower) && maxOut < 2048 {
		maxOut = 2048
	}
	thinkingCfg := buildGoogleThinkingConfig(req.Config.Model, req.Thinking, maxOut)
	if thinkingCfg != nil {
		if b, ok := thinkingCfg["thinkingBudget"].(int); ok && b > 0 && b+MinGoogleOutputHeadroom > maxOut {
			maxOut = b + MinGoogleOutputHeadroom
		}
	}

	genCfg := map[string]any{"maxOutputTokens": maxOut}
	if thinkingCfg != nil {
		genCfg["thinkingConfig"] = thinkingCfg
	}
	payload := map[string]any{
		"contents":         contents,
		"generationConfig": genCfg,
	}
	if strings.TrimSpace(req.SystemPrompt) != "" {
		payload["systemInstruction"] = map[string]any{
			"parts": []map[string]any{{"text": req.SystemPrompt}},
		}
	}
	if len(req.Tools) > 0 {
		decls := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			decls = append(decls, map[string]any{
				"name":                 t.Name,
				"description":          t.Description,
				"parametersJsonSchema": StripJSONSchemaMeta(t.Parameters),
			})
		}
		payload["tools"] = []map[string]any{{"functionDeclarations": decls}}
	}

	rawBody, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	headers := map[string]string{
		"x-goog-api-key": req.Config.APIKey,
	}
	resp, err := doStreamPOST(ctx, client, endpoint, headers, rawBody, req.Config.APIKey)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	res := &StreamResult{HTTPStatus: resp.StatusCode, StopReason: StopReasonStop}
	callSeq := 1
	hasToolCalls := false
	var finishReason string
	var budget streamBudget

	err = ReadSSEEvents(ctx, resp.Body, func(ev SSEEvent) error {
		return dispatchSSEJSON(ev, func(raw string) error {
			if topErr := ExtractJSONTopLevelError([]byte(raw), req.Config.APIKey); topErr != nil {
				return topErr
			}
			var chunk struct {
				Candidates []struct {
					FinishReason string `json:"finishReason"`
					Content      *struct {
						Parts []struct {
							Thought          bool    `json:"thought"`
							Text             *string `json:"text"`
							ThoughtSignature string  `json:"thoughtSignature"`
							FunctionCall     *struct {
								Name string          `json:"name"`
								Args json.RawMessage `json:"args"`
							} `json:"functionCall"`
						} `json:"parts"`
					} `json:"content"`
				} `json:"candidates"`
				UsageMetadata *struct {
					PromptTokenCount        *int64 `json:"promptTokenCount"`
					CachedContentTokenCount *int64 `json:"cachedContentTokenCount"`
					CandidatesTokenCount    *int64 `json:"candidatesTokenCount"`
					ThoughtsTokenCount      *int64 `json:"thoughtsTokenCount"`
					TotalTokenCount         *int64 `json:"totalTokenCount"`
				} `json:"usageMetadata"`
			}
			if uerr := json.Unmarshal([]byte(raw), &chunk); uerr != nil {
				return nil
			}
			if um := chunk.UsageMetadata; um != nil {
				cacheRead := res.Usage.CachedInputTokens
				if um.CachedContentTokenCount != nil {
					cacheRead = *um.CachedContentTokenCount
				}
				uncachedIn := res.Usage.InputTokens
				if um.PromptTokenCount != nil {
					uncachedIn = max(0, *um.PromptTokenCount-cacheRead)
				}
				var candOut, thoughtOut int64
				if um.CandidatesTokenCount != nil {
					candOut = *um.CandidatesTokenCount
				}
				if um.ThoughtsTokenCount != nil {
					thoughtOut = *um.ThoughtsTokenCount
				}
				outTokens := candOut + thoughtOut
				res.Usage.CachedInputTokens = cacheRead
				res.Usage.InputTokens = uncachedIn
				res.Usage.OutputTokens = outTokens
				if um.TotalTokenCount != nil {
					res.Usage.TotalTokens = *um.TotalTokenCount
				} else {
					res.Usage.TotalTokens = uncachedIn + cacheRead + outTokens
				}
			}
			if len(chunk.Candidates) == 0 {
				return nil
			}
			cand := chunk.Candidates[0]
			if cand.FinishReason != "" {
				finishReason = cand.FinishReason
			}
			if cand.Content == nil {
				return nil
			}
			for _, part := range cand.Content.Parts {
				if part.Thought && (part.Text != nil || part.ThoughtSignature != "") {
					txt := ""
					if part.Text != nil {
						txt = *part.Text
					}
					if berr := budget.addBytes(len(txt) + len(part.ThoughtSignature)); berr != nil {
						return berr
					}
					if berr := appendOrMergeGoogleBlock(&res.Blocks, "thinking", txt, part.ThoughtSignature, &budget); berr != nil {
						return berr
					}
				} else if part.Text != nil {
					if berr := budget.addBytes(len(*part.Text) + len(part.ThoughtSignature)); berr != nil {
						return berr
					}
					if berr := appendOrMergeGoogleBlock(&res.Blocks, "text", *part.Text, part.ThoughtSignature, &budget); berr != nil {
						return berr
					}
				}
				if part.FunctionCall != nil {
					hasToolCalls = true
					args := part.FunctionCall.Args
					if len(args) == 0 {
						args = json.RawMessage("{}")
					}
					if berr := budget.addBytes(len(args) + len(part.ThoughtSignature)); berr != nil {
						return berr
					}
					if berr := budget.checkBlocks(len(res.Blocks) + 1); berr != nil {
						return berr
					}
					res.Blocks = append(res.Blocks, ContentBlock{
						Type: "tool_call", ToolCallID: fmt.Sprintf("gcall_%d", callSeq),
						ToolName: part.FunctionCall.Name, Arguments: args, ThoughtSignature: part.ThoughtSignature,
					})
					callSeq++
				}
			}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}

	// Strictly validate finishReason before allowing tool execution (matches streamSafeGoogle).
	switch finishReason {
	case "MAX_TOKENS":
		res.StopReason = StopReasonLength
	case "":
		res.StopReason = StopReasonError
		res.HTTPStatus = 502
		res.ErrorMessage = "Google API 流提前中断（缺少 finishReason）"
	case "STOP":
		if hasToolCalls {
			res.StopReason = StopReasonToolUse
		} else {
			res.StopReason = StopReasonStop
		}
	default:
		res.StopReason = StopReasonError
		res.HTTPStatus = 502
		res.ErrorMessage = "Google API 非正常终止：" + finishReason
	}
	return res, nil
}

func appendOrMergeGoogleBlock(blocks *[]ContentBlock, kind, text, sig string, budget *streamBudget) error {
	if n := len(*blocks); n > 0 && (*blocks)[n-1].Type == kind {
		last := &(*blocks)[n-1]
		if !(last.ThoughtSignature != "" && sig != "" && last.ThoughtSignature != sig) {
			if kind == "thinking" {
				last.Thinking += text
			} else {
				last.Text += text
			}
			if sig != "" {
				last.ThoughtSignature = sig
			}
			return nil
		}
	}
	if err := budget.checkBlocks(len(*blocks) + 1); err != nil {
		return err
	}
	blk := ContentBlock{Type: kind, ThoughtSignature: sig}
	if kind == "thinking" {
		blk.Thinking = text
	} else {
		blk.Text = text
	}
	*blocks = append(*blocks, blk)
	return nil
}
