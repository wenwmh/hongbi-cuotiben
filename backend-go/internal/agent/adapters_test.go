package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

func TestFourProtocolSSEAdaptersAndThoughtSignature(t *testing.T) {
	t.Run("openai-completions reasoning_content and max_tokens", func(t *testing.T) {
		var gotBody map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &gotBody)
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w,
				"data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"step1\"}}]}\n\n"+
					"data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"submit_result\",\"arguments\":\"{\\\"ok\\\":true}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n"+
					"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":50,\"prompt_tokens_details\":{\"cached_tokens\":20}}}\n\n"+
					"data: [DONE]\n\n",
			)
		}))
		defer srv.Close()

		adapter := &OpenAICompletionsAdapter{}
		res, err := adapter.Stream(context.Background(), srv.Client(), StreamRequest{
			Config: ModelConfig{
				API: providers.APIOpenAICompletions, BaseURL: srv.URL,
				Model: "deepseek-reasoner", APIKey: "sk-test-secret-1234",
			},
			SystemPrompt: "sys",
			Messages:     []Message{{Role: "user", Content: []ContentBlock{{Type: "text", Text: "hi"}}}},
			MaxTokens:    2048,
			Thinking:     providers.ThinkingHigh,
		})
		if err != nil {
			t.Fatalf("stream failed: %v", err)
		}
		if res.StopReason != StopReasonToolUse {
			t.Fatalf("expected toolUse, got %s", res.StopReason)
		}
		if _, hasMaxTokens := gotBody["max_tokens"]; !hasMaxTokens {
			t.Fatalf("non-official proxy must send max_tokens, got %v", gotBody)
		}
		if gotBody["reasoning_effort"] != "high" {
			t.Fatalf("expected reasoning_effort=high, got %v", gotBody["reasoning_effort"])
		}
		if res.Usage.InputTokens != 80 || res.Usage.CachedInputTokens != 20 || res.Usage.OutputTokens != 50 {
			t.Fatalf("unexpected usage: %+v", res.Usage)
		}
	})

	t.Run("openai-responses input_image detail and reasoning.effort", func(t *testing.T) {
		var gotBody map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &gotBody)
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w,
				"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"item\":{\"id\":\"item_1\",\"type\":\"function_call\",\"call_id\":\"fc_1\",\"name\":\"submit_result\"}}\n\n"+
					"event: response.function_call_arguments.delta\ndata: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"item_1\",\"delta\":\"{\\\"ans\\\":42}\"}\n\n"+
					"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":200,\"output_tokens\":40,\"input_tokens_details\":{\"cached_tokens\":50}}}}\n\n",
			)
		}))
		defer srv.Close()

		adapter := &OpenAIResponsesAdapter{}
		res, err := adapter.Stream(context.Background(), srv.Client(), StreamRequest{
			Config: ModelConfig{
				API: providers.APIOpenAIResponses, BaseURL: srv.URL,
				Model: "gpt-4o", APIKey: "sk-resp",
			},
			Messages: []Message{{
				Role: "user",
				Content: []ContentBlock{
					{Type: "text", Text: "check"},
					{Type: "image", MimeType: "image/jpeg", Data: "AAAA"},
				},
			}},
			MaxTokens:   1024,
			Thinking:    providers.ThinkingMedium,
			ImageDetail: ImageDetailLow,
		})
		if err != nil {
			t.Fatalf("responses stream failed: %v", err)
		}
		if res.StopReason != StopReasonToolUse || len(res.Blocks) != 1 || res.Blocks[0].ToolName != "submit_result" {
			t.Fatalf("unexpected responses result: %+v", res)
		}
		if reasoning, ok := gotBody["reasoning"].(map[string]any); !ok || reasoning["effort"] != "medium" {
			t.Fatalf("expected reasoning.effort=medium, got %v", gotBody["reasoning"])
		}
		inputJSON, _ := json.Marshal(gotBody["input"])
		if !strings.Contains(string(inputJSON), `"detail":"low"`) {
			t.Fatalf("expected input_image detail=low, got %s", string(inputJSON))
		}
	})

	t.Run("anthropic-messages thinking budget and cache_control", func(t *testing.T) {
		var gotBody map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &gotBody)
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w,
				"event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":120,\"cache_read_input_tokens\":30,\"cache_creation_input_tokens\":10}}}\n\n"+
					"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\"}}\n\n"+
					"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"pondering\"}}\n\n"+
					"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_1\",\"name\":\"submit_result\"}}\n\n"+
					"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"x\\\":1}\"}}\n\n"+
					"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":60}}\n\n",
			)
		}))
		defer srv.Close()

		adapter := &AnthropicMessagesAdapter{}
		res, err := adapter.Stream(context.Background(), srv.Client(), StreamRequest{
			Config: ModelConfig{
				API: providers.APIAnthropicMessages, BaseURL: srv.URL,
				Model: "claude-sonnet-4-5", APIKey: "sk-ant-123",
			},
			SystemPrompt: "sys",
			Messages:     []Message{{Role: "user", Content: []ContentBlock{{Type: "text", Text: "solve"}}}},
			MaxTokens:    4096,
			Thinking:     providers.ThinkingLow,
		})
		if err != nil {
			t.Fatalf("anthropic stream failed: %v", err)
		}
		if res.StopReason != StopReasonToolUse || res.Usage.CachedInputTokens != 30 || res.Usage.OutputTokens != 60 {
			t.Fatalf("unexpected anthropic result: %+v", res)
		}
		if th, ok := gotBody["thinking"].(map[string]any); !ok || th["type"] != "enabled" {
			t.Fatalf("expected thinking enabled, got %v", gotBody["thinking"])
		}
	})

	t.Run("google-genai thoughtSignature multi-turn replay and thoughtsTokenCount", func(t *testing.T) {
		var turn int32
		var secondReqBody string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			n := atomic.AddInt32(&turn, 1)
			w.Header().Set("Content-Type", "text/event-stream")
			if n == 1 {
				_, _ = fmt.Fprint(w,
					"data: {\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"hmm\",\"thoughtSignature\":\"sig_abc_123\"},{\"functionCall\":{\"name\":\"verify_math\",\"args\":{\"student_latex\":\"x\",\"reference_latex\":\"x\"}},\"thoughtSignature\":\"sig_call_456\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":100,\"candidatesTokenCount\":20,\"thoughtsTokenCount\":35}}\n\n",
				)
				return
			}
			secondReqBody = string(raw)
			_, _ = fmt.Fprint(w,
				"data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"submit_result\",\"args\":{\"stem\":\"\\frac{1}{2}\"}}}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":150,\"candidatesTokenCount\":25,\"thoughtsTokenCount\":10}}\n\n",
			)
		}))
		defer srv.Close()

		gw := NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
		gw.HTTPClientOverride = srv.Client()
		eng := NewReActEngine(gw)

		var gotMeta AIMeta
		res, err := eng.Run(context.Background(), RunRequest{
			Config: ModelConfig{
				API: providers.APIGoogleGenAI, BaseURL: srv.URL + "/v1beta",
				Model: "gemini-2.5-flash", APIKey: "AIzaTestKey9999999",
				InputCost: 1.0, OutputCost: 4.0,
			},
			SystemPrompt: "math",
			OutputSchema: map[string]any{"type": "object"},
			Tools:        []ToolDef{{Name: "verify_math", Description: "verify", Parameters: map[string]any{"type": "object"}}},
			ExecuteTool: func(_ context.Context, _ string, _ json.RawMessage) (ToolOutput, error) {
				return ToolOutput{Text: `{"equivalent":true}`}, nil
			},
			OnMeta: func(m AIMeta) { gotMeta = m },
		})
		if err != nil {
			t.Fatalf("google react failed: %v", err)
		}
		if !strings.Contains(secondReqBody, `"thoughtSignature":"sig_abc_123"`) ||
			!strings.Contains(secondReqBody, `"thoughtSignature":"sig_call_456"`) {
			t.Fatalf("second turn must replay thoughtSignature, got: %s", secondReqBody)
		}
		// Total output = (20+35) + (25+10) = 90
		if gotMeta.OutputTokens != 90 || res.Meta.OutputTokens != 90 {
			t.Fatalf("expected thoughtsTokenCount included (90), got %+v", gotMeta)
		}
	})
}

