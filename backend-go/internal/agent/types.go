package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"time"
)

const (
	CacheReadCostMultiplier       = 0.1
	DefaultMaxTokens              = 32768
	ConservativeUnknownMaxTokens  = 16384
	MinGoogleOutputHeadroom       = 1024
	MinGoogleThinkingBudget       = 128
	DefaultMaxCropCalls           = 4
	MaxToolTextOutputChars        = 4000
	MaxValidationFeedbackChars    = 1800
	MaxSubmitValidationRetries    = 2
	DefaultPerTurnStreamRetries   = 2
	DefaultPerTurnRetryBaseMs     = 600
	DefaultPreConnectMaxRetries   = 2
	DefaultPreConnectBaseDelayMs  = 250
	DefaultAgentCallTimeout       = 180 * time.Second
	DefaultEmbeddingMaxInputChars = 8000
	EmbeddingDim                  = 1536
	LocalEmbeddingSpace           = "lexical_hash:v3:1536"
)

// ImageDetail controls vision detail sent to OpenAI-compatible APIs.
type ImageDetail string

const (
	ImageDetailLow  ImageDetail = "low"
	ImageDetailHigh ImageDetail = "high"
	ImageDetailAuto ImageDetail = "auto"
)

// ModelConfig carries decrypted runtime credentials and billing metadata for one provider.
type ModelConfig struct {
	ProviderID     string
	Model          string
	API            string
	BaseURL        string
	APIKey         string
	Admin          bool
	InputCost      float64
	OutputCost     float64
	EmbeddingModel string
	Thinking       string
}

// PageImage is an inline base64 image passed into multimodal agent prompts.
type PageImage struct {
	Page     int
	Data     string
	MimeType string
	Label    string
}

// ContentBlock is a single multimodal or reasoning block inside a conversation message.
type ContentBlock struct {
	Type             string          `json:"type"` // "text" | "image" | "thinking" | "redacted_thinking" | "tool_call"
	Text             string          `json:"text,omitempty"`
	MimeType         string          `json:"mimeType,omitempty"`
	Data             string          `json:"data,omitempty"`
	Thinking         string          `json:"thinking,omitempty"`
	Signature        string          `json:"signature,omitempty"`
	ToolCallID       string          `json:"toolCallId,omitempty"`
	ToolName         string          `json:"toolName,omitempty"`
	Arguments        json.RawMessage `json:"arguments,omitempty"`
	ThoughtSignature string          `json:"thoughtSignature,omitempty"`
}

// Message is one turn in the interleaved ReAct conversation.
type Message struct {
	Role       string // "user" | "assistant" | "tool_result"
	Content    []ContentBlock
	ToolCallID string
	ToolName   string
	IsError    bool
}

// ToolDef declares a callable tool exposed to the LLM.
type ToolDef struct {
	Name        string
	Description string
	Parameters  map[string]any
}

// ToolOutput is returned by a ToolExecutor.
type ToolOutput struct {
	Text      string
	ImageData string
	ImageMime string
	Summary   string
	IsError   bool
}

// ToolExecutor executes a named tool call during the ReAct loop.
type ToolExecutor func(ctx context.Context, name string, args json.RawMessage) (ToolOutput, error)

// Usage tracks token consumption for one model turn or whole session.
type Usage struct {
	InputTokens       int64
	CachedInputTokens int64
	CacheWriteTokens  int64
	OutputTokens      int64
	TotalTokens       int64
}

// ToolCallMeta summarizes one executed tool invocation for ai_meta auditing.
type ToolCallMeta struct {
	Tool       string `json:"tool"`
	Summary    string `json:"summary"`
	DurationMs int64  `json:"durationMs"`
}

// AIMeta captures exact token usage, USD cost, latency, and tool call traces.
type AIMeta struct {
	CallID            string         `json:"callId"`
	Model             string         `json:"model"`
	DurationMs        int64          `json:"durationMs"`
	InputTokens       int64          `json:"inputTokens"`
	CachedInputTokens int64          `json:"cachedInputTokens,omitempty"`
	OutputTokens      int64          `json:"outputTokens"`
	CostUsd           float64        `json:"costUsd"`
	ToolCalls         []ToolCallMeta `json:"toolCalls,omitempty"`
}

// StopReason classifies why an LLM stream turn finished.
type StopReason string

const (
	StopReasonStop    StopReason = "stop"
	StopReasonToolUse StopReason = "toolUse"
	StopReasonLength  StopReason = "length"
	StopReasonError   StopReason = "error"
	StopReasonAborted StopReason = "aborted"
)

// StreamRequest is the protocol-agnostic input passed to a StreamAdapter.
type StreamRequest struct {
	Config         ModelConfig
	SystemPrompt   string
	PromptCacheKey string
	Messages       []Message
	Tools          []ToolDef
	MaxTokens      int
	Thinking       string
	ImageDetail    ImageDetail
}

// StreamResult is the fully assembled assistant turn from one streaming HTTP call.
type StreamResult struct {
	Blocks       []ContentBlock
	Usage        Usage
	StopReason   StopReason
	ErrorMessage string
	HTTPStatus   int
	RawError     string
}

// StreamAdapter implements one upstream LLM wire protocol over SSE streaming.
type StreamAdapter interface {
	Stream(ctx context.Context, client *http.Client, req StreamRequest) (*StreamResult, error)
}

// RunRequest configures one end-to-end ReActEngine execution.
type RunRequest struct {
	Config               ModelConfig
	SystemPrompt         string
	UserPrompt           string
	Pages                []PageImage
	References           []PageImage
	PageLabelPrefix      string
	ReferenceLabelPrefix string
	OutputSchema         map[string]any
	Tools                []ToolDef
	ExecuteTool          ToolExecutor
	MaxTokens            int
	MaxTurns             int
	ToolBudgets          map[string]int
	MinThinking          string
	MaxThinking          string
	PromptCacheKey       string
	ImageDetail          ImageDetail
	Validate             func(raw any) (any, error)
	OnMeta               func(meta AIMeta)
	OnProgress           func(text string)
}

// RunResult is the validated output plus telemetry from ReActEngine.Run.
type RunResult struct {
	Data any
	Meta AIMeta
}
