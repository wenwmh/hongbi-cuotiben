package agent

import (
	"context"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/pytools"
)

// A retained local generation remains usable when the configured encoder changes.
// External credentials are always resolved from the current owner policy.
func GenerationPolicy(ctx context.Context, db PolicyDB, box *crypto.SecretBox, owner, space string) (ModelPolicy, error) {
	policy, err := ResolveModelPolicy(ctx, db, box, owner)
	if err != nil || policy.Mode == "off" {
		return ModelPolicy{}, ErrEmbeddingConfig
	}
	if space == LocalEmbeddingSpace {
		return ModelPolicy{Mode: "local", Space: space}, nil
	}
	if policy.Space != space {
		return ModelPolicy{}, ErrEmbeddingModel
	}
	return policy, nil
}

func GenerationVector(ctx context.Context, gw *ModelGateway, py *pytools.Client, policy ModelPolicy, text string) ([]float32, error) {
	if policy.Space == LocalEmbeddingSpace {
		return LocalTextEmbedding1536(text), nil
	}
	vec, space, err := EmbedText(ctx, gw, py, policy.External, policy.Mode, text)
	if err != nil {
		return nil, err
	}
	if space != policy.Space {
		return nil, ErrEmbeddingModel
	}
	return vec, nil
}
