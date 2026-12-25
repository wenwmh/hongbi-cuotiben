package pool

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/db"
)

const (
	EmbeddingDim        = 1536
	LocalEmbeddingSpace = "local-sha256-1536"
	embedMaxInputRunes  = 8000
	embedRequestTimeout = 15 * time.Second
)

var reEmbedToken = regexp.MustCompile(`\\[a-z]+|[a-z0-9_]+|[\x{4e00}-\x{9fff}]+|[+\-*/=<>^_()]`)

// AlignEmbeddingTo1536 L2-normalizes and maps a vector onto the 1536-dim unit sphere,
// matching packages/grading-core/src/latex.ts alignEmbeddingTo1536.
func AlignEmbeddingTo1536(raw []float64) ([]float64, error) {
	clean := make([]float64, 0, len(raw))
	for _, n := range raw {
		f := float32(n)
		if !math.IsNaN(float64(f)) && !math.IsInf(float64(f), 0) {
			clean = append(clean, n)
		}
	}
	if len(clean) == 0 {
		return nil, errors.New("empty or invalid embedding vector")
	}
	out := make([]float64, EmbeddingDim)
	if len(clean) <= EmbeddingDim {
		copy(out, clean)
	} else {
		for i, v := range clean {
			out[i%EmbeddingDim] += v
		}
	}
	var sq float64
	for _, v := range out {
		sq += v * v
	}
	norm := math.Sqrt(sq)
	if math.IsNaN(norm) || math.IsInf(norm, 0) || norm <= 0 {
		return nil, errors.New("zero embedding vector")
	}
	for i := range out {
		out[i] /= norm
	}
	return out, nil
}

// LocalTextEmbedding1536 produces the exact deterministic 1536-dim CJK n-gram + math feature
// vector matching packages/grading-core/src/latex.ts localTextEmbedding1536.
func LocalTextEmbedding1536(text string) []float64 {
	normText := strings.ToLower(NormalizeLatexForSearch(text, nil))
	feats := make(map[string]float64)
	tokens := reEmbedToken.FindAllString(normText, -1)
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
		runes := []rune(normText)
		if len(runes) > 64 {
			runes = runes[:64]
		}
		fb := string(runes)
		if fb == "" {
			fb = "_"
		}
		feats["fallback:"+fb] = 1
	}
	vec := make([]float64, EmbeddingDim)
	for feat, count := range feats {
		w := 1 + math.Log(count)
		digest := sha256.Sum256([]byte(feat))
		v1 := binary.LittleEndian.Uint32(digest[0:4])
		v2 := binary.LittleEndian.Uint32(digest[4:8])
		s1 := 1.0
		if v1&0x10000 != 0 {
			s1 = -1.0
		}
		s2 := 1.0
		if v2&0x10000 != 0 {
			s2 = -1.0
		}
		vec[int(v1%EmbeddingDim)] += s1 * w
		vec[int(v2%EmbeddingDim)] += s2 * w * 0.5
	}
	aligned, err := AlignEmbeddingTo1536(vec)
	if err != nil {
		vec[0] = 1
		return vec
	}
	return aligned
}

// FormatVectorLiteral formats a 1536-dim slice as PostgreSQL pgvector text "[v0,v1,...]".
func FormatVectorLiteral(vec []float64) string {
	if len(vec) != EmbeddingDim {
		return ""
	}
	var b strings.Builder
	b.Grow(len(vec) * 12)
	b.WriteByte('[')
	for i, v := range vec {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.FormatFloat(v, 'g', 7, 64))
	}
	b.WriteByte(']')
	return b.String()
}

type userPrefs struct {
	EmbeddingMode       string `json:"embeddingMode"`
	EmbeddingProviderID string `json:"embeddingProviderId"`
	ProviderID          string `json:"providerId"`
}

type externalEmbedConfig struct {
	ProviderID     string
	Name           string
	API            string
	BaseURL        string
	EmbeddingModel string
	APIKey         string
	Admin          bool
}

type embeddingTarget struct {
	Mode         string
	UsesExternal bool
	External     *externalEmbedConfig
	Space        string
}

