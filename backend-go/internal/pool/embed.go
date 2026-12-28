package pool

import (
	"context"
	"strconv"
	"strings"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

const (
	EmbeddingDim        = agent.EmbeddingDim
	LocalEmbeddingSpace = agent.LocalEmbeddingSpace
)

type embeddingTarget = agent.ModelPolicy

func asFloat64(vec []float32) []float64 {
	out := make([]float64, len(vec))
	for i, v := range vec {
		out[i] = float64(v)
	}
	return out
}

func LocalTextEmbedding1536(text string) []float64 {
	return asFloat64(agent.LocalTextEmbedding1536(text))
}

func truncateRunes(s string, maxRunes int) string {
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes])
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

func (s *Service) resolveAutoLocalEmbed(ctx context.Context, ownerID string) bool {
	target, err := agent.ResolveModelPolicy(ctx, s.pool, s.box, ownerID)
	return err == nil && target.Space == LocalEmbeddingSpace
}

func (s *Service) embedWithTarget(ctx context.Context, target embeddingTarget, text string) ([]float64, string, error) {
	if target.Mode == "off" {
		return nil, "", agent.ErrEmbeddingConfig
	}
	vec, space, err := agent.EmbedText(ctx, agent.NewModelGateway(s.netOpts), s.py, target.External, target.Mode, text)
	if err != nil {
		reason, _ := agent.EmbeddingFailure(err)
		s.logger.Warn("search enhancement unavailable", "reason", reason)
		return nil, "", err
	}
	if space != target.Space {
		return nil, "", agent.ErrEmbeddingModel
	}
	return asFloat64(vec), space, nil
}
