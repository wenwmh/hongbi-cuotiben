package agent

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
)

// ReActEngine executes lightweight multimodal interleaved vision/text ReAct sessions.
type ReActEngine struct {
	Gateway *ModelGateway
}

// NewReActEngine creates a ReActEngine backed by gw.
func NewReActEngine(gw *ModelGateway) *ReActEngine {
	if gw == nil {
		gw = NewModelGateway(DefaultInfraNetguardOptions("", 0))
	}
	return &ReActEngine{Gateway: gw}
}

// Run executes the ReAct loop until submit_result passes validation or maxTurns is reached.
func (e *ReActEngine) Run(ctx context.Context, req RunRequest) (*RunResult, error) {
	started := time.Now()
	thinking, err := ResolveThinkingLevel(req.Config, req.MinThinking, req.MaxThinking)
	if err != nil {
		return nil, err
	}

	hasVisual := len(req.Pages) > 0 || len(req.References) > 0
	if hasVisual && isKnownTextOnlyModel(req.Config) {
		return nil, &ProviderError{
			Status:   400,
			Category: "upstream_or_parse",
			Message:  "当前模型不支持图像识别，请更换支持视觉的多模态模型（如 GPT-4o / Gemini / Qwen-VL / Claude）",
		}
	}

	client, closeClient, err := e.Gateway.pinnedClient(ctx, req.Config)
	if err != nil {
		return nil, err
	}
	defer closeClient()

	initialBudget := req.MaxTokens
	if initialBudget <= 0 {
		initialBudget = inferModelMaxTokens(req.Config.Model)
	}

	var totalUsage Usage
	var toolCallsMeta []ToolCallMeta
	sawUsage := false
	emittedMeta := false

	emitMeta := func() AIMeta {
		inCost, outCost, cacheCost := resolveEffectivePricing(req.Config)
		costUsd := (float64(totalUsage.InputTokens)*inCost +
			float64(totalUsage.CachedInputTokens)*cacheCost +
			float64(totalUsage.CacheWriteTokens)*inCost +
			float64(totalUsage.OutputTokens)*outCost) / 1e6
		meta := AIMeta{
			CallID:            uuid.NewString(),
			Model:             truncateRunes(req.Config.Model, 200),
			DurationMs:        time.Since(started).Milliseconds(),
			InputTokens:       totalUsage.InputTokens + totalUsage.CachedInputTokens + totalUsage.CacheWriteTokens,
			CachedInputTokens: totalUsage.CachedInputTokens,
			OutputTokens:      totalUsage.OutputTokens,
			CostUsd:           costUsd,
			ToolCalls:         toolCallsMeta,
		}
		if !emittedMeta && sawUsage && req.OnMeta != nil {
			emittedMeta = true
			req.OnMeta(meta)
		}
		return meta
	}
	defer func() { _ = emitMeta() }()

	data, retryBudget, runErr := e.runAttempt(ctx, client, req, thinking, initialBudget, &totalUsage, &sawUsage, &toolCallsMeta)
	if runErr != nil && retryBudget > 0 && retryBudget < initialBudget && ctx.Err() == nil {
		data, _, runErr = e.runAttempt(ctx, client, req, thinking, retryBudget, &totalUsage, &sawUsage, &toolCallsMeta)
	}
	if runErr != nil {
		return nil, runErr
	}
	meta := emitMeta()
	return &RunResult{Data: data, Meta: meta}, nil
}

