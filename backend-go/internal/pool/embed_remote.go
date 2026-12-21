package pool

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
)

func truncateRunes(s string, maxRunes int) string {
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes])
}

func (s *Service) callExternalEmbedding(ctx context.Context, cfg *externalEmbedConfig, text string) ([]float64, error) {
	opts := s.netOpts
	opts.AllowPrivate = cfg.Admin
	if opts.Timeout <= 0 {
		opts.Timeout = embedRequestTimeout
	}
	target, err := netguard.CheckProviderURL(ctx, cfg.BaseURL, opts)
	if err != nil {
		return nil, err
	}
	client := netguard.NewPinnedClient(target, opts)
	defer client.CloseIdleConnections()

	safeText := truncateRunes(text, embedMaxInputRunes)
	if cfg.API == providers.APIGoogleGenAI {
		return callGeminiEmbedding(ctx, client, cfg, safeText)
	}
	return callOpenAIEmbedding(ctx, client, cfg, safeText)
}

func callOpenAIEmbedding(ctx context.Context, client *http.Client, cfg *externalEmbedConfig, text string) ([]float64, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIOpenAICompletions, cfg.BaseURL)
	endpoint := base + "/embeddings"
	doCall := func(withDim bool) ([]float64, int, error) {
		payload := map[string]any{"model": cfg.EmbeddingModel, "input": text}
		if withDim {
			payload["dimensions"] = EmbeddingDim
		}
		body, _ := json.Marshal(payload)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return nil, 0, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
		resp, err := client.Do(req)
		if err != nil {
			return nil, 0, err
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, resp.StatusCode, fmt.Errorf("embedding status %d", resp.StatusCode)
		}
		raw, err := netguard.ReadBounded(resp.Body, resp.ContentLength, 4*1024*1024)
		if err != nil {
			return nil, resp.StatusCode, err
		}
		var parsed struct {
			Data []struct {
				Embedding []float64 `json:"embedding"`
			} `json:"data"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil || len(parsed.Data) == 0 || len(parsed.Data[0].Embedding) < 16 {
			return nil, resp.StatusCode, errors.New("invalid openai embedding response")
		}
		vec, err := AlignEmbeddingTo1536(parsed.Data[0].Embedding)
		return vec, resp.StatusCode, err
	}
	vec, status, err := doCall(true)
	if err != nil && (status == http.StatusBadRequest || status == http.StatusUnprocessableEntity) {
		vec, _, err = doCall(false)
	}
	return vec, err
}

func callGeminiEmbedding(ctx context.Context, client *http.Client, cfg *externalEmbedConfig, text string) ([]float64, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIGoogleGenAI, cfg.BaseURL)
	rawModel := strings.TrimSpace(cfg.EmbeddingModel)
	if len(rawModel) >= len("models/") && strings.EqualFold(rawModel[:len("models/")], "models/") {
		rawModel = rawModel[len("models/"):]
	}
	modelPath := "models/" + url.PathEscape(rawModel)
	endpoint := base + "/" + modelPath + ":embedContent"
	payload := map[string]any{
		"content":              map[string]any{"parts": []map[string]string{{"text": text}}},
		"outputDimensionality": EmbeddingDim,
	}
	body, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("x-goog-api-key", cfg.APIKey)
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("gemini embedContent status %d", resp.StatusCode)
	}
	raw, err := netguard.ReadBounded(resp.Body, resp.ContentLength, 4*1024*1024)
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Embedding struct {
			Values []float64 `json:"values"`
		} `json:"embedding"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil || len(parsed.Embedding.Values) < 16 {
		return nil, errors.New("invalid gemini embedding response")
	}
	return AlignEmbeddingTo1536(parsed.Embedding.Values)
}
