package providers

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/netguard"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/providers/sqlcgen"
)

var (
	visionProbePNGOnce sync.Once
	visionProbePNGB64  string

	reKnownNonVisionModel = regexp.MustCompile(`(?i)(?:^|/)(?:deepseek-(?:chat|reasoner|coder|r1)|qwq|o1-(?:mini|preview)|o3-mini|text-embedding|bge-|jina-embeddings|rerank)`)
)

func synthetic16x16PNGBase64() string {
	visionProbePNGOnce.Do(func() {
		img := image.NewRGBA(image.Rect(0, 0, 16, 16))
		white := color.RGBA{R: 255, G: 255, B: 255, A: 255}
		red := color.RGBA{R: 220, G: 38, B: 38, A: 255}
		for y := 0; y < 16; y++ {
			for x := 0; x < 16; x++ {
				c := white
				if x == 8 || y == 8 {
					c = red
				}
				img.SetRGBA(x, y, c)
			}
		}
		var buf bytes.Buffer
		_ = png.Encode(&buf, img)
		visionProbePNGB64 = base64.StdEncoding.EncodeToString(buf.Bytes())
	})
	return visionProbePNGB64
}

// DefaultShouldVerifyVision reports whether POST /api/providers/{id}/test should run the 16x16 PNG
// vision probe by default when verifyVision is omitted from the request body.
func DefaultShouldVerifyVision(api, baseURL, model string) bool {
	entries := BuildBuiltinCatalogEntries()
	pref := InferCatalogProviderFromURL(baseURL)
	if m := MatchModelCatalogEntry(model, entries, pref); m != nil {
		if m.IsEmbedding != nil && *m.IsEmbedding {
			return false
		}
		if m.SupportsVision != nil {
			return *m.SupportsVision
		}
	}
	return !reKnownNonVisionModel.MatchString(strings.TrimSpace(model))
}