func (e *ReActEngine) runAttempt(
	ctx context.Context,
	client *http.Client,
	req RunRequest,
	thinking string,
	budget int,
	totalUsage *Usage,
	sawUsage *bool,
	toolCallsMeta *[]ToolCallMeta,
) (any, int, error) {
	adapter := e.Gateway.adapterFor(req.Config.API)
	sysPrompt := finalizeSystemPrompt(req.SystemPrompt)
	messages := []Message{buildInitialUserMessage(req)}

	tools := make([]ToolDef, 0, len(req.Tools)+1)
	if req.OutputSchema != nil {
		tools = append(tools, ToolDef{
			Name:        "submit_result",
			Description: "完成分析或提取后调用此工具提交最终结构化结果。",
			Parameters:  req.OutputSchema,
		})
	}
	tools = append(tools, req.Tools...)

	hasExtraTools := len(req.Tools) > 0 && req.ExecuteTool != nil
	maxTurns := req.MaxTurns
	if maxTurns <= 0 {
		if hasExtraTools {
			maxTurns = min(20, max(10, len(req.Pages)*2+6))
		} else {
			maxTurns = 5
		}
	}
	softCutoff := maxTurns
	if hasExtraTools {
		softCutoff = max(1, maxTurns-2)
	}
	toolCounts := make(map[string]int)
	detail := req.ImageDetail
	if detail == "" {
		detail = ImageDetailHigh
	}
	cacheKey := strings.TrimSpace(req.PromptCacheKey)
	if cacheKey == "" {
		cacheKey = "hb-run-" + uuid.NewString()
	}

	var lastAssistantText string
	submitValFailures := 0
	for turn := 1; turn <= maxTurns; turn++ {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		res, err := streamTurnWithRetry(ctx, adapter, client, StreamRequest{
			Config:         req.Config,
			SystemPrompt:   sysPrompt,
			PromptCacheKey: cacheKey,
			Messages:       messages,
			Tools:          tools,
			MaxTokens:      budget,
			Thinking:       thinking,
			ImageDetail:    detail,
		})
		if err != nil {
			var pe *ProviderError
			if turn == 1 && errors.As(err, &pe) {
				if nextBudget, ok := ExtractMaxTokensOverflowBudget(pe.RawDetail+" "+pe.Message, pe.Status, budget); ok {
					return nil, nextBudget, err
				}
			}
			return nil, 0, err
		}

		if res.Usage.InputTokens > 0 || res.Usage.OutputTokens > 0 || res.Usage.CachedInputTokens > 0 || res.Usage.TotalTokens > 0 {
			*sawUsage = true
			totalUsage.InputTokens += res.Usage.InputTokens
			totalUsage.CachedInputTokens += res.Usage.CachedInputTokens
			totalUsage.CacheWriteTokens += res.Usage.CacheWriteTokens
			totalUsage.OutputTokens += res.Usage.OutputTokens
			totalUsage.TotalTokens += res.Usage.TotalTokens
		}

		if res.StopReason == StopReasonLength {
			return nil, 0, &ProviderError{
				Category:  "upstream_or_parse",
				Truncated: true,
				Message:   fmt.Sprintf("模型单轮输出达到 %d Token 上限被截断，未能完成结果提交", budget),
			}
		}
		if res.StopReason == StopReasonError {
			return nil, 0, SanitizeUpstreamError(res.ErrorMessage, req.Config.APIKey, res.HTTPStatus)
		}

		messages = append(messages, Message{Role: "assistant", Content: res.Blocks})

		var toolCalls []ContentBlock
		var textPieces []string
		for _, blk := range res.Blocks {
			if blk.Type == "tool_call" {
				toolCalls = append(toolCalls, blk)
			} else if blk.Type == "text" && blk.Text != "" {
				textPieces = append(textPieces, blk.Text)
			}
		}
		if len(textPieces) > 0 {
			lastAssistantText = strings.Join(textPieces, "\n")
		}
		if len(toolCalls) == 0 {
			break
		}

		for _, tc := range toolCalls {
			if err := ctx.Err(); err != nil {
				return nil, 0, err
			}
			if tc.ToolName == "submit_result" {
				if req.OnProgress != nil {
					req.OnProgress("正在校验并提交结构化结果…")
				}
				parsed, ok := ParseJSONWithLatexRepair(string(tc.Arguments))
				if !ok {
					submitValFailures++
					*toolCallsMeta = append(*toolCallsMeta, ToolCallMeta{
						Tool:    "submit_result",
						Summary: "JSON格式校验未通过，触发重试",
					})
					if submitValFailures > MaxSubmitValidationRetries {
						return nil, 0, errors.New("模型连续多次提交非法 JSON 结构，已中止本轮无效循环")
					}
					messages = append(messages, makeToolTextResult(tc, true, "提交校验未通过，参数不是合法 JSON，请修正后重新调用 submit_result。"))
					continue
				}
				validated := parsed
				if req.Validate != nil {
					var valErr error
					validated, valErr = req.Validate(parsed)
					if valErr != nil {
						submitValFailures++
						fb := truncateRunes(valErr.Error(), MaxValidationFeedbackChars)
						*toolCallsMeta = append(*toolCallsMeta, ToolCallMeta{
							Tool:    "submit_result",
							Summary: "契约校验重试: " + truncateRunes(fb, 100),
						})
						if submitValFailures > MaxSubmitValidationRetries {
							return nil, 0, fmt.Errorf("模型连续提交未通过结构校验：%s", truncateRunes(fb, 400))
						}
						messages = append(messages, makeToolTextResult(tc, true, "提交校验未通过，请修正后重新调用 submit_result：\n"+fb))
						continue
					}
				}
				return validated, 0, nil
			}

			if turn >= softCutoff {
				if req.OnProgress != nil {
					req.OnProgress("接近工具轮次上限，引导模型汇总提交结果…")
				}
				messages = append(messages, makeToolTextResult(tc, false, "已达到本次任务的工具调用轮次上限。请停止继续放大或验算，立即根据已有信息调用 submit_result 提交最终结果。"))
				continue
			}

			if limit, hasLimit := req.ToolBudgets[tc.ToolName]; hasLimit && toolCounts[tc.ToolName] >= limit {
				messages = append(messages, makeToolTextResult(tc, false, fmt.Sprintf("已达到工具 %s 的调用次数上限（最多 %d 次）。请停止继续调用，直接调用 submit_result 提交最终结果。", tc.ToolName, limit)))
				continue
			}
			toolCounts[tc.ToolName]++

			if req.ExecuteTool == nil {
				messages = append(messages, makeToolTextResult(tc, true, "未注册工具执行器，请直接调用 submit_result 提交结果。"))
				continue
			}

			msg, execErr := runExternalTool(ctx, req.ExecuteTool, tc, toolCallsMeta)
			if execErr != nil {
				return nil, 0, execErr
			}
			messages = append(messages, msg)
		}
	}

	if strings.TrimSpace(lastAssistantText) == "" {
		return nil, 0, errors.New("模型未提交结果且未返回文本")
	}
	fallback, err := ExtractJSONFallback(lastAssistantText)
	if err != nil {
		return nil, 0, err
	}
	if req.Validate != nil {
		validated, valErr := req.Validate(fallback)
		if valErr != nil {
			return nil, 0, valErr
		}
		return validated, 0, nil
	}
	return fallback, 0, nil
}

