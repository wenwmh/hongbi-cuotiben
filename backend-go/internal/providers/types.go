package providers

import (
	"errors"
	"net/http"
)

const (
	APIOpenAICompletions = "openai-completions"
	APIOpenAIResponses   = "openai-responses"
	APIAnthropicMessages = "anthropic-messages"
	APIGoogleGenAI       = "google-generative-ai"

	ThinkingOff     = "off"
	ThinkingMinimal = "minimal"
	ThinkingLow     = "low"
	ThinkingMedium  = "medium"
	ThinkingHigh    = "high"
	ThinkingXHigh   = "xhigh"
	ThinkingMax     = "max"

	SourceModelsDev  = "models_dev"
	SourceOpenRouter = "openrouter"
	SourceLiteLLM    = "litellm"
	SourceCustom     = "custom"

	MaxThinkingUnavailableMsg = "当前模型与接口未确认支持 max，请选择其他推理强度或更换模型。"

	isoTimeMillis = "2006-01-02T15:04:05.000Z"
)

var thinkingOrder = []string{
	ThinkingOff,
	ThinkingMinimal,
	ThinkingLow,
	ThinkingMedium,
	ThinkingHigh,
	ThinkingXHigh,
	ThinkingMax,
}

func ValidModelAPI(api string) bool {
	switch api {
	case APIOpenAICompletions, APIOpenAIResponses, APIAnthropicMessages, APIGoogleGenAI:
		return true
	default:
		return false
	}
}

func ValidThinkingLevel(level string) bool {
	for _, lv := range thinkingOrder {
		if lv == level {
			return true
		}
	}
	return false
}

func ValidCatalogSource(source string) bool {
	switch source {
	case SourceModelsDev, SourceOpenRouter, SourceLiteLLM, SourceCustom:
		return true
	default:
		return false
	}
}

// StatusError carries an HTTP status code and user-facing Chinese error message.
type StatusError struct {
	Status  int
	Message string
}

func (e *StatusError) Error() string { return e.Message }

func errBad(msg string) error       { return &StatusError{Status: http.StatusBadRequest, Message: msg} }
func errForbidden(msg string) error { return &StatusError{Status: http.StatusForbidden, Message: msg} }
func errNotFound(msg string) error  { return &StatusError{Status: http.StatusNotFound, Message: msg} }
func errConflict(msg string) error  { return &StatusError{Status: http.StatusConflict, Message: msg} }
func errBadGateway(msg string) error {
	return &StatusError{Status: http.StatusBadGateway, Message: msg}
}
func errRateLimit(msg string) error {
	return &StatusError{Status: http.StatusTooManyRequests, Message: msg}
}
func errServiceUnavailable(msg string) error {
	return &StatusError{Status: http.StatusServiceUnavailable, Message: msg}
}

// IsStatusError unwraps StatusError for HTTP error translation.
func IsStatusError(err error) (*StatusError, bool) {
	var se *StatusError
	if errors.As(err, &se) {
		return se, true
	}
	return nil, false
}

// Actor identifies the authenticated caller.
type Actor struct {
	ID   string
	Role string
}

// AuxCall mirrors httpx.AuxCall without importing httpx.
type AuxCall struct {
	CallID            string
	Model             string
	InputTokens       int64
	CachedInputTokens int64
	OutputTokens      int64
	CostUsd           float64
}

// ProviderView matches @hongbi/schema provider (never includes encryptedKey or apiKey).
type ProviderView struct {
	ID             string  `json:"id"`
	OwnerID        string  `json:"ownerId"`
	Name           string  `json:"name"`
	API            string  `json:"api"`
	BaseURL        string  `json:"baseUrl"`
	Model          string  `json:"model"`
	Thinking       string  `json:"thinking"`
	EmbeddingModel *string `json:"embeddingModel"`
	Shared         bool    `json:"shared"`
	InputCost      float64 `json:"inputCost"`
	OutputCost     float64 `json:"outputCost"`
	CreatedAt      string  `json:"createdAt"`
	HasAPIKey      bool    `json:"hasApiKey"`
	LastTestStatus *string `json:"lastTestStatus,omitempty"`
	LastTestedAt   *string `json:"lastTestedAt,omitempty"`
	VisionVerified *bool   `json:"visionVerified,omitempty"`
	VisionTestedAt *string `json:"visionTestedAt,omitempty"`
	ProbeStale     bool    `json:"probeStale"`
}

