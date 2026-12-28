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
	reLatexStripWord  = regexp.MustCompile(`\\(?:left|right|displaystyle|quad|qquad)`)
	reLatexStripPunct = regexp.MustCompile(`\\[,;!]`)
	reLatexTimes      = regexp.MustCompile(`\\times`)
	reLatexDiv        = regexp.MustCompile(`\\div`)
	reMultiSpace      = regexp.MustCompile(`\s+`)

	superScript = regexp.MustCompile("[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ]+")
	subScript   = regexp.MustCompile("[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜ]+")
	// Leave escaped punctuation intact. TeX consumes one unbraced token.
	singleScript  = regexp.MustCompile("\\\\[\\\\^_]|[\\^_][a-zA-Z0-9]")
	modelRevision = regexp.MustCompile("(?:-[0-9]{4}-[0-9]{2}-[0-9]{2}|-[0-9]{8}|[-:]v[0-9]+(?:\\.[0-9]+)*)$")
	fraction      = regexp.MustCompile("\\\\[dt]frac")
	operators     = strings.NewReplacer("−", "-", "×", "*", "÷", "/")
	reEmbedTokens = regexp.MustCompile("\\\\[a-zA-Z]+|[a-zA-Z0-9]+|[一-鿿]+|[+\\-*/=<>^_(){}\\[\\],]")
)

func replaceCmdNotBeforeLetter(s string, re *regexp.Regexp, rep string) string {
	locs := re.FindAllStringIndex(s, -1)
	if len(locs) == 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	last := 0
	for _, loc := range locs {
		start, end := loc[0], loc[1]
		if end < len(s) {
			c := s[end]
			if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') {
				continue
			}
		}
		b.WriteString(s[last:start])
		b.WriteString(rep)
		last = end
	}
	b.WriteString(s[last:])
	return b.String()
}

// Preserve Unicode scripts before applying compatibility normalization.
func NormalizeLatexForSearch(latex string, knowledgePoints []string) string {
	parts := make([]string, 0, 1+len(knowledgePoints))
	parts = append(parts, latex)
	parts = append(parts, knowledgePoints...)
	s := superScript.ReplaceAllString(strings.Join(parts, " "), "^{$0}")
	s = subScript.ReplaceAllString(s, "_{$0}")
	s = operators.Replace(norm.NFKC.String(s))
	s = replaceCmdNotBeforeLetter(s, fraction, "\\frac")
	s = replaceCmdNotBeforeLetter(s, reLatexStripWord, "")
	s = reLatexStripPunct.ReplaceAllString(s, "")
	s = replaceCmdNotBeforeLetter(s, reLatexTimes, "*")
	s = replaceCmdNotBeforeLetter(s, reLatexDiv, "/")
	s = strings.ReplaceAll(s, "$", "")
	s = singleScript.ReplaceAllStringFunc(s, func(token string) string {
		if token[0] == '\\' {
			return token
		}
		return token[:1] + "{" + token[1:] + "}"
	})
	s = reMultiSpace.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}

// AlignEmbeddingTo1536 accepts only native, finite, nonzero vectors.
func AlignEmbeddingTo1536(acc []float64) ([]float32, error) {
	if len(acc) != EmbeddingDim {
		return nil, ErrEmbeddingDimension
	}
	var sq float64
	for _, v := range acc {
		if math.IsNaN(v) || math.IsInf(float64(float32(v)), 0) {
			return nil, ErrEmbeddingValue
		}
		sq += v * v
	}
	nrm := math.Sqrt(sq)
	if math.IsNaN(nrm) || math.IsInf(nrm, 0) || nrm <= 0 {
		return nil, ErrEmbeddingValue
	}
	out := make([]float32, EmbeddingDim)
	for i, v := range acc {
		out[i] = float32(v / nrm)
	}
	return out, nil
}

