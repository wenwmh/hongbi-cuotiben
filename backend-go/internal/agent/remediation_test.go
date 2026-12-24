package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func TestSSEMemoryLimitsAndNonSSEJSONRejection(t *testing.T) {
	t.Run("event byte budget rejects oversized multi-line SSE event", func(t *testing.T) {
		chunk := strings.Repeat("a", 512*1024)
		var b strings.Builder
		for i := 0; i < 10; i++ {
			b.WriteString("data: ")
			b.WriteString(chunk)
			b.WriteByte('\n')
		}
		b.WriteByte('\n')
		err := ReadSSEEvents(context.Background(), strings.NewReader(b.String()), func(_ SSEEvent) error { return nil })
		var pe *ProviderError
		if !errors.As(err, &pe) || pe.Status != 502 {
			t.Fatalf("expected fixed *ProviderError on oversized SSE event, got %v", err)
		}
	})

	t.Run("stream byte budget rejects endless stream", func(t *testing.T) {
		// Repeatedly feed valid 64 KiB SSE events until > 16 MiB total stream cap triggers.
		payload := "data: " + strings.Repeat("x", 64*1024) + "\n\n"
		pr, pw := io.Pipe()
		go func() {
			defer pw.Close()
			for i := 0; i < 300; i++ {
				if _, werr := io.WriteString(pw, payload); werr != nil {
					return
				}
			}
		}()
		err := ReadSSEEvents(context.Background(), pr, func(_ SSEEvent) error { return nil })
		_ = pr.Close()
		var pe *ProviderError
		if !errors.As(err, &pe) || pe.Status != 502 {
			t.Fatalf("expected *ProviderError on stream byte budget exceeded, got %v", err)
		}
	})

	t.Run("HTTP 200 non-error application/json returns clear error instead of silent drop", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"hello"}}]}`))
		}))
		defer srv.Close()

		_, err := doStreamPOST(context.Background(), srv.Client(), srv.URL, nil, []byte(`{}`), "sk-secret")
		var pe *ProviderError
		if !errors.As(err, &pe) || pe.Status != 502 || !strings.Contains(pe.Message, "非流式") {
			t.Fatalf("expected non-SSE JSON *ProviderError, got %v", err)
		}
	})
}

func TestInfraNetguardAndTransportErrorRedaction(t *testing.T) {
	opts := DefaultInfraNetguardOptions("http://py-tools.internal:18010", 9083)
	wantPorts := []uint16{5432, 6379, 8010, 8082, 8083, 9083, 18010}
	for _, wp := range wantPorts {
		found := false
		for _, p := range opts.BlockedPorts {
			if p == wp {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected port %d in BlockedPorts, got %v", wp, opts.BlockedPorts)
		}
	}
	if len(opts.BlockedOrigins) != 1 || opts.BlockedOrigins[0] != "http://py-tools.internal:18010" {
		t.Fatalf("unexpected BlockedOrigins: %v", opts.BlockedOrigins)
	}

	gw := NewModelGateway(netguard.Options{})
	if len(gw.NetGuardOpts.BlockedPorts) < 5 {
		t.Fatalf("NewModelGateway must enforce default infra ports when empty, got %v", gw.NetGuardOpts.BlockedPorts)
	}

	// Transport error MUST NOT leak internal IP:port or URL.
	rawErr := &url.Error{
		Op:  "Post",
		URL: "http://10.0.12.8:11434/v1/chat/completions",
		Err: &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connect: connection refused")},
	}
	pe := ClassifyTransportError(rawErr, "sk-super-secret")
	if strings.Contains(pe.Message, "10.0.12.8") || strings.Contains(pe.Message, "11434") || strings.Contains(pe.Message, "chat/completions") {
		t.Fatalf("ClassifyTransportError leaked internal network info: %q", pe.Message)
	}

	// JSON top-level error with string code maps cleanly and never leaks raw message.
	topErr := ExtractJSONTopLevelError([]byte(`{"error":{"type":"insufficient_quota","message":"org-secret balance=$123"}}`), "sk-1")
	if topErr == nil || topErr.Status != 429 || strings.Contains(topErr.Message, "org-secret") {
		t.Fatalf("expected sanitized 429 error without raw leak, got %+v", topErr)
	}
	unknownTopErr := ExtractJSONTopLevelError([]byte(`{"error":{"code":"WEIRD_INTERNAL","message":"secret upstream trace"}}`), "sk-1")
	if unknownTopErr == nil || unknownTopErr.Status != 502 || strings.Contains(unknownTopErr.Message, "secret upstream") {
		t.Fatalf("expected default 502 error without raw leak, got %+v", unknownTopErr)
	}

	// Pre-connect retry permits netguard.ErrDNSLookupFailed but rejects private address guard.
	dnsGuardErr := &netguard.ProviderURLError{Message: "dns fail", Cause: fmt.Errorf("%w: nxdomain", netguard.ErrDNSLookupFailed)}
	if !IsRetryablePreConnectError(context.Background(), dnsGuardErr) {
		t.Fatal("expected ErrDNSLookupFailed to be retryable pre-connect")
	}
	privGuardErr := &netguard.ProviderURLError{Message: "private", Cause: netguard.ErrPrivateAddress}
	if IsRetryablePreConnectError(context.Background(), privGuardErr) {
		t.Fatal("private address guard error must NOT be retried")
	}
}

func TestProtocolFidelity_ParallelToolImages_RedactedThinking_GeminiSig_ResponsesCutoff(t *testing.T) {
	t.Run("openai-completions flushes all tool messages before merged user image message", func(t *testing.T) {
		msgs := []Message{
			{Role: "user", Content: []ContentBlock{{Type: "text", Text: "check"}}},
			{Role: "assistant", Content: []ContentBlock{
				{Type: "tool_call", ToolCallID: "c1", ToolName: "crop_and_zoom", Arguments: json.RawMessage(`{"page":1}`)},
				{Type: "tool_call", ToolCallID: "c2", ToolName: "crop_and_zoom", Arguments: json.RawMessage(`{"page":2}`)},
			}},
			{Role: "tool_result", ToolCallID: "c1", ToolName: "crop_and_zoom", Content: []ContentBlock{
				{Type: "text", Text: "img1"}, {Type: "image", MimeType: "image/jpeg", Data: "AAA"},
			}},
			{Role: "tool_result", ToolCallID: "c2", ToolName: "crop_and_zoom", Content: []ContentBlock{
				{Type: "text", Text: "img2"}, {Type: "image", MimeType: "image/jpeg", Data: "BBB"},
			}},
		}
		out := buildOpenAICompletionsMessages("sys", msgs, ImageDetailHigh, false)
		// Expected roles: system, user, assistant, tool(c1), tool(c2), user(2 images)
		roles := make([]string, len(out))
		for i, m := range out {
			roles[i] = fmt.Sprint(m["role"])
		}
		want := "system,user,assistant,tool,tool,user"
		if strings.Join(roles, ",") != want {
			t.Fatalf("expected role sequence %q, got %q", want, strings.Join(roles, ","))
		}
	})

	t.Run("anthropic preserves and replays redacted_thinking + adaptive for sonnet-4-6", func(t *testing.T) {
		var gotBody map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &gotBody)
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w,
				"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"ENC_BLOB_999\"}}\n\n"+
					"event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_1\",\"name\":\"submit_result\"}}\n\n"+
					"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"ok\\\":true}\"}}\n\n"+
					"event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n",
			)
		}))
		defer srv.Close()

		adapter := &AnthropicMessagesAdapter{}
		res, err := adapter.Stream(context.Background(), srv.Client(), StreamRequest{
			Config: ModelConfig{
				API: providers.APIAnthropicMessages, BaseURL: srv.URL,
				Model: "claude-sonnet-4-6", APIKey: "sk-ant",
			},
			Messages: []Message{
				{Role: "user", Content: []ContentBlock{{Type: "text", Text: "go"}}},
				{Role: "assistant", Content: []ContentBlock{
					{Type: "redacted_thinking", Data: "PREV_ENC"},
					{Type: "tool_call", ToolCallID: "t0", ToolName: "verify_math", Arguments: json.RawMessage(`null`)},
				}},
				{Role: "tool_result", ToolCallID: "t0", ToolName: "verify_math", Content: []ContentBlock{{Type: "text", Text: "ok"}}},
			},
			MaxTokens: 2048,
			Thinking:  providers.ThinkingHigh,
		})
		if err != nil {
			t.Fatalf("anthropic stream failed: %v", err)
		}
		if len(res.Blocks) < 2 || res.Blocks[0].Type != "redacted_thinking" || res.Blocks[0].Data != "ENC_BLOB_999" {
			t.Fatalf("expected redacted_thinking preserved, got %+v", res.Blocks)
		}
		if th, ok := gotBody["thinking"].(map[string]any); !ok || th["type"] != "adaptive" {
			t.Fatalf("expected adaptive thinking for claude-sonnet-4-6, got %v", gotBody["thinking"])
		}
		reqJSON, _ := json.Marshal(gotBody["messages"])
		if !strings.Contains(string(reqJSON), `"type":"redacted_thinking"`) || !strings.Contains(string(reqJSON), `"data":"PREV_ENC"`) {
			t.Fatalf("expected redacted_thinking replayed in messages: %s", string(reqJSON))
		}
		if !strings.Contains(string(reqJSON), `"input":{}`) {
			t.Fatalf("expected null tool args coerced to empty object {}: %s", string(reqJSON))
		}
	})

	t.Run("google preserves textless thoughtSignature and responses detects abrupt stream cutoff", func(t *testing.T) {
		srvG := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w,
				"data: {\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"thoughtSignature\":\"sig_only_123\"},{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}\n\n",
			)
		}))
		defer srvG.Close()

		resG, err := (&GoogleGenAIAdapter{}).Stream(context.Background(), srvG.Client(), StreamRequest{
			Config:   ModelConfig{API: providers.APIGoogleGenAI, BaseURL: srvG.URL + "/v1beta", Model: "gemini-2.5-flash", APIKey: "k"},
			Messages: []Message{{Role: "user", Content: []ContentBlock{{Type: "text", Text: "hi"}}}},
		})
		if err != nil || len(resG.Blocks) != 2 || resG.Blocks[0].ThoughtSignature != "sig_only_123" {
			t.Fatalf("expected textless thoughtSignature preserved, got err=%v blocks=%+v", err, resG.Blocks)
		}

		srvR := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n")
		}))
		defer srvR.Close()

		resR, err := (&OpenAIResponsesAdapter{}).Stream(context.Background(), srvR.Client(), StreamRequest{
			Config:   ModelConfig{API: providers.APIOpenAIResponses, BaseURL: srvR.URL, Model: "gpt-4o", APIKey: "k"},
			Messages: []Message{{Role: "user", Content: []ContentBlock{{Type: "text", Text: "hi"}}}},
		})
		if err != nil || resR.StopReason != StopReasonError {
			t.Fatalf("expected StopReasonError on abrupt responses stream cutoff, got err=%v res=%+v", err, resR)
		}
	})
}

func TestLatexRepairThinkingAndPyMathToolSchema(t *testing.T) {
	// Valid JSON with real newlines before u=, equal, natural MUST NOT be corrupted.
	validJSON := `{"stem":"已知：\nu = 2x\nequal sides\nnatural number"}`
	parsed, ok := ParseJSONWithLatexRepair(validJSON)
	if !ok {
		t.Fatal("valid JSON failed to parse")
	}
	stem := parsed.(map[string]any)["stem"].(string)
	if strings.Contains(stem, `\nu`) || strings.Contains(stem, `\nequal`) || strings.Contains(stem, `\nnatural`) {
		t.Fatalf("RepairLatexControlChars corrupted valid newlines: %q", stem)
	}

	// Fallback repair preserves \nequal word boundary while still rescuing \neq 0.
	broken := `{"s":"\alpha \neq 0 and line\nequal"}`
	parsed2, ok := ParseJSONWithLatexRepair(broken)
	if !ok {
		t.Fatal("broken JSON failed fallback repair")
	}
	s2 := parsed2.(map[string]any)["s"].(string)
	if !strings.Contains(s2, `\neq 0`) || strings.Contains(s2, `\nequal`) {
		t.Fatalf("unexpected fallback repair result: %q", s2)
	}

	// Unknown model xhigh -> high; unknown capLevel ignored.
	lv, err := ClampThinkingLevel(ModelConfig{
		API: providers.APIOpenAICompletions, BaseURL: "https://custom.example.com/v1",
		Model: "my-unknown-model-v1", Thinking: providers.ThinkingXHigh,
	}, "nonexistent-cap")
	if err != nil || lv != providers.ThinkingHigh {
		t.Fatalf("expected unknown model xhigh->high and unknown cap ignored, got lv=%q err=%v", lv, err)
	}

	// run_python_math uses "script" parameter matching py-tools /math/script ConfigDict(extra='forbid').
	defs, _ := BuildPyToolsSet(PyToolsBridgeConfig{})
	foundScript := false
	for _, d := range defs {
		if d.Name == "run_python_math" {
			props := d.Parameters["properties"].(map[string]any)
			if _, ok := props["script"]; !ok {
				t.Fatalf("run_python_math must declare 'script', got %v", props)
			}
			if _, hasCode := props["code"]; hasCode {
				t.Fatalf("run_python_math must not declare legacy 'code', got %v", props)
			}
			foundScript = true
		}
	}
	if !foundScript {
		t.Fatal("run_python_math tool definition missing")
	}
}
