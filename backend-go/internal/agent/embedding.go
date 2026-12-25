package agent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
	"golang.org/x/text/unicode/norm"
)

var (
	reNormStripLatex = regexp.MustCompile(`\\(?:left|right|displaystyle|quad|qquad)(?:[^A-Za-z]|$)|\\[,;!]`)
	reNormTimes      = regexp.MustCompile(`\\times(?:\b|[^A-Za-z])`)
	reNormDiv        = regexp.MustCompile(`\\div(?:\b|[^A-Za-z])`)
	reNormSpaces     = regexp.MustCompile(`\s+`)
	reEmbedTokens    = regexp.MustCompile(`\\[a-z]+|[a-z0-9_]+|[\x{4e00}-\x{9fff}]+|[+\-*/=<>^_()]`)
)

// NormalizeLatexForSearch matches packages/grading-core/src/latex.ts normalizeLatexForSearch.
func NormalizeLatexForSearch(latex string, knowledgePoints []string) string {
	parts := make([]string, 0, 1+len(knowledgePoints))
	parts = append(parts, latex)
	parts = append(parts, knowledgePoints...)
	s := norm.NFKC.String(strings.Join(parts, " "))
	s = reNormStripLatex.ReplaceAllStringFunc(s, func(m string) string {
		if len(m) > 2 && m[0] == '\\' {
			last := m[len(m)-1]
			if (last < 'A' || last > 'Z') && (last < 'a' || last > 'z') && last != ',' && last != ';' && last != '!' {
				return string(last)
			}
		}
		return ""
	})
	s = reNormTimes.ReplaceAllStringFunc(s, func(m string) string {
		if len(m) > len(`\times`) {
			return "*" + m[len(`\times`):]
		}
		return "*"
	})
	s = reNormDiv.ReplaceAllStringFunc(s, func(m string) string {
		if len(m) > len(`\div`) {
			return "/" + m[len(`\div`):]
		}
		return "/"
	})
	s = strings.ReplaceAll(s, "$", "")
	s = reNormSpaces.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}

// AlignEmbeddingTo1536 L2-normalizes and pads/folds an arbitrary vector into unit 1536-dim space.
func AlignEmbeddingTo1536(raw []float64) ([]float32, error) {
	clean := make([]float64, 0, len(raw))
	for _, n := range raw {
		if !math.IsNaN(n) && !math.IsInf(n, 0) && !math.IsInf(float64(float32(n)), 0) {
			clean = append(clean, n)
		}
	}
	if len(clean) == 0 {
		return nil, errors.New("Embedding 向量为空或包含非法数值")
	}
	acc := make([]float64, EmbeddingDim)
	if len(clean) <= EmbeddingDim {
		copy(acc, clean)
	} else {
		for i, v := range clean {
			acc[i%EmbeddingDim] += v
		}
	}
	var sq float64
	for _, v := range acc {
		sq += v * v
	}
	nrm := math.Sqrt(sq)
	if math.IsNaN(nrm) || math.IsInf(nrm, 0) || nrm <= 0 {
		return nil, errors.New("Embedding 向量为零向量")
	}
	out := make([]float32, EmbeddingDim)
	for i, v := range acc {
		out[i] = float32(v / nrm)
	}
	return out, nil
}

