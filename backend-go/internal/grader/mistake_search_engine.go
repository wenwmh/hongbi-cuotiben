package grader

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"sort"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/extract"
	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/grader/sqlcgen"
)

func buildHybridScoredMistakes(
	kwRows, nearRows []scoredMistakeRow,
	space, rawQ, normQ string,
	limit int,
) []scoredMistakeRow {
	isLocal := space == agent.LocalEmbeddingSpace
	semThreshold := externalSemanticThreshold
	if isLocal {
		semThreshold = localSemanticThreshold
	}
	type mergedEntry struct {
		row     mistakeDBRow
		kwScore float64
		semSim  float64
		hasKw   bool
		hasSem  bool
	}
	merged := make(map[string]*mergedEntry, len(kwRows)+len(nearRows))
	for _, it := range kwRows {
		merged[it.row.ID] = &mergedEntry{row: it.row, kwScore: it.score, hasKw: true}
	}
	for _, it := range nearRows {
		if ex, ok := merged[it.row.ID]; ok {
			ex.semSim = it.score
			ex.hasSem = true
		} else {
			merged[it.row.ID] = &mergedEntry{row: it.row, semSim: it.score, hasSem: true}
		}
	}

	type keptItem struct {
		row     mistakeDBRow
		kwScore float64
		semSim  float64
		score   int
		meta    MistakeMatchMeta
	}
	var kept []keptItem
	for _, e := range merged {
		if e.kwScore <= 0 && e.semSim < semThreshold {
			continue
		}
		matched, exactTitle, exactPhrase := analyzeMistakeMatches(e.row, rawQ, normQ)
		semNorm := 0.0
		if e.semSim > semanticHardFloor {
			if isLocal {
				semNorm = min(1.0, max(0.0, (e.semSim-semanticHardFloor)/0.68))
			} else {
				semNorm = min(1.0, max(0.0, (e.semSim-0.2)/0.65))
			}
		}
		var channels []string
		var sc int
		if e.kwScore > 0 && e.semSim >= semThreshold {
			channels = []string{"keyword", "semantic"}
			sc = clampScore100(56 + e.kwScore*24 + semNorm*20)
			if exactTitle {
				sc = max(sc, 93)
			} else if exactPhrase {
				sc = max(sc, 88)
			}
		} else if e.kwScore > 0 {
			channels = []string{"keyword"}
			if e.semSim >= semanticHardFloor {
				channels = append(channels, "semantic")
			}
			switch {
			case exactTitle:
				sc = clampScore100(90 + e.kwScore*8)
			case exactPhrase:
				sc = clampScore100(85 + e.kwScore*9)
			default:
				sc = clampScore100(48 + e.kwScore*34 + semNorm*6)
			}
		} else {
			channels = []string{"semantic"}
			sc = min(84, clampScore100(42+semNorm*42))
		}
		tier, label := matchTierFromScore(sc)
		kept = append(kept, keptItem{
			row: e.row, kwScore: e.kwScore, semSim: e.semSim, score: sc,
			meta: MistakeMatchMeta{Score: sc, Tier: tier, Label: label, Channels: channels, MatchedTerms: matched},
		})
	}

	if len(kept) == 0 {
		var best *mergedEntry
		for _, e := range merged {
			if e.hasSem && e.semSim >= semanticHardFloor {
				if best == nil || e.semSim > best.semSim {
					best = e
				}
			}
		}
		if best == nil {
			return nil
		}
		lowScore := min(39, clampScore100(20+((best.semSim-semanticHardFloor)/0.25)*18))
		return []scoredMistakeRow{{
			row:   best.row,
			score: float64(lowScore),
			matchMeta: MistakeMatchMeta{
				Score: lowScore, Tier: "low", Label: "弱相关",
				Channels: []string{"semantic"}, MatchedTerms: []string{},
				Reason: "未找到高匹配项，仅保留语义最接近的 1 条供参考",
			},
		}}
	}

	sort.Slice(kept, func(i, j int) bool {
		if kept[i].score != kept[j].score {
			return kept[i].score > kept[j].score
		}
		if kept[i].kwScore != kept[j].kwScore {
			return kept[i].kwScore > kept[j].kwScore
		}
		if kept[i].semSim != kept[j].semSim {
			return kept[i].semSim > kept[j].semSim
		}
		return kept[i].row.ID < kept[j].row.ID
	})
	if len(kept) > limit {
		kept = kept[:limit]
	}
	out := make([]scoredMistakeRow, 0, len(kept))
	for _, k := range kept {
		out = append(out, scoredMistakeRow{row: k.row, score: float64(k.score), matchMeta: k.meta})
	}
	return out
}