// ComputeConfigFingerprint computes a deterministic SHA-256 hex digest over
// protocol (api) + normalized baseUrl + trimmed model + apiKeyHash.
func ComputeConfigFingerprint(api, baseURL, model, apiKeyHash string) string {
	normBase := NormalizeProviderBaseURL(api, baseURL)
	raw := strings.TrimSpace(api) + "\x00" + normBase + "\x00" + strings.TrimSpace(model) + "\x00" + strings.TrimSpace(apiKeyHash)
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func sha256HexString(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func (s *Service) providerConfigFingerprint(p sqlcgen.Provider) string {
	keyHash := sha256HexString(p.EncryptedKey)
	if s.box != nil && strings.TrimSpace(p.EncryptedKey) != "" {
		if plain, err := s.box.Open(p.EncryptedKey, p.ID); err == nil {
			keyHash = sha256HexString(plain)
		}
	}
	return ComputeConfigFingerprint(p.Api, p.BaseUrl, p.Model, keyHash)
}

type providerProbeDBRow struct {
	LastTestStatus          *string
	LastTestedAt            *time.Time
	VisionVerified          bool
	VisionTestedAt          *time.Time
	TestedConfigFingerprint *string
}

func (s *Service) loadProbeStates(ctx context.Context, ids []string) (map[string]providerProbeDBRow, error) {
	out := make(map[string]providerProbeDBRow, len(ids))
	if len(ids) == 0 || s.pool == nil {
		return out, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, last_test_status, last_tested_at, vision_verified, vision_tested_at, tested_config_fingerprint
		FROM providers
		WHERE id = ANY($1::text[])`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var st providerProbeDBRow
		if err := rows.Scan(&id, &st.LastTestStatus, &st.LastTestedAt, &st.VisionVerified, &st.VisionTestedAt, &st.TestedConfigFingerprint); err != nil {
			return nil, err
		}
		out[id] = st
	}
	return out, rows.Err()
}

func (s *Service) enrichProviderViews(ctx context.Context, models []sqlcgen.Provider) ([]ProviderView, error) {
	out := make([]ProviderView, len(models))
	ids := make([]string, len(models))
	for i, m := range models {
		out[i] = toProviderView(m)
		ids[i] = m.ID
	}
	states, err := s.loadProbeStates(ctx, ids)
	if err != nil {
		return nil, err
	}
	for i, m := range models {
		st, ok := states[m.ID]
		if !ok {
			continue
		}
		if st.LastTestStatus != nil && strings.TrimSpace(*st.LastTestStatus) != "" {
			statusCopy := strings.TrimSpace(*st.LastTestStatus)
			out[i].LastTestStatus = &statusCopy
		}
		if st.LastTestedAt != nil {
			ts := st.LastTestedAt.UTC().Format(isoTimeMillis)
			out[i].LastTestedAt = &ts
		}
		if st.VisionTestedAt != nil {
			ts := st.VisionTestedAt.UTC().Format(isoTimeMillis)
			out[i].VisionTestedAt = &ts
		}
		testedFP := ""
		if st.TestedConfigFingerprint != nil {
			testedFP = strings.TrimSpace(*st.TestedConfigFingerprint)
		}
		if testedFP == "" {
			out[i].ProbeStale = false
			out[i].VisionVerified = nil
			continue
		}
		currentFP := s.providerConfigFingerprint(m)
		if currentFP != testedFP {
			out[i].ProbeStale = true
			out[i].VisionVerified = nil
		} else {
			out[i].ProbeStale = false
			if st.VisionTestedAt != nil {
				vv := st.VisionVerified
				out[i].VisionVerified = &vv
			} else {
				out[i].VisionVerified = nil
			}
		}
	}
	return out, nil
}

func (s *Service) persistProbeResult(
	ctx context.Context,
	providerID, status string,
	testedAt time.Time,
	visionVerified bool,
	visionTestedAt *time.Time,
	fingerprint string,
) error {
	if s.pool == nil {
		return nil
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE providers
		SET last_test_status = $2,
		    last_tested_at = $3,
		    vision_verified = $4,
		    vision_tested_at = $5,
		    tested_config_fingerprint = $6
		WHERE id = $1`,
		providerID, status, testedAt, visionVerified, visionTestedAt, fingerprint,
	)
	return err
}

// ProbeProviderVision executes a minimal SSRF-safe multimodal request with a synthetic 16x16 PNG.
func ProbeProviderVision(
	ctx context.Context,
	cfg ProbeTarget,
	netOpts netguard.Options,
) (AuxCall, error) {
	if err := validateProbeThinkingCapability(cfg.Thinking, cfg.API, cfg.BaseURL, cfg.Model); err != nil {
		return AuxCall{}, err
	}
	opts := netOpts
	opts.AllowPrivate = cfg.Admin
	if opts.Timeout <= 0 {
		opts.Timeout = defaultProbeTimeout
	}
	target, err := netguard.CheckProviderURL(ctx, cfg.BaseURL, opts)
	if err != nil {
		var uerr *netguard.ProviderURLError
		if errors.As(err, &uerr) {
			return AuxCall{}, errBad(uerr.Message)
		}
		return AuxCall{}, errBad("AI 引擎服务地址不可用或不符合网络安全规则")
	}

	endpoint, headers, payload, err := buildVisionProbeRequest(cfg)
	if err != nil {
		return AuxCall{}, err
	}
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return AuxCall{}, errBadGateway("构造视觉连通性测试请求失败")
	}

	client := netguard.NewPinnedClient(target, opts)
	defer client.CloseIdleConnections()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return AuxCall{}, errBad("AI 引擎服务地址格式无效")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	resp, err := client.Do(req)
	if err != nil {
		return AuxCall{}, classifyProbeTransportError(err, cfg.APIKey)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := netguard.ReadErrorSnippet(resp.Body, netguard.DefaultErrorBodyLimit)
		return AuxCall{}, classifyProbeHTTPError(resp.StatusCode, snippet, cfg.APIKey)
	}

	rawResp, err := netguard.ReadBounded(resp.Body, resp.ContentLength, maxProbeResponseBytes)
	if err != nil {
		if errors.Is(err, netguard.ErrResponseTooLarge) {
			return AuxCall{}, errBadGateway("模型接口返回体超出安全大小上限")
		}
		return AuxCall{}, errBadGateway("读取模型接口响应失败")
	}

	var parsed map[string]any
	if err := json.Unmarshal(rawResp, &parsed); err != nil {
		return AuxCall{}, errBadGateway("模型接口返回了非 JSON 响应，请检查接口地址与协议")
	}
	if errVal, hasErr := parsed["error"]; hasErr && errVal != nil && errVal != false && errVal != "" {
		rawErrBytes, _ := json.Marshal(errVal)
		status := extractTopLevelErrorStatus(errVal)
		return AuxCall{}, classifyProbeHTTPError(status, string(rawErrBytes), cfg.APIKey)
	}
	inTok, outTok, ok := parseProbeResponse(cfg.API, parsed)
	if !ok {
		return AuxCall{}, errBadGateway("模型视觉探测未返回有效输出，请确认模型支持图像输入")
	}

	costUsd := (float64(inTok)*cfg.InputCost + float64(outTok)*cfg.OutputCost) / 1_000_000.0
	return AuxCall{
		CallID:       uuid.NewString(),
		InputTokens:  inTok,
		OutputTokens: outTok,
		CostUsd:      costUsd,
	}, nil
}

func buildVisionProbeRequest(cfg ProbeTarget) (endpoint string, headers map[string]string, payload map[string]any, err error) {
	base := NormalizeProviderBaseURL(cfg.API, cfg.BaseURL)
	maxTokens := 64
	if cfg.Thinking != "" && cfg.Thinking != ThinkingOff {
		maxTokens = 1024
	}
	promptText := `Vision probe: inspect this 16x16 test image and reply with JSON {"ok": true} only.`
	pngB64 := synthetic16x16PNGBase64()
	dataURL := "data:image/png;base64," + pngB64

	headers = map[string]string{
		"Content-Type": "application/json",
		"Accept":       "application/json",
	}

	switch cfg.API {
	case APIOpenAICompletions:
		endpoint = base + "/chat/completions"
		headers["Authorization"] = "Bearer " + cfg.APIKey
		maxField := "max_tokens"
		if safeHost(base) == "api.openai.com" {
			maxField = "max_completion_tokens"
		}
		payload = map[string]any{
			"model": cfg.Model,
			"messages": []map[string]any{
				{
					"role": "user",
					"content": []map[string]any{
						{"type": "text", "text": promptText},
						{"type": "image_url", "image_url": map[string]any{"url": dataURL, "detail": "low"}},
					},
				},
			},
			maxField: maxTokens,
		}
	case APIOpenAIResponses:
		endpoint = base + "/responses"
		headers["Authorization"] = "Bearer " + cfg.APIKey
		payload = map[string]any{
			"model": cfg.Model,
			"input": []map[string]any{
				{
					"role": "user",
					"content": []map[string]any{
						{"type": "input_text", "text": promptText},
						{"type": "input_image", "image_url": dataURL, "detail": "low"},
					},
				},
			},
			"max_output_tokens": maxTokens,
		}
	case APIAnthropicMessages:
		endpoint = base + "/v1/messages"
		headers["x-api-key"] = cfg.APIKey
		headers["anthropic-version"] = "2023-06-01"
		payload = map[string]any{
			"model":      cfg.Model,
			"max_tokens": maxTokens,
			"messages": []map[string]any{
				{
					"role": "user",
					"content": []map[string]any{
						{"type": "text", "text": promptText},
						{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": pngB64}},
					},
				},
			},
		}
	case APIGoogleGenAI:
		endpoint = base + "/models/" + url.PathEscape(cfg.Model) + ":generateContent"
		headers["x-goog-api-key"] = cfg.APIKey
		payload = map[string]any{
			"contents": []map[string]any{
				{
					"role": "user",
					"parts": []map[string]any{
						{"text": promptText},
						{"inlineData": map[string]any{"mimeType": "image/png", "data": pngB64}},
					},
				},
			},
			"generationConfig": map[string]any{
				"maxOutputTokens": maxTokens,
			},
		}
	default:
		return "", nil, nil, errBad("不支持的模型接口协议")
	}
	return endpoint, headers, payload, nil
}