func TestReActSubmitSelfCorrectionLatexRepairAndSoftCutoff(t *testing.T) {
	var callNum int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt32(&callNum, 1)
		w.Header().Set("Content-Type", "text/event-stream")
		switch n {
		case 1:
			// Turn 1: calls external tool (allowed, below softCutoff=2 for maxTurns=4).
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"t1\",\"function\":{\"name\":\"crop_and_zoom\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n")
		case 2:
			// Turn 2: reaches softCutoff=2 -> engine returns nudge without invoking tool executor.
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"t2\",\"function\":{\"name\":\"crop_and_zoom\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n")
		case 3:
			// Turn 3: calls submit_result with invalid payload -> self-correction feedback returned.
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"t3\",\"function\":{\"name\":\"submit_result\",\"arguments\":\"{\\\"stem\\\":\\\"\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n")
		default:
			// Turn 4: calls submit_result with raw single-backslash LaTeX (\frac, \times, \begin, \right, \neq).
			rawToolArgs := `{"stem":"\frac{1}{2} \times \begin{matrix}a\end{matrix} \right) \neq 0"}`
			quoted, _ := json.Marshal(rawToolArgs)
			_, _ = fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"t4\",\"function\":{\"name\":\"submit_result\",\"arguments\":%s}}]},\"finish_reason\":\"tool_calls\"}]}\n\n", string(quoted))
		}
	}))
	defer srv.Close()

	gw := NewModelGateway(netguard.Options{AllowLoopbackForTest: true})
	gw.HTTPClientOverride = srv.Client()
	eng := NewReActEngine(gw)

	var execCount int32
	res, err := eng.Run(context.Background(), RunRequest{
		Config: ModelConfig{
			API: providers.APIOpenAICompletions, BaseURL: srv.URL, Model: "gpt-4o", APIKey: "sk-test",
		},
		OutputSchema: map[string]any{"type": "object"},
		Tools:        []ToolDef{{Name: "crop_and_zoom", Description: "crop", Parameters: map[string]any{"type": "object"}}},
		MaxTurns:     4, // SoftCutoff = 2
		ExecuteTool: func(_ context.Context, _ string, _ json.RawMessage) (ToolOutput, error) {
			atomic.AddInt32(&execCount, 1)
			return ToolOutput{Text: "ok"}, nil
		},
		Validate: func(raw any) (any, error) {
			m := raw.(map[string]any)
			stem, _ := m["stem"].(string)
			if strings.TrimSpace(stem) == "" {
				return nil, errors.New("stem 不能为空")
			}
			return stem, nil
		},
	})
	if err != nil {
		t.Fatalf("react loop failed: %v", err)
	}
	if atomic.LoadInt32(&execCount) != 1 {
		t.Fatalf("expected softCutoff to block 2nd tool call (execCount=1), got %d", execCount)
	}
	stem := res.Data.(string)
	for _, want := range []string{`\frac{1}{2}`, `\times`, `\begin{matrix}`, `\right)`, `\neq 0`} {
		if !strings.Contains(stem, want) {
			t.Fatalf("expected repaired LaTeX to contain %q, got %q", want, stem)
		}
	}
}

func TestEmbedTextRemoteAndLocalFallback(t *testing.T) {
	pySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/embed/local" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"embedding":[1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"engine":"fastembed-bge"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer pySrv.Close()

	pyClient, err := pytools.NewClient(pytools.Config{BaseURL: pySrv.URL})
	if err != nil {
		t.Fatal(err)
	}
	vec, space, err := EmbedText(context.Background(), nil, pyClient, nil, "auto", "二次函数顶点坐标")
	if err != nil {
		t.Fatalf("EmbedText py-tools fallback failed: %v", err)
	}
	if len(vec) != EmbeddingDim || space != LocalEmbeddingSpace {
		t.Fatalf("expected untrusted engine to be ignored, got dim=%d space=%q", len(vec), space)
	}

	// Offline deterministic fallback when py-tools is nil.
	vec2, space2, err := EmbedText(context.Background(), nil, nil, nil, "local", "勾股定理 $a^2+b^2=c^2$")
	if err != nil || len(vec2) != EmbeddingDim || space2 != LocalEmbeddingSpace {
		t.Fatalf("local fallback failed: err=%v dim=%d space=%q", err, len(vec2), space2)
	}
}