func (s *Service) resolveSearchEmbedTarget(ctx context.Context, ownerID string) (string, bool) {
	u, err := s.q.GetUserByID(ctx, ownerID)
	mode := "auto"
	embPref := ""
	if err == nil {
		prefs := parseUserPrefs(u.Prefs)
		mode = prefs.EmbeddingMode
		if prefs.EmbeddingProviderID != nil {
			embPref = *prefs.EmbeddingProviderID
		}
	}
	if mode == "off" {
		return "off", false
	}
	if mode == "local" {
		return "local", false
	}
	hasExt, err := s.q.HasExternalEmbeddingProvider(ctx, sqlcgen.HasExternalEmbeddingProviderParams{
		OwnerID: ownerID,
		Column2: embPref,
	})
	if err == nil && hasExt {
		return "external", true
	}
	return "local", false
}

func (s *Service) searchMistakesScored(
	ctx context.Context,
	filter MistakeSearchFilter,
	rawQ, mode string,
	limit int,
) ([]scoredMistakeRow, error) {
	normQ := agent.NormalizeLatexForSearch(rawQ, nil)
	if normQ == "" {
		return nil, nil
	}
	depth := min(500, max(100, limit*3))
	if mode == "keyword" {
		kwRows, err := s.keywordScoredMistakes(ctx, filter, normQ, limit)
		if err != nil {
			return nil, err
		}
		out := make([]scoredMistakeRow, 0, len(kwRows))
		for _, it := range kwRows {
			out = append(out, scoreKeywordMistake(it.row, it.score, rawQ, normQ))
		}
		return out, nil
	}

	targetMode, usesExternal := s.resolveSearchEmbedTarget(ctx, filter.OwnerID)
	if targetMode == "off" {
		kwRows, err := s.keywordScoredMistakes(ctx, filter, normQ, limit)
		if err != nil {
			return nil, err
		}
		out := make([]scoredMistakeRow, 0, len(kwRows))
		for _, it := range kwRows {
			out = append(out, scoreKeywordMistake(it.row, it.score, rawQ, normQ))
		}
		return out, nil
	}

	if mode == "rerank" {
		return s.searchMistakesRerank(ctx, filter, rawQ, normQ, limit)
	}

	if usesExternal {
		if err := s.bridge.TakeAILimit(filter.OwnerID); err != nil {
			return nil, err
		}
	}
	vec, space, err := s.embedForOwner(ctx, filter.OwnerID, normQ)
	if err != nil {
		return nil, err
	}
	kwRows, err := s.keywordScoredMistakes(ctx, filter, normQ, depth)
	if err != nil {
		return nil, err
	}
	nearFilter := filter
	nearFilter.EmbeddingSpace = space
	nearRows, err := s.nearestScoredMistakes(ctx, nearFilter, vec, depth)
	if err != nil {
		return nil, err
	}
	return buildHybridScoredMistakes(kwRows, nearRows, space, rawQ, normQ, limit), nil
}