// LocalTextEmbedding1536 computes the deterministic offline 1536-dim CJK n-gram + math feature vector
// matching packages/grading-core/src/latex.ts localTextEmbedding1536.
func LocalTextEmbedding1536(text string) []float32 {
	n := strings.ToLower(NormalizeLatexForSearch(text, nil))
	feats := make(map[string]float64)
	tokens := reEmbedTokens.FindAllString(n, -1)
	for _, tok := range tokens {
		runes := []rune(tok)
		if len(runes) > 0 && runes[0] >= 0x4e00 && runes[0] <= 0x9fff {
			for i := 0; i < len(runes); i++ {
				feats["c1:"+string(runes[i])] += 0.6
				if i+1 < len(runes) {
					feats["c2:"+string(runes[i:i+2])] += 1.4
				}
				if i+2 < len(runes) {
					feats["c3:"+string(runes[i:i+3])] += 1.8
				}
			}
		} else if strings.HasPrefix(tok, `\`) {
			feats["m:"+tok] += 1.6
		} else {
			feats["w:"+tok] += 1.2
		}
	}
	if len(feats) == 0 {
		fb := truncateRunes(n, 64)
		if fb == "" {
			fb = "_"
		}
		feats["fallback:"+fb] = 1
	}
	vec := make([]float64, EmbeddingDim)
	for feat, cnt := range feats {
		w := 1 + math.Log(cnt)
		sum := sha256.Sum256([]byte(feat))
		v1 := binary.LittleEndian.Uint32(sum[0:4])
		v2 := binary.LittleEndian.Uint32(sum[4:8])
		s1 := 1.0
		if v1&0x10000 != 0 {
			s1 = -1.0
		}
		s2 := 1.0
		if v2&0x10000 != 0 {
			s2 = -1.0
		}
		vec[int(v1)%EmbeddingDim] += s1 * w
		vec[int(v2)%EmbeddingDim] += s2 * w * 0.5
	}
	aligned, err := AlignEmbeddingTo1536(vec)
	if err != nil {
		fallback := make([]float32, EmbeddingDim)
		fallback[0] = 1
		return fallback
	}
	return aligned
}

// EmbedText computes a 1536-dim embedding via remote provider (OpenAI /embeddings or Gemini :embedContent),
// seamlessly falling back to py-tools /embed/local and LocalTextEmbedding1536 when no remote model is configured.
func EmbedText(ctx context.Context, gw *ModelGateway, py *pytools.Client, cfg *ModelConfig, mode, text string) ([]float32, string, error) {
	if mode == "off" {
		return nil, "", errors.New("账号已关闭向量索引")
	}
	safeText := truncateRunes(strings.TrimSpace(text), DefaultEmbeddingMaxInputChars)
	if safeText == "" {
		safeText = "_"
	}

	if mode != "local" && cfg != nil && strings.TrimSpace(cfg.EmbeddingModel) != "" {
		vec, err := embedRemote(ctx, gw, *cfg, safeText)
		if err != nil {
			if mode == "provider" {
				return nil, "", err
			}
		} else {
			space := fmt.Sprintf("ext:%s:%s", cfg.ProviderID, strings.TrimSpace(cfg.EmbeddingModel))
			return vec, space, nil
		}
	} else if mode == "provider" {
		return nil, "", errors.New("请先配置 Embedding 模型")
	}

	if py != nil {
		var pyResp struct {
			Embedding []float64 `json:"embedding"`
			Engine    string    `json:"engine"`
		}
		if err := py.PostJSON(ctx, "/embed/local", map[string]string{"text": safeText}, &pyResp); err == nil && len(pyResp.Embedding) > 0 {
			if aligned, aerr := AlignEmbeddingTo1536(pyResp.Embedding); aerr == nil {
				space := strings.TrimSpace(pyResp.Engine)
				if space == "" {
					space = LocalEmbeddingSpace
				}
				return aligned, space, nil
			}
		}
	}
	return LocalTextEmbedding1536(safeText), LocalEmbeddingSpace, nil
}

func embedRemote(ctx context.Context, gw *ModelGateway, cfg ModelConfig, text string) ([]float32, error) {
	if gw == nil {
		gw = NewModelGateway(DefaultInfraNetguardOptions("", 0))
	}
	client, closeClient, err := gw.pinnedClient(ctx, cfg)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ClassifyTransportError(err, cfg.APIKey)
	}
	defer closeClient()

	if cfg.API == providers.APIGoogleGenAI {
		return embedGemini(ctx, client, cfg, text)
	}
	return embedOpenAICompat(ctx, client, cfg, text)
}

func embedOpenAICompat(ctx context.Context, client *http.Client, cfg ModelConfig, text string) ([]float32, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIOpenAICompletions, cfg.BaseURL)
	endpoint := strings.TrimRight(base, "/") + "/embeddings"

	call := func(withDim bool) ([]float64, int, error) {
		body := map[string]any{"model": cfg.EmbeddingModel, "input": text}
		if withDim {
			body["dimensions"] = EmbeddingDim
		}
		raw, _ := json.Marshal(body)
		resp, err := DoPreConnectRetry(ctx, DefaultPreConnectMaxRetries, 250*time.Millisecond, func() (*http.Response, error) {
			req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
			if rerr != nil {
				return nil, rerr
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+cfg.APIKey)
			return client.Do(req)
		})
		if err != nil {
			if ctx.Err() != nil {
				return nil, 0, ctx.Err()
			}
			return nil, 0, ClassifyTransportError(err, cfg.APIKey)
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			snippet := netguard.ReadErrorSnippet(resp.Body, 4096)
			return nil, resp.StatusCode, SanitizeUpstreamError(snippet, cfg.APIKey, resp.StatusCode)
		}
		data, err := netguard.ReadBounded(resp.Body, resp.ContentLength, 8*1024*1024)
		if err != nil {
			return nil, resp.StatusCode, ClassifyTransportError(err, cfg.APIKey)
		}
		var parsed struct {
			Data []struct {
				Embedding []float64 `json:"embedding"`
			} `json:"data"`
		}
		if err := json.Unmarshal(data, &parsed); err != nil || len(parsed.Data) == 0 || len(parsed.Data[0].Embedding) == 0 {
			return nil, resp.StatusCode, &ProviderError{Status: 502, Category: "upstream_or_parse", Message: "Embedding 响应格式无效"}
		}
		return parsed.Data[0].Embedding, resp.StatusCode, nil
	}

	vec, status, err := call(true)
	if err != nil && (status == 400 || status == 422) {
		vec, _, err = call(false)
	}
	if err != nil {
		return nil, err
	}
	return AlignEmbeddingTo1536(vec)
}

func embedGemini(ctx context.Context, client *http.Client, cfg ModelConfig, text string) ([]float32, error) {
	base := providers.NormalizeProviderBaseURL(providers.APIGoogleGenAI, cfg.BaseURL)
	if base == "" {
		base = "https://generativelanguage.googleapis.com/v1beta"
	}
	endpoint := fmt.Sprintf("%s/models/%s:embedContent",
		strings.TrimRight(base, "/"), url.PathEscape(cfg.EmbeddingModel))
	body := map[string]any{
		"content":              map[string]any{"parts": []map[string]any{{"text": text}}},
		"outputDimensionality": EmbeddingDim,
	}
	raw, _ := json.Marshal(body)
	resp, err := DoPreConnectRetry(ctx, DefaultPreConnectMaxRetries, 250*time.Millisecond, func() (*http.Response, error) {
		req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
		if rerr != nil {
			return nil, rerr
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("x-goog-api-key", cfg.APIKey)
		return client.Do(req)
	})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ClassifyTransportError(err, cfg.APIKey)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := netguard.ReadErrorSnippet(resp.Body, 4096)
		return nil, SanitizeUpstreamError(snippet, cfg.APIKey, resp.StatusCode)
	}
	data, err := netguard.ReadBounded(resp.Body, resp.ContentLength, 8*1024*1024)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ClassifyTransportError(err, cfg.APIKey)
	}
	var parsed struct {
		Embedding struct {
			Values []float64 `json:"values"`
		} `json:"embedding"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil || len(parsed.Embedding.Values) == 0 {
		return nil, errors.New("Gemini Embedding 响应格式无效")
	}
	return AlignEmbeddingTo1536(parsed.Embedding.Values)
}
