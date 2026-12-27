package pool

import (
	"math"
	"regexp"
	"sort"
	"strings"
)

const (
	localSemanticThreshold    = 0.22
	externalSemanticThreshold = 0.35
	semanticHardFloor         = 0.12
	hybridSearchDepth         = 150
	rerankCandidateLimit      = 25
)

var (
	reCJKSegment = regexp.MustCompile(`[\x{4e00}-\x{9fff}]{2,}`)
	reMathToken  = regexp.MustCompile(`(?i)\\[a-z]+|[a-z0-9_]+(?:\^[0-9]+)?`)
)

func clampScore(v float64) int {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	r := int(math.Round(v))
	if r < 0 {
		return 0
	}
	if r > 100 {
		return 100
	}
	return r
}

func matchTierFromScore(score int) (tier, label string) {
	switch {
	case score >= 85:
		return "exact", "精准命中"
	case score >= 65:
		return "high", "高度相关"
	case score >= 42:
		return "medium", "内容相关"
	default:
		return "low", "弱相关"
	}
}

func extractSearchTerms(rawQ, normQ string) []string {
	var candidates []string
	push := func(s string) {
		t := strings.TrimSpace(s)
		rl := len([]rune(t))
		if rl >= 2 && rl <= 60 {
			candidates = append(candidates, t)
		}
	}
	trimNorm := strings.TrimSpace(normQ)
	trimRaw := strings.TrimSpace(rawQ)
	if len([]rune(trimRaw)) <= 24 {
		push(trimRaw)
	}
	if len([]rune(trimNorm)) <= 24 {
		push(trimNorm)
	}
	for _, part := range strings.Fields(trimNorm) {
		if len([]rune(part)) >= 2 {
			push(part)
		}
	}
	for _, seg := range reCJKSegment.FindAllString(trimNorm, -1) {
		runes := []rune(seg)
		if len(runes) <= 12 {
			push(seg)
		}
		if len(runes) >= 4 {
			for i := 0; i <= len(runes)-3 && len(candidates) < 32; i++ {
				push(string(runes[i : i+3]))
			}
		}
		if len(runes) >= 3 {
			for i := 0; i <= len(runes)-2 && len(candidates) < 44; i++ {
				push(string(runes[i : i+2]))
			}
		}
	}
	for _, tok := range reMathToken.FindAllString(trimNorm, -1) {
		if len([]rune(tok)) >= 2 {
			push(tok)
		}
	}
	if len(candidates) == 0 && len([]rune(trimNorm)) == 1 {
		candidates = append(candidates, trimNorm)
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		return len([]rune(candidates[i])) > len([]rune(candidates[j]))
	})
	seen := make(map[string]struct{}, len(candidates))
	out := make([]string, 0, len(candidates))
	for _, c := range candidates {
		k := strings.ToLower(c)
		if _, ok := seen[k]; ok {
			continue
		}
		seen[k] = struct{}{}
		out = append(out, c)
	}
	return out
}

func analyzeMatches(titleText, normText, stemLatex, rawQ, normQ string) (matchedTerms []string, exactTitle, exactPhrase bool) {
	bodyText := normText
	if bodyText == "" {
		bodyText = stemLatex
	}
	titleLower := strings.ToLower(titleText)
	hayLower := strings.ToLower(titleText + " " + bodyText + " " + stemLatex)
	cleanLower := strings.ToLower(strings.TrimSpace(normQ))
	rawLower := strings.ToLower(strings.TrimSpace(rawQ))

	exactTitle = (cleanLower != "" && strings.Contains(titleLower, cleanLower)) ||
		(rawLower != "" && strings.Contains(titleLower, rawLower))
	exactPhrase = exactTitle ||
		(cleanLower != "" && strings.Contains(hayLower, cleanLower)) ||
		(rawLower != "" && strings.Contains(hayLower, rawLower))

	matchedTerms = []string{}
	for _, term := range extractSearchTerms(rawQ, normQ) {
		lower := strings.ToLower(term)
		if !strings.Contains(hayLower, lower) {
			continue
		}
		subsumed := false
		for _, ex := range matchedTerms {
			if strings.Contains(strings.ToLower(ex), lower) {
				subsumed = true
				break
			}
		}
		if subsumed {
			continue
		}
		matchedTerms = append(matchedTerms, term)
		if len(matchedTerms) >= 8 {
			break
		}
	}
	return matchedTerms, exactTitle, exactPhrase
}

type searchableDoc struct {
	ID             string
	Title          string
	NormalizedText string
	StemLatex      string
}

func scoreKeywordMeta(doc searchableDoc, kwScore float64, rawQ, normQ string) MatchMeta {
	matched, exactTitle, exactPhrase := analyzeMatches(doc.Title, doc.NormalizedText, doc.StemLatex, rawQ, normQ)
	var score int
	switch {
	case exactTitle:
		score = clampScore(92 + math.Min(8, kwScore*8))
	case exactPhrase:
		score = clampScore(86 + math.Min(10, kwScore*10))
	case len(matched) >= 2:
		score = clampScore(68 + math.Min(20, kwScore*20))
	default:
		score = clampScore(45 + math.Min(28, kwScore*32))
	}
	tier, label := matchTierFromScore(score)
	return MatchMeta{
		Score:        score,
		Tier:         tier,
		Label:        label,
		Channels:     []string{"keyword"},
		MatchedTerms: matched,
	}
}