func makeToolTextResult(tc ContentBlock, isErr bool, text string) Message {
	return Message{
		Role:       "tool_result",
		ToolCallID: tc.ToolCallID,
		ToolName:   tc.ToolName,
		IsError:    isErr,
		Content:    []ContentBlock{{Type: "text", Text: text}},
	}
}

func streamTurnWithRetry(ctx context.Context, adapter StreamAdapter, client *http.Client, req StreamRequest) (*StreamResult, error) {
	maxRetries := DefaultPerTurnStreamRetries
	baseDelay := time.Duration(DefaultPerTurnRetryBaseMs) * time.Millisecond
	for attempt := 0; ; attempt++ {
		callStart := time.Now()
		res, err := adapter.Stream(ctx, client, req)
		if err == nil && (res == nil || res.StopReason != StopReasonError) {
			return res, nil
		}
		if ctx.Err() != nil || attempt >= maxRetries || time.Since(callStart) >= 120*time.Second {
			return res, err
		}
		retryable := false
		if err != nil {
			retryable = IsTransientError(err)
		} else if res != nil && res.StopReason == StopReasonError {
			pe := SanitizeUpstreamError(res.ErrorMessage, req.Config.APIKey, res.HTTPStatus)
			retryable = IsTransientError(pe)
		}
		if !retryable {
			return res, err
		}
		delay := baseDelay << attempt
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}

func runExternalTool(ctx context.Context, exec ToolExecutor, tc ContentBlock, meta *[]ToolCallMeta) (Message, error) {
	t0 := time.Now()
	out, err := exec(ctx, tc.ToolName, tc.Arguments)
	durMs := time.Since(t0).Milliseconds()
	if err != nil {
		if ctx.Err() != nil {
			return Message{}, ctx.Err()
		}
		errMsg := truncateRunes(err.Error(), MaxValidationFeedbackChars)
		*meta = append(*meta, ToolCallMeta{
			Tool:       tc.ToolName,
			Summary:    "调用失败: " + truncateRunes(errMsg, 80),
			DurationMs: durMs,
		})
		return makeToolTextResult(tc, true, fmt.Sprintf("工具 %s 调用失败（%s），请检查参数后重试或直接提交。", tc.ToolName, errMsg)), nil
	}
	summary := out.Summary
	if summary == "" {
		if out.ImageData != "" {
			summary = "返回高清裁切图"
		} else {
			summary = "返回工具结果"
		}
	}
	*meta = append(*meta, ToolCallMeta{
		Tool:       tc.ToolName,
		Summary:    truncateRunes(summary, 400),
		DurationMs: durMs,
	})
	var blocks []ContentBlock
	if txt := truncateRunes(out.Text, MaxToolTextOutputChars); txt != "" {
		blocks = append(blocks, ContentBlock{Type: "text", Text: txt})
	} else if out.ImageData != "" {
		blocks = append(blocks, ContentBlock{Type: "text", Text: "已返回高清放大切片。"})
	}
	if out.ImageData != "" {
		mime := out.ImageMime
		if mime == "" {
			mime = "image/jpeg"
		}
		blocks = append(blocks, ContentBlock{Type: "image", MimeType: mime, Data: out.ImageData})
	}
	return Message{
		Role:       "tool_result",
		ToolCallID: tc.ToolCallID,
		ToolName:   tc.ToolName,
		IsError:    out.IsError,
		Content:    blocks,
	}, nil
}
