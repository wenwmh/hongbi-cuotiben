package extract

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/crypto"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract/sqlcgen"
)

const maxRerankCandidates = 25

// RerankItem describes one coarse-retrieved candidate passed to LLM semantic reranking.
type RerankItem struct {
	ID    string
	Title string
	Text  string
}

var rerankOutputSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"rankedIds": map[string]any{
			"type":  "array",
			"items": map[string]any{"type": "string"},
		},
	},
	"required":             []string{"rankedIds"},
	"additionalProperties": false,
}

// ResolveAndRerank resolves the user's helper chat model and executes LLM semantic reranking,
// matching apps/worker/src/workflow.ts Workflow.rerank & packages/pi-grader/src/tools.ts rerankCandidates.
func ResolveAndRerank(
	ctx context.Context,
	pool *pgxpool.Pool,
	box *crypto.SecretBox,
	engine *agent.ReActEngine,
	ownerID string,
	query string,
	candidates []RerankItem,
	limit int,
	onMeta func(agent.AIMeta),
) ([]string, error) {
	if pool == nil {
		return nil, errors.New("rerank requires pgxpool")
	}
	if len(candidates) <= 1 {
		out := make([]string, len(candidates))
		for i, c := range candidates {
			out[i] = c.ID
		}
		return out, nil
	}
	cfg, err := ResolveModelConfig(ctx, sqlcgen.New(pool), box, ownerID, "", "helper", true)
	if err != nil {
		return nil, err
	}
	return RerankCandidates(ctx, engine, *cfg, query, candidates, limit, onMeta)
}

// RerankCandidates executes 1-turn submit_result LLM semantic reranking over up to 25 candidates.
func RerankCandidates(
	ctx context.Context,
	engine *agent.ReActEngine,
	cfg agent.ModelConfig,
	query string,
	candidates []RerankItem,
	limit int,
	onMeta func(agent.AIMeta),
) ([]string, error) {
	if limit <= 0 {
		return []string{}, nil
	}
	if len(candidates) <= 1 {
		out := make([]string, len(candidates))
		for i, c := range candidates {
			out[i] = c.ID
		}
		return out, nil
	}
	if engine == nil {
		engine = agent.NewReActEngine(nil)
	}

	clipped := candidates
	if len(clipped) > maxRerankCandidates {
		clipped = clipped[:maxRerankCandidates]
	}

	valid := make(map[string]struct{}, len(clipped))
	catParts := make([]string, len(clipped))
	for i, c := range clipped {
		valid[c.ID] = struct{}{}
		titlePart := ""
		if t := strings.TrimSpace(c.Title); t != "" {
			titlePart = " 标题=" + clipRunesClean(t, 60)
		}
		catParts[i] = fmt.Sprintf("[%d] id=%s%s\n内容：%s", i+1, c.ID, titlePart, clipRunesClean(c.Text, 280))
	}

	system := strings.Join([]string{
		"你是数学题库与错题本语义检索重排器。",
		"请根据用户查询，按数学语义相似度、考点相关度与题型匹配度，从候选列表中选出最相关的条目 ID，从最相关到最不相关排序。",
		"仅返回确实相关的 ID（最多返回 limit 条），只从给定候选 id 中选择，严禁编造 id。",
		"用户查询：" + clipRunesClean(query, 500),
		"最多返回条数：" + strconv.Itoa(limit),
		"候选列表：",
		strings.Join(catParts, "\n\n"),
		`完成后调用 submit_result 提交 {"rankedIds": [...]}。`,
	}, "\n")

	res, err := engine.Run(ctx, agent.RunRequest{
		Config:       cfg,
		SystemPrompt: system,
		OutputSchema: rerankOutputSchema,
		MaxThinking:  "low",
		MaxTokens:    2048,
		MaxTurns:     2,
		OnMeta:       onMeta,
		Validate: func(raw any) (any, error) {
			b, merr := json.Marshal(raw)
			if merr != nil {
				return nil, merr
			}
			var parsed struct {
				RankedIDs []string `json:"rankedIds"`
			}
			if uerr := json.Unmarshal(b, &parsed); uerr != nil {
				return nil, uerr
			}
			if parsed.RankedIDs == nil {
				return nil, errors.New("missing rankedIds array")
			}
			return parsed.RankedIDs, nil
		},
	})
	if err != nil {
		return nil, err
	}
	rawIDs, _ := res.Data.([]string)
	seen := make(map[string]struct{}, len(rawIDs))
	out := make([]string, 0, min(limit, len(rawIDs)))
	for _, id := range rawIDs {
		if _, ok := valid[id]; !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

func clipRunesClean(s string, maxRunes int) string {
	clean := strings.ReplaceAll(s, "\x00", "")
	r := []rune(clean)
	if len(r) <= maxRunes {
		return clean
	}
	return string(r[:maxRunes])
}