type scoredEntry[T any] struct {
	Item    T
	Doc     searchableDoc
	KWScore float64
	SemSim  float64
	HasKW   bool
	HasSem  bool
}

type rankedItem[T any] struct {
	Item      T
	Doc       searchableDoc
	MatchMeta MatchMeta
	kwScore   float64
	semSim    float64
}

func buildHybridScored[T any](
	kwItems []scoredEntry[T],
	nearItems []scoredEntry[T],
	space, rawQ, normQ string,
	limit int,
) []rankedItem[T] {
	isLocal := space == LocalEmbeddingSpace
	channel := "semantic"
	if isLocal {
		channel = "lexical_hash"
	}
	semThreshold := externalSemanticThreshold
	if isLocal {
		semThreshold = localSemanticThreshold
	}

	merged := make(map[string]*scoredEntry[T], len(kwItems)+len(nearItems))
	order := make([]string, 0, len(kwItems)+len(nearItems))
	for _, it := range kwItems {
		cp := it
		cp.HasKW = true
		merged[it.Doc.ID] = &cp
		order = append(order, it.Doc.ID)
	}
	for _, it := range nearItems {
		if ex, ok := merged[it.Doc.ID]; ok {
			ex.SemSim = it.SemSim
			ex.HasSem = true
		} else {
			cp := it
			cp.HasSem = true
			merged[it.Doc.ID] = &cp
			order = append(order, it.Doc.ID)
		}
	}

	kept := make([]rankedItem[T], 0, len(merged))
	for _, id := range order {
		entry := merged[id]
		if entry.KWScore <= 0 && entry.SemSim < semThreshold {
			continue
		}
		matched, exactTitle, exactPhrase := analyzeMatches(entry.Doc.Title, entry.Doc.NormalizedText, entry.Doc.StemLatex, rawQ, normQ)
		var semNorm float64
		if entry.SemSim > semanticHardFloor {
			if isLocal {
				semNorm = math.Min(1, math.Max(0, (entry.SemSim-semanticHardFloor)/0.68))
			} else {
				semNorm = math.Min(1, math.Max(0, (entry.SemSim-0.2)/0.65))
			}
		}

		var channels []string
		var score int
		switch {
		case entry.KWScore > 0 && entry.SemSim >= semThreshold:
			channels = []string{"keyword", channel}
			score = clampScore(56 + entry.KWScore*24 + semNorm*20)
			if exactTitle && score < 93 {
				score = 93
			} else if exactPhrase && score < 88 {
				score = 88
			}
		case entry.KWScore > 0:
			channels = []string{"keyword"}
			if entry.SemSim >= semanticHardFloor {
				channels = append(channels, channel)
			}
			switch {
			case exactTitle:
				score = clampScore(90 + entry.KWScore*8)
			case exactPhrase:
				score = clampScore(85 + entry.KWScore*9)
			default:
				score = clampScore(48 + entry.KWScore*34 + semNorm*6)
			}
		default:
			channels = []string{channel}
			score = clampScore(42 + semNorm*42)
			if score > 84 {
				score = 84
			}
		}
		tier, label := matchTierFromScore(score)
		kept = append(kept, rankedItem[T]{
			Item: entry.Item,
			Doc:  entry.Doc,
			MatchMeta: MatchMeta{
				Score:        score,
				Tier:         tier,
				Label:        label,
				Channels:     channels,
				MatchedTerms: matched,
			},
			kwScore: entry.KWScore,
			semSim:  entry.SemSim,
		})
	}

	if len(kept) == 0 {
		var best *scoredEntry[T]
		for _, id := range order {
			entry := merged[id]
			if entry.HasSem && entry.SemSim >= semanticHardFloor {
				if best == nil || entry.SemSim > best.SemSim {
					best = entry
				}
			}
		}
		if best == nil {
			return nil
		}
		lowScore := clampScore(20 + ((best.SemSim-semanticHardFloor)/0.25)*18)
		if lowScore > 39 {
			lowScore = 39
		}
		return []rankedItem[T]{{
			Item: best.Item,
			Doc:  best.Doc,
			MatchMeta: MatchMeta{
				Score:        lowScore,
				Tier:         "low",
				Label:        "弱相关",
				Channels:     []string{channel},
				MatchedTerms: []string{},
				Reason:       "未找到高匹配项，仅保留最接近的 1 条供参考",
			},
		}}
	}

	sort.Slice(kept, func(i, j int) bool {
		if kept[i].MatchMeta.Score != kept[j].MatchMeta.Score {
			return kept[i].MatchMeta.Score > kept[j].MatchMeta.Score
		}
		if kept[i].kwScore != kept[j].kwScore {
			return kept[i].kwScore > kept[j].kwScore
		}
		if kept[i].semSim != kept[j].semSim {
			return kept[i].semSim > kept[j].semSim
		}
		return kept[i].Doc.ID < kept[j].Doc.ID
	})
	if limit > 0 && len(kept) > limit {
		kept = kept[:limit]
	}
	return kept
}