func (s *Service) resolveEmbeddingTarget(ctx context.Context, ownerID string) (embeddingTarget, error) {
	u, err := s.q.GetUserPrefsAndRole(ctx, ownerID)
	if err != nil {
		if db.IsNotFound(err) {
			return embeddingTarget{Mode: "auto", Space: LocalEmbeddingSpace}, nil
		}
		return embeddingTarget{}, err
	}
	var prefs userPrefs
	if len(u.Prefs) > 0 {
		_ = json.Unmarshal(u.Prefs, &prefs)
	}
	mode := prefs.EmbeddingMode
	if mode == "" {
		mode = "auto"
	}
	if mode == "off" {
		return embeddingTarget{Mode: "off"}, nil
	}
	if mode == "local" {
		return embeddingTarget{Mode: "local", Space: LocalEmbeddingSpace}, nil
	}

	ext := s.resolveExternalEmbedProvider(ctx, ownerID, prefs.EmbeddingProviderID, prefs.ProviderID)
	if ext != nil && ext.EmbeddingModel != "" {
		return embeddingTarget{
			Mode:         mode,
			UsesExternal: true,
			External:     ext,
			Space:        "ext:" + ext.ProviderID + ":" + ext.EmbeddingModel,
		}, nil
	}
	if mode == "provider" {
		return embeddingTarget{}, errConflict("当前账号已配置外部向量模式，但未找到可用的外部 Embedding 模型引擎")
	}
	return embeddingTarget{Mode: mode, UsesExternal: false, Space: LocalEmbeddingSpace}, nil
}

func (s *Service) resolveExternalEmbedProvider(ctx context.Context, ownerID, embProvID, defaultProvID string) *externalEmbedConfig {
	if s.box == nil {
		return nil
	}
	seen := make(map[string]struct{}, 2)
	for _, pid := range []string{strings.TrimSpace(embProvID), strings.TrimSpace(defaultProvID)} {
		if pid == "" {
			continue
		}
		if _, ok := seen[pid]; ok {
			continue
		}
		seen[pid] = struct{}{}
		p, err := s.q.GetProviderWithOwnerRole(ctx, pid)
		if err != nil || p.CreatorDisabled {
			continue
		}
		if p.OwnerID != ownerID && !p.Shared {
			continue
		}
		if p.EmbeddingModel == nil || strings.TrimSpace(*p.EmbeddingModel) == "" {
			continue
		}
		key, err := s.box.Open(p.EncryptedKey, p.ID)
		if err != nil || strings.TrimSpace(key) == "" {
			continue
		}
		return &externalEmbedConfig{
			ProviderID: p.ID, Name: p.Name, API: p.Api, BaseURL: p.BaseUrl,
			EmbeddingModel: strings.TrimSpace(*p.EmbeddingModel), APIKey: key,
			Admin: p.CreatorRole == "admin",
		}
	}

	sharedList, err := s.q.ListActiveSharedProviders(ctx)
	if err != nil || len(sharedList) == 0 {
		return nil
	}
	for _, p := range sharedList {
		if p.EmbeddingModel == nil || strings.TrimSpace(*p.EmbeddingModel) == "" {
			continue
		}
		key, err := s.box.Open(p.EncryptedKey, p.ID)
		if err != nil || strings.TrimSpace(key) == "" {
			continue
		}
		return &externalEmbedConfig{
			ProviderID: p.ID, Name: p.Name, API: p.Api, BaseURL: p.BaseUrl,
			EmbeddingModel: strings.TrimSpace(*p.EmbeddingModel), APIKey: key,
			Admin: p.CreatorRole == "admin",
		}
	}
	return nil
}

func (s *Service) resolveAutoLocalEmbed(ctx context.Context, ownerID string) bool {
	target, err := s.resolveEmbeddingTarget(ctx, ownerID)
	if err != nil {
		return false
	}
	if target.Mode == "off" || target.Mode == "provider" {
		return false
	}
	return !target.UsesExternal
}

func (s *Service) embedLocalWithSpace(ctx context.Context, text string) ([]float64, string) {
	if s.py != nil {
		var resp struct {
			Embedding []float64 `json:"embedding"`
			Engine    string    `json:"engine"`
		}
		callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := s.py.PostJSON(callCtx, "/embed/local", map[string]string{"text": text}, &resp)
		cancel()
		if err == nil && len(resp.Embedding) > 0 {
			if aligned, aerr := AlignEmbeddingTo1536(resp.Embedding); aerr == nil {
				engine := strings.TrimSpace(resp.Engine)
				if engine == "" {
					engine = LocalEmbeddingSpace
				}
				return aligned, engine
			}
		}
	}
	return LocalTextEmbedding1536(text), LocalEmbeddingSpace
}

func (s *Service) embedWithTarget(ctx context.Context, target embeddingTarget, text string) ([]float64, string, error) {
	if target.Mode == "off" {
		return nil, "", errors.New("embedding disabled")
	}
	if target.UsesExternal && target.External != nil {
		vec, err := s.callExternalEmbedding(ctx, target.External, text)
		if err == nil {
			return vec, target.Space, nil
		}
		if s.logger != nil {
			s.logger.Warn("external embedding failed; degrading to local embedding", "provider", target.External.Name, "err", err)
		}
	}
	vec, space := s.embedLocalWithSpace(ctx, text)
	return vec, space, nil
}
