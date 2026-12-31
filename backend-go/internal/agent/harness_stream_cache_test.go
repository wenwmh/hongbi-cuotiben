package agent_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
)

// @regression HB-REG-P0-HARNESS-20261231
func TestOpenAICompletionsPromptCacheKeyFallbackNoReasoningEchoAndCutoff(t *testing.T) {
	ctx := context.Background()

	// 1. Verify prompt_cache_key is sent, 400 rejection falls back cleanly,
	//    abrupt empty finish_reason triggers per-turn stream retry, and reasoning_content is NOT echoed on gpt-6.3-astra.
	var callNum atomic.Int32
	var sawCacheKeyFirstCall atomic.Bool
	var sawCacheKeyRetry atomic.Bool
	var leakedReasoningEcho atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode request: %v", err)
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		_, hasCacheKey := body["prompt_cache_key"]
		msgs, _ := body["messages"].([]any)
		for _, m := range msgs {
			mm, _ := m.(map[string]any)
			if mm["role"] == "assistant" {
				if rc, exists := mm["reasoning_content"]; exists && rc != "" && rc != nil {
					leakedReasoningEcho.Store(true)
				}
			}
		}

		n := callNum.Add(1)
		switch n {
		case 1:
			// First call carries prompt_cache_key; simulate picky gateway 400 rejecting prompt_cache_key.
			sawCacheKeyFirstCall.Store(hasCacheKey)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"Unknown parameter: 'prompt_cache_key'"}}`))
		case 2:
			// Immediate fallback without prompt_cache_key; simulate abrupt mid-stream cutoff (no finish_reason).
			sawCacheKeyRetry.Store(hasCacheKey)
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"secret-cot\",\"content\":\"half\"}}]}\n\n")
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		case 3:
			// Per-turn transient retry succeeds with a tool call + reasoning_content.
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"internal-geometry-cot\",\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"ping_tool\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":50,\"prompt_tokens_details\":{\"cached_tokens\":800}}}\n\n")
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		default:
			// Turn 2 submits final result; verify reasoning_content from Turn 1 was NOT echoed in messages!
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_2\",\"type\":\"function\",\"function\":{\"name\":\"submit_result\",\"arguments\":\"{\\\"ok\\\":true}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":1100,\"completion_tokens\":30,\"prompt_tokens_details\":{\"cached_tokens\":1024}}}\n\n")
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		}
	}))
	defer srv.Close()

	gw := agent.NewModelGateway(netguard.Options{})
	gw.HTTPClientOverride = srv.Client()
	eng := agent.NewReActEngine(gw)
	res, err := eng.Run(ctx, agent.RunRequest{
		Config: agent.ModelConfig{
			API:     "openai-completions",
			BaseURL: srv.URL,
			APIKey:  "test-key",
			Model:   "gpt-6.3-astra",
		},
		PromptCacheKey: "hb:grade:batch-faa68d66",
		SystemPrompt:   "test grading harness",
		UserPrompt:     "grade paper",
		OutputSchema: map[string]any{
			"type":       "object",
			"properties": map[string]any{"ok": map[string]any{"type": "boolean"}},
			"required":   []string{"ok"},
		},
		Tools: []agent.ToolDef{{
			Name:        "ping_tool",
			Description: "test tool",
			Parameters:  map[string]any{"type": "object", "properties": map[string]any{}},
		}},
		ExecuteTool: func(_ context.Context, _ string, _ json.RawMessage) (agent.ToolOutput, error) {
			return agent.ToolOutput{Text: "pong", Summary: "ping ok"}, nil
		},
	})
	if err != nil {
		t.Fatalf("ReActEngine.Run failed: %v", err)
	}
	if !sawCacheKeyFirstCall.Load() {
		t.Fatal("expected prompt_cache_key on initial OpenAI completions request")
	}
	if sawCacheKeyRetry.Load() {
		t.Fatal("expected 400 fallback retry to strip prompt_cache_key")
	}
	if leakedReasoningEcho.Load() {
		t.Fatal("gpt-6.3-astra must NOT echo plaintext reasoning_content into assistant messages")
	}
	if res.Meta.CachedInputTokens != 1824 {
		t.Fatalf("expected aggregated cached tokens 1824, got %d", res.Meta.CachedInputTokens)
	}
}

// @regression HB-REG-P0-HARNESS-20261231
func TestSubmitValidationRetryBoundedAndAudited(t *testing.T) {
	var turns atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := turns.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"sub_%d\",\"type\":\"function\",\"function\":{\"name\":\"submit_result\",\"arguments\":\"{\\\"score\\\":999}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":500,\"completion_tokens\":20}}\n\n", n)
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()

	gw := agent.NewModelGateway(netguard.Options{})
	gw.HTTPClientOverride = srv.Client()
	eng := agent.NewReActEngine(gw)
	var captured agent.AIMeta
	_, err := eng.Run(context.Background(), agent.RunRequest{
		Config: agent.ModelConfig{
			API:     "openai-completions",
			BaseURL: srv.URL,
			APIKey:  "test-key",
			Model:   "gpt-6.3-astra",
		},
		SystemPrompt: "bounded retry test",
		UserPrompt:   "run",
		MaxTurns:     10,
		OutputSchema: map[string]any{"type": "object"},
		Validate: func(_ any) (any, error) {
			return nil, fmt.Errorf("rubric sum mismatch")
		},
		OnMeta: func(m agent.AIMeta) { captured = m },
	})
	if err == nil || !strings.Contains(err.Error(), "模型连续提交未通过结构校验") {
		t.Fatalf("expected bounded submit_result validation error, got %v", err)
	}
	// Initial attempt + MaxSubmitValidationRetries (2) = 3 turns max (NOT 10!).
	if got := turns.Load(); got != 3 {
		t.Fatalf("expected submit_result validation loop bounded at 3 turns, got %d", got)
	}
	if len(captured.ToolCalls) != 3 || captured.ToolCalls[0].Tool != "submit_result" || !strings.Contains(captured.ToolCalls[0].Summary, "契约校验重试") {
		t.Fatalf("expected 3 audited submit_result retry records, got %+v", captured.ToolCalls)
	}
}