func (s *Service) searchMistakesRerank(
	ctx context.Context,
	filter MistakeSearchFilter,
	rawQ, normQ string,
	limit int,
) ([]scoredMistakeRow, error) {
	if err := s.bridge.TakeAILimit(filter.OwnerID); err != nil {
		return nil, err
	}
	vec, space, err := s.embedForOwner(ctx, filter.OwnerID, normQ)
	if err != nil {
		return nil, err
	}
	kwRows, err := s.keywordScoredMistakes(ctx, filter, normQ, 25)
	if err != nil {
		return nil, err
	}
	nearFilter := filter
	nearFilter.EmbeddingSpace = space
	nearRows, err := s.nearestScoredMistakes(ctx, nearFilter, vec, 25)
	if err != nil {
		return nil, err
	}
	hybrid := buildHybridScoredMistakes(kwRows, nearRows, space, rawQ, normQ, 25)
	hybridByID := make(map[string]scoredMistakeRow, len(hybrid))
	pool := make([]mistakeDBRow, 0, 25)
	seen := make(map[string]bool, 25)
	for _, h := range hybrid {
		hybridByID[h.row.ID] = h
		pool = append(pool, h.row)
		seen[h.row.ID] = true
	}
	if len(pool) < 10 {
		if extra, err := s.listFilteredMistakesLite(ctx, filter, 25); err == nil {
			for _, r := range extra {
				if !seen[r.ID] {
					pool = append(pool, r)
					seen[r.ID] = true
				}
				if len(pool) >= 25 {
					break
				}
			}
		}
	}
	if len(pool) == 0 {
		return nil, nil
	}
	if len(pool) == 1 {
		if only, ok := hybridByID[pool[0].ID]; ok {
			return []scoredMistakeRow{only}, nil
		}
		return nil, nil
	}
	cands := make([]extract.RerankItem, 0, len(pool))
	for _, r := range pool {
		txt := r.NormalizedText
		if txt == "" {
			txt = r.StemLatex
		}
		cands = append(cands, extract.RerankItem{ID: r.ID, Title: r.Title, Text: txt})
	}
	rankedIDs, rErr := s.rerankMistakes(ctx, filter.OwnerID, rawQ, cands, limit)
	if rErr != nil || len(rankedIDs) == 0 {
		if len(hybrid) > limit {
			return hybrid[:limit], nil
		}
		return hybrid, nil
	}
	byID := make(map[string]mistakeDBRow, len(pool))
	for _, r := range pool {
		byID[r.ID] = r
	}
	out := make([]scoredMistakeRow, 0, len(rankedIDs))
	total := len(rankedIDs)
	for idx, rid := range rankedIDs {
		row, ok := byID[rid]
		if !ok {
			continue
		}
		base, hasBase := hybridByID[rid]
		matched, exactTitle, exactPhrase := analyzeMistakeMatches(row, rawQ, normQ)
		step := min(8.0, 36.0/float64(max(1, total)))
		rankCurve := max(48, int(math.Round(96-float64(idx)*step)))
		baseScore := 52
		var channels []string
		if hasBase {
			baseScore = base.matchMeta.Score
			channels = append(channels, base.matchMeta.Channels...)
			if len(base.matchMeta.MatchedTerms) > 0 {
				matched = base.matchMeta.MatchedTerms
			}
		}
		channels = uniqueStrings(append(channels, "ai_rerank"))
		finalScore := clampScore100(float64(rankCurve)*0.72 + float64(baseScore)*0.28)
		if exactTitle {
			finalScore = max(finalScore, 93)
		} else if exactPhrase {
			finalScore = max(finalScore, 88)
		}
		tier, label := matchTierFromScore(finalScore)
		reason := fmt.Sprintf("AI 语义精排第 %d 位：与查询题型或知识点相关", idx+1)
		if idx == 0 {
			reason = "AI 语义精排第 1 位：与查询考点和题意高度契合"
		}
		out = append(out, scoredMistakeRow{
			row:   row,
			score: float64(finalScore),
			matchMeta: MistakeMatchMeta{
				Score: finalScore, Tier: tier, Label: label,
				Channels: channels, MatchedTerms: matched, Reason: reason,
			},
		})
	}
	return out, nil
}

func (s *Service) rerankMistakes(
	ctx context.Context,
	ownerID, query string,
	cands []extract.RerankItem,
	limit int,
) ([]string, error) {
	if s.askOverride != nil {
		cfg, err := ResolveModelConfig(ctx, s.q, s.box, ownerID, "", "helper", true)
		if err != nil {
			return nil, err
		}
		res, err := runAsk(ctx, s.askOverride, s.engine, agent.RunRequest{
			Config: *cfg, SystemPrompt: "rerank mistakes", UserPrompt: query, MaxTokens: 1024, MaxTurns: 2,
			OnMeta: func(m agent.AIMeta) { s.bridge.RecordAuxUsage(ownerID, m) },
		})
		if err != nil {
			return nil, err
		}
		b, _ := json.Marshal(res.Data)
		var out struct {
			IDs []string `json:"ids"`
		}
		if err := json.Unmarshal(b, &out); err != nil {
			return nil, err
		}
		if len(out.IDs) > limit {
			return out.IDs[:limit], nil
		}
		return out.IDs, nil
	}
	return extract.ResolveAndRerank(ctx, s.pool, s.box, s.engine, ownerID, query, cands, limit, func(m agent.AIMeta) {
		s.bridge.RecordAuxUsage(ownerID, m)
	})
}
