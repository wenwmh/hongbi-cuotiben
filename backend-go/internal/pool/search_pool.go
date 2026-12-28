package pool

import (
	"context"
	"encoding/json"
	"math"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/agent"
)

func (s *Service) searchQuestionPage(
	ctx context.Context, actorID string, filter questionListFilter, rawQ, mode string, limit, offset int,
) (ListPoolQuestionsResponse, error) {

	normQ := NormalizeLatexForSearch(rawQ, nil)
	if normQ == "" {
		return ListPoolQuestionsResponse{Items: []PoolQuestionView{}, Total: 0}, nil
	}

	enhance, stop := context.WithTimeout(ctx, agent.SearchEnhancementBudget)
	defer stop()
	var target *embeddingTarget
	if mode != "keyword" {
		if policy, err := agent.ReadPolicy(enhance, s.pool, s.box, filter.OwnerID, "questions"); err == nil {
			target = &policy
		}
	}
	degraded := mode != "keyword" && target == nil
	var ranked []rankedItem[PoolQuestionView]
	if target != nil {
		degraded = target.Degraded
	}
	if target != nil && (target.Mode != "off" || mode == "rerank" && target.Degraded) {
		if target.Space != LocalEmbeddingSpace {
			degraded = true
		}
		if mode == "rerank" {
			results, err := s.rerankPoolQuestions(ctx, actorID, filter, *target, rawQ, normQ, rerankCandidateLimit)
			if err != nil {
				page, fallbackErr := s.searchQuestionPage(ctx, actorID, filter, rawQ, "keyword", limit, offset)
				page.Degraded = true
				return page, fallbackErr
			}
			total := len(results)
			start := min(offset, total)
			end := min(start+limit, total)
			items := make([]PoolQuestionView, 0, end-start)
			for _, r := range results[start:end] {
				v := r.Item
				mm := r.MatchMeta
				v.MatchMeta = &mm
				items = append(items, v)
			}
			return ListPoolQuestionsResponse{
				Degraded:     target.Degraded,
				Items:        items,
				Total:        total,
				SearchWindow: &SearchWindowMeta{Mode: "rerank", CandidateLimit: rerankCandidateLimit},
			}, nil
		}

		if target.External == nil || s.bridge.TakeAILimit(actorID) == nil {
			vec, space, err := s.embedWithTarget(enhance, *target, normQ)
			if err == nil {
				near, nerr := s.queryQuestionNearestScored(enhance, filter, space, vec, hybridSearchDepth)
				if nerr == nil {
					degraded = target.Degraded
				}
				if nerr == nil && len(near) > 0 {
					lexical, cancel := context.WithTimeout(ctx, searchQueryTimeout)
					kw, kerr := s.queryQuestionKeywordScored(lexical, filter, normQ, hybridSearchDepth)
					cancel()
					if kerr == nil {
						ranked = buildHybridScored(kw, near, space, rawQ, normQ, len(kw)+len(near))
					}
				}
			}
		}
	}
	// Start the lexical page budget independently of model latency.
	searchCtx, cancel := context.WithTimeout(ctx, searchQueryTimeout)
	defer cancel()
	// Ranked hybrid prefix comes first; paginate tail keyword hits excluding ranked IDs.
	prefixStart := min(offset, len(ranked))
	prefixEnd := min(prefixStart+limit, len(ranked))
	items := make([]PoolQuestionView, 0, limit)
	for _, r := range ranked[prefixStart:prefixEnd] {
		v := r.Item
		mm := r.MatchMeta
		v.MatchMeta = &mm
		items = append(items, v)
	}

	excludeIDs := make([]string, len(ranked))
	for i, r := range ranked {
		excludeIDs[i] = r.Doc.ID
	}
	tailOffset := max(0, offset-len(ranked))
	tailLimit := limit - len(items)
	tailItems, tailTotal, err := s.queryQuestionKeywordPage(searchCtx, filter, normQ, excludeIDs, tailLimit, tailOffset)
	if err != nil {
		return ListPoolQuestionsResponse{}, err
	}
	for _, t := range tailItems {
		v := t.Item
		mm := scoreKeywordMeta(t.Doc, t.KWScore, rawQ, normQ)
		v.MatchMeta = &mm
		items = append(items, v)
	}

	resp := ListPoolQuestionsResponse{Degraded: degraded,
		Items: items,
		Total: len(ranked) + tailTotal,
	}
	if len(ranked) > 0 {
		resp.SearchWindow = &SearchWindowMeta{
			Mode:          "hybrid",
			RankedCount:   len(ranked),
			SemanticLimit: hybridSearchDepth,
		}
	}
	return resp, nil
}

