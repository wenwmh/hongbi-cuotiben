package agent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
)

const (
	SearchEnhancementBudget = 450 * time.Millisecond
	SearchRerankBudget      = 20 * time.Second
)

var (
	ErrEmbeddingConfig    = errors.New("未配置可用的检索模型")
	ErrEmbeddingModel     = errors.New("响应引擎与配置不符")
	ErrEmbeddingDimension = errors.New("模型输出维数应为 1536")
	ErrEmbeddingValue     = errors.New("模型返回零向量或非法数值")
)

type EmbeddingPrefs struct {
	EmbeddingMode       string
	EmbeddingProviderID string
	ProviderID          string
}

// InlineHash is the conservative write shortcut for transactions with preloaded
// provider metadata. The worker resolves credentials before inference.
func (p EmbeddingPrefs) InlineHash(hasExternal bool) bool {
	if LocalSpace() != LocalEmbeddingSpace {
		return false
	}
	switch p.EmbeddingMode {
	case "local":
		return true
	case "", "auto", "rerank":
		return p.EmbeddingProviderID == "" && !hasExternal
	default:
		return false
	}
}

type ModelPolicy struct {
	Degraded bool
	Mode     string
	Space    string
	External *ModelConfig
}

func LocalSpace() string {
	if model := strings.TrimSpace(os.Getenv("LOCAL_EMBED_MODEL")); model != "" {
		return "fastembed:v3:" + model
	}
	return LocalEmbeddingSpace
}

func ExternalSpace(cfg ModelConfig) string {
	// Old ext:provider:model values could be padded or folded. Never mix them with native vectors.
	profile := strings.Join([]string{cfg.ProviderID, cfg.API, strings.TrimRight(cfg.BaseURL, "/"), cfg.EmbeddingModel}, "\x00")
	return fmt.Sprintf("ext:v3:1536:%x", sha256.Sum256([]byte(profile)))
}

type PolicyDB interface {
	QueryRow(context.Context, string, ...any) pgx.Row
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// ResolveModelPolicy is shared by synchronous writes, jobs, health and retrieval.
// An explicit selection is binding. Auto can skip chat-only defaults for a shared encoder.
func ResolveModelPolicy(ctx context.Context, db PolicyDB, box *crypto.SecretBox, owner string) (ModelPolicy, error) {
	var raw []byte
	var disabled bool
	if err := db.QueryRow(ctx, `SELECT prefs,disabled FROM users WHERE id=$1`, owner).Scan(&raw, &disabled); err != nil {
		return ModelPolicy{}, err
	}
	var prefs EmbeddingPrefs
	if err := json.Unmarshal(raw, &prefs); err != nil {
		return ModelPolicy{}, ErrEmbeddingConfig
	}
	mode := prefs.EmbeddingMode
	if disabled || mode == "off" {
		return ModelPolicy{Mode: "off"}, nil
	}
	if mode == "" || mode == "rerank" {
		mode = "auto"
	}
	local := ModelPolicy{Mode: mode, Space: LocalSpace()}
	if mode == "local" {
		return local, nil
	}
	if mode != "auto" && mode != "provider" {
		return ModelPolicy{}, ErrEmbeddingConfig
	}
	selected := strings.TrimSpace(prefs.EmbeddingProviderID)
	rows, err := db.Query(ctx, `SELECT p.id,p.api,p.base_url,btrim(p.embedding_model),p.encrypted_key,u.role='admin'
 FROM providers p JOIN users u ON p.owner_id=u.id
 WHERE NOT u.disabled AND (p.owner_id=$1 OR p.shared)
 AND btrim(p.embedding_model)<>'' AND
 CASE WHEN $2::text<>'' THEN p.id=$2 ELSE p.id=$3 OR p.shared END
 ORDER BY (p.id=$3) DESC,(u.role='admin') DESC,p.created_at DESC,p.id COLLATE "C"`, owner, selected, prefs.ProviderID)
	if err != nil {
		return ModelPolicy{}, err
	}
	defer rows.Close()
	found := false
	for rows.Next() {
		var cfg ModelConfig
		var encrypted string
		if err := rows.Scan(&cfg.ProviderID, &cfg.API, &cfg.BaseURL, &cfg.EmbeddingModel, &encrypted, &cfg.Admin); err != nil {
			return ModelPolicy{}, err
		}
		found = true
		if box == nil {
			break
		}
		key, err := box.Open(encrypted, cfg.ProviderID)
		if err != nil || strings.TrimSpace(key) == "" {
			if cfg.ProviderID == prefs.ProviderID {
				break
			}
			continue
		}
		cfg.APIKey = key
		return ModelPolicy{Mode: mode, Space: ExternalSpace(cfg), External: &cfg}, nil
	}
	if err := rows.Err(); err != nil {
		return ModelPolicy{}, err
	}
	if found || selected != "" || mode == "provider" {
		return ModelPolicy{Mode: mode}, ErrEmbeddingConfig
	}
	return local, nil
}

// ReadPolicy promotes a single-column index only when every searchable
// document in this owner's corpus is ready. A partial local index can still
// supplement keyword recall while a different encoder is being populated.
func ReadPolicy(ctx context.Context, db PolicyDB, box *crypto.SecretBox, owner, corpus string) (ModelPolicy, error) {
	target, err := ResolveModelPolicy(ctx, db, box, owner)
	if err != nil || target.Mode == "off" {
		return target, err
	}
	scope := "questions d WHERE d.owner_id=$1 AND d.pool_status<>'incomplete'"
	switch corpus {
	case "mistakes":
		scope = "mistakes d WHERE d.owner_id=$1"
	case "paper_questions":
		scope += " AND EXISTS (SELECT 1 FROM paper_items i WHERE i.question_id=d.id AND i.owner_id=d.owner_id)"
	}
	var ready, local bool
	query := "SELECT EXISTS (SELECT 1 FROM " + scope + ") AND NOT EXISTS (SELECT 1 FROM " + scope +
		" AND (d.embedding IS NULL OR d.embedding_space IS DISTINCT FROM $2)), " +
		"EXISTS (SELECT 1 FROM " + scope + " AND d.embedding IS NOT NULL AND d.embedding_space=$3)"
	if err := db.QueryRow(ctx, query, owner, target.Space, LocalEmbeddingSpace).Scan(&ready, &local); err != nil {
		return ModelPolicy{}, err
	}
	if ready {
		return target, nil
	}
	if target.Space != LocalEmbeddingSpace && local && LocalSpace() == LocalEmbeddingSpace {
		return ModelPolicy{Mode: "local", Space: LocalEmbeddingSpace, Degraded: true}, nil
	}
	return ModelPolicy{Mode: "off", Degraded: true}, nil
}

// EmbeddingFailure only returns fixed labels safe for River and admin responses.
func EmbeddingFailure(err error) (string, bool) {
	var upstream *ProviderError
	switch {
	case errors.Is(err, ErrEmbeddingConfig), errors.Is(err, ErrEmbeddingModel), errors.Is(err, ErrEmbeddingDimension), errors.Is(err, ErrEmbeddingValue):
		return err.Error(), false
	case errors.Is(err, context.DeadlineExceeded):
		return "模型请求超时", true
	case errors.As(err, &upstream):
		switch {
		case upstream.Status == 429:
			return "模型限流（429）", true
		case upstream.Status == 408 || upstream.Category == "timeout":
			return "模型请求超时", true
		case upstream.LocalConfig || upstream.Status >= 400 && upstream.Status < 500:
			return "模型配置或授权异常", false
		case upstream.Category == "network_connect":
			return "无法连接模型", true
		}
	}
	return "检索服务暂不可用", true
}