// TestProviderResponse matches POST /api/providers/{id}/test response (#119).
type TestProviderResponse struct {
	OK          bool   `json:"ok"`
	TextOK      bool   `json:"textOk"`
	VisionOK    *bool  `json:"visionOk,omitempty"`
	VisionError string `json:"visionError,omitempty"`
	TestedAt    string `json:"testedAt"`
	ProbeStale  bool   `json:"probeStale"`
}

// CapabilityResult matches POST /api/providers/capabilities response.
type CapabilityResult struct {
	SupportsMax     bool     `json:"supportsMax"`
	SupportedLevels []string `json:"supportedLevels"`
	RestrictedTasks []string `json:"restrictedTasks"`
}

// ModelCatalogEntry matches @hongbi/schema modelCatalogEntry.
type ModelCatalogEntry struct {
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	Provider          string   `json:"provider"`
	InputCost         float64  `json:"inputCost"`
	OutputCost        float64  `json:"outputCost"`
	CacheReadCost     *float64 `json:"cacheReadCost,omitempty"`
	SupportsVision    *bool    `json:"supportsVision,omitempty"`
	SupportsReasoning *bool    `json:"supportsReasoning,omitempty"`
	IsEmbedding       *bool    `json:"isEmbedding,omitempty"`
	ContextWindow     *int     `json:"contextWindow,omitempty"`
	Source            string   `json:"source"`
}

// ModelCatalogSnapshot matches @hongbi/schema modelCatalogSnapshot.
type ModelCatalogSnapshot struct {
	Source       string              `json:"source"`
	SourceURL    string              `json:"sourceUrl"`
	UpdatedAt    string              `json:"updatedAt"`
	ModelCount   int                 `json:"modelCount"`
	FallbackUsed bool                `json:"fallbackUsed"`
	Entries      []ModelCatalogEntry `json:"entries"`
}

// ModelCatalogSyncSummary matches POST /api/admin/model-catalog/sync response.
type ModelCatalogSyncSummary struct {
	Source       string `json:"source"`
	SourceURL    string `json:"sourceUrl"`
	UpdatedAt    string `json:"updatedAt"`
	ModelCount   int    `json:"modelCount"`
	FallbackUsed bool   `json:"fallbackUsed"`
}

// DiscoveredModel matches @hongbi/schema discoveredModel.
type DiscoveredModel struct {
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	OwnedBy           string   `json:"ownedBy,omitempty"`
	IsEmbedding       bool     `json:"isEmbedding"`
	SupportsVision    *bool    `json:"supportsVision,omitempty"`
	SupportsReasoning *bool    `json:"supportsReasoning,omitempty"`
	InputCost         *float64 `json:"inputCost,omitempty"`
	OutputCost        *float64 `json:"outputCost,omitempty"`
	CacheReadCost     *float64 `json:"cacheReadCost,omitempty"`
	PriceSource       string   `json:"priceSource,omitempty"`
	PriceMatched      bool     `json:"priceMatched"`
}

// DiscoverModelsResponse matches POST /api/providers/discover-models response.
type DiscoverModelsResponse struct {
	Models  []DiscoveredModel `json:"models"`
	Source  string            `json:"source"`
	Warning string            `json:"warning,omitempty"`
}

// SyncEnginesPricingResponse matches POST /api/admin/engines/sync-pricing response.
type SyncEnginesPricingResponse struct {
	Checked   int      `json:"checked"`
	Updated   int      `json:"updated"`
	Unmatched []string `json:"unmatched"`
}