// LocalTextEmbedding1536 projects ordered lexical features in the v3 space.
func LocalTextEmbedding1536(text string) []float32 {
	n := NormalizeLatexForSearch(text, nil)
	feats := make(map[string]float64)
	tokens := reEmbedTokens.FindAllString(n, -1)
	for i, tok := range tokens {
		for size := 2; size <= 3 && i+size <= len(tokens); size++ {
			feats["seq:"+strings.Join(tokens[i:i+size], "\x1f")] += 2
		}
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

// JSON null would silently become zero when decoded directly into float64.
type embeddingValues []float64

func (v *embeddingValues) UnmarshalJSON(raw []byte) error {
	if bytes.Contains(raw, []byte("null")) {
		return ErrEmbeddingValue
	}
	return json.Unmarshal(raw, (*[]float64)(v))
}

// EmbedText never replaces an unavailable semantic encoder with lexical features.
func EmbedText(ctx context.Context, gw *ModelGateway, py *pytools.Client, cfg *ModelConfig, mode, text string) ([]float32, string, error) {
	if mode == "off" {
		return nil, "", ErrEmbeddingConfig
	}
	text = truncateRunes(strings.TrimSpace(text), DefaultEmbeddingMaxInputChars)
	if text == "" {
		text = "_"
	}
	if mode != "local" && cfg != nil {
		if strings.TrimSpace(cfg.EmbeddingModel) == "" {
			return nil, "", ErrEmbeddingConfig
		}
		vec, err := embedRemote(ctx, gw, *cfg, text)
		if err != nil {
			return nil, "", err
		}
		return vec, ExternalSpace(*cfg), nil
	}
	if mode == "provider" {
		return nil, "", ErrEmbeddingConfig
	}
	space := LocalSpace()
	if space == LocalEmbeddingSpace && py == nil {
		return LocalTextEmbedding1536(text), space, nil
	}
	if py == nil {
		return nil, "", ErrEmbeddingConfig
	}
	var result struct {
		Embedding  embeddingValues
		Engine     string
		Kind       string
		Dimensions int
	}
	err := py.PostJSON(ctx, "/embed/local", map[string]string{"text": text}, &result)
	if space == LocalEmbeddingSpace && (err != nil || result.Engine != space || result.Kind != "lexical_hash") {
		return LocalTextEmbedding1536(text), space, nil
	}
	if err != nil {
		return nil, "", err
	}
	if result.Engine != space || (space != LocalEmbeddingSpace && result.Kind != "semantic") {
		return nil, "", ErrEmbeddingModel
	}
	if result.Dimensions != EmbeddingDim {
		return nil, "", ErrEmbeddingDimension
	}
	vec, err := AlignEmbeddingTo1536(result.Embedding)
	if err != nil {
		return nil, "", err
	}
	return vec, space, nil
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

// Accept a gateway's concrete revision for an unversioned request only.
// Two explicitly pinned versions must never compare equal.
func matchesEmbeddingModel(requested, actual string) bool {
	normalize := func(name string) string {
		return strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(name), "models/"))
	}
	want, got := normalize(requested), normalize(actual)
	if want == "" || got == "" {
		return false
	}
	return want == got || (!modelRevision.MatchString(want) && modelRevision.ReplaceAllString(got, "") == want)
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
			Model string
			Data  []struct {
				Embedding embeddingValues `json:"embedding"`
			} `json:"data"`
		}
		if err := json.Unmarshal(data, &parsed); errors.Is(err, ErrEmbeddingValue) {
			return nil, resp.StatusCode, err
		} else if err != nil || len(parsed.Data) != 1 || len(parsed.Data[0].Embedding) == 0 {
			return nil, resp.StatusCode, &ProviderError{Status: 502, Category: "upstream_or_parse", Message: "Embedding 响应格式无效"}
		}
		if !matchesEmbeddingModel(cfg.EmbeddingModel, parsed.Model) {
			return nil, resp.StatusCode, ErrEmbeddingModel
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
	model := cfg.EmbeddingModel
	if len(model) >= 7 && strings.EqualFold(model[:7], "models/") {
		model = model[7:]
	}
	endpoint := fmt.Sprintf("%s/models/%s:embedContent",
		strings.TrimRight(base, "/"), url.PathEscape(model))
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
		Model     string
		Embedding struct {
			Values embeddingValues `json:"values"`
		} `json:"embedding"`
	}
	if err := json.Unmarshal(data, &parsed); errors.Is(err, ErrEmbeddingValue) {
		return nil, err
	} else if err != nil || len(parsed.Embedding.Values) == 0 {
		return nil, errors.New("Gemini Embedding 响应格式无效")
	}
	// Gemini binds the model in the request path and may omit it in the response.
	if parsed.Model != "" && strings.TrimPrefix(parsed.Model, "models/") != model {
		return nil, ErrEmbeddingModel
	}
	return AlignEmbeddingTo1536(parsed.Embedding.Values)
}