func (s *Service) rerankPoolQuestions(
	ctx context.Context, actorID string, filter questionListFilter, target embeddingTarget, rawQ, normQ string, limit int,
) ([]rankedItem[PoolQuestionView], error) {
	if s.rerank != nil || target.External != nil {
		if err := s.bridge.TakeAILimit(actorID); err != nil {
			return nil, err
		}
	}
	lexical, stopLexical := context.WithTimeout(ctx, searchQueryTimeout)
	defer stopLexical()
	kw, err := s.queryQuestionKeywordScored(lexical, filter, normQ, limit)
	if err != nil {
		return nil, err
	}
	var near []scoredEntry[PoolQuestionView]
	enhance, cancel := context.WithTimeout(ctx, agent.SearchEnhancementBudget)
	defer cancel()
	space := target.Space
	if vec, sp, verr := s.embedWithTarget(enhance, target, normQ); verr == nil && len(vec) == EmbeddingDim {
		space = sp
		if nr, nerr := s.queryQuestionNearestScored(enhance, filter, sp, vec, limit); nerr == nil {
			near = nr
		}
	}
	hybrid := buildHybridScored(kw, near, space, rawQ, normQ, limit)
	poolList := make([]PoolQuestionView, 0, limit)
	hybridByID := make(map[string]rankedItem[PoolQuestionView], len(hybrid))
	seen := make(map[string]struct{}, limit)
	for _, r := range hybrid {
		poolList = append(poolList, r.Item)
		hybridByID[r.Doc.ID] = r
		seen[r.Doc.ID] = struct{}{}
	}
	if len(poolList) < 10 {
		extra, _, err := s.queryQuestionsPage(lexical, filter, limit, 0)
		if err == nil {
			for _, ex := range extra {
				if _, ok := seen[ex.ID]; ok {
					continue
				}
				poolList = append(poolList, ex)
				seen[ex.ID] = struct{}{}
				if len(poolList) >= limit {
					break
				}
			}
		}
	}
	if len(poolList) == 0 {
		return nil, nil
	}
	if len(poolList) == 1 {
		if only, ok := hybridByID[poolList[0].ID]; ok {
			return []rankedItem[PoolQuestionView]{only}, nil
		}
		return nil, nil
	}
	if s.rerank == nil {
		return hybrid, nil
	}

	cands := make([]RerankCandidate, len(poolList))
	byID := make(map[string]PoolQuestionView, len(poolList))
	for i, q := range poolList {
		byID[q.ID] = q
		title := "题池题"
		if q.Subject != "" {
			title = "[" + q.Subject + "] 题池题"
		}
		txt := q.NormalizedText
		if txt == "" {
			txt = q.StemLatex
		}
		cands[i] = RerankCandidate{ID: q.ID, Title: title, Text: txt}
	}
	rerankCtx, stopRerank := context.WithTimeout(ctx, agent.SearchRerankBudget)
	defer stopRerank()
	rankedIDs, err := s.rerank(rerankCtx, filter.OwnerID, rawQ, cands, limit)
	if err != nil || len(rankedIDs) == 0 {
		return hybrid, nil
	}
	return buildRerankItems(rankedIDs, byID, func(q PoolQuestionView) searchableDoc {
		return searchableDoc{ID: q.ID, NormalizedText: q.NormalizedText, StemLatex: q.StemLatex}
	}, hybridByID, rawQ, normQ), nil
}

func buildRerankItems[T any](
	rankedIDs []string,
	byID map[string]T,
	docOf func(T) searchableDoc,
	hybridByID map[string]rankedItem[T],
	rawQ, normQ string,
) []rankedItem[T] {
	unique := make([]string, 0, len(rankedIDs))
	seen := make(map[string]struct{}, len(rankedIDs))
	for _, id := range rankedIDs {
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	out := make([]rankedItem[T], 0, len(unique))
	total := max(1, len(unique))
	step := math.Min(8, 36.0/float64(total))
	for idx, rid := range unique {
		row, ok := byID[rid]
		if !ok {
			continue
		}
		doc := docOf(row)
		base, hasBase := hybridByID[rid]
		matched, exactTitle, exactPhrase := analyzeMatches(doc.Title, doc.NormalizedText, doc.StemLatex, rawQ, normQ)
		rankCurve := math.Max(48, math.Round(96-float64(idx)*step))
		baseScore := 52.0
		if hasBase {
			baseScore = float64(base.MatchMeta.Score)
		}
		finalScore := clampScore(rankCurve*0.72 + baseScore*0.28)
		if exactTitle && finalScore < 93 {
			finalScore = 93
		} else if exactPhrase && finalScore < 88 {
			finalScore = 88
		}
		tier, label := matchTierFromScore(finalScore)
		channels := []string{"ai_rerank"}
		if hasBase && len(base.MatchMeta.Channels) > 0 {
			channels = sortedUnique(append(append([]string(nil), base.MatchMeta.Channels...), "ai_rerank"))
		}
		terms := matched
		if hasBase && len(base.MatchMeta.MatchedTerms) > 0 {
			terms = base.MatchMeta.MatchedTerms
		}
		reason := "AI 语义精排第 1 位：与查询考点和题意高度契合"
		if idx > 0 {
			reason = "AI 语义精排第 " + intToStr(idx+1) + " 位：与查询题型或知识点相关"
		}
		out = append(out, rankedItem[T]{
			Item: row,
			Doc:  doc,
			MatchMeta: MatchMeta{
				Score: finalScore, Tier: tier, Label: label,
				Channels: channels, MatchedTerms: terms, Reason: reason,
			},
		})
	}
	return out
}

func intToStr(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}
